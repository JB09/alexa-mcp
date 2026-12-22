import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildTrigger,
  buildSequence,
  buildBody,
  actionNode,
  accountContext,
  writeRoutine,
  renameRoutine,
  updateRoutine,
  setRoutineEnabled,
  normalizeUtterances,
  routinePhrases,
  routineLocale,
  isVoiceRoutine,
} from "../dist/routines.js";

const ctx = { customerId: "CUST1", marketplaceId: "MKT1", locale: "de-DE" };

test("utterance trigger double-encodes its payload", () => {
  const t = buildTrigger({ kind: "utterance", utterance: "gute nacht" }, ctx);
  assert.equal(t["@type"], "com.amazon.alexa.behaviors.model.Trigger");
  assert.equal(t.type, "CustomUtterance");
  assert.equal(t.id, null);
  // payload MUST be a JSON string, not an object (the bug that caused "Input failed to validate")
  assert.equal(typeof t.payload, "string");
  const p = JSON.parse(t.payload);
  assert.equal(p["@type"], "com.amazon.alexa.behaviors.model.CustomUtteranceTriggerPayload");
  assert.equal(p.utterance, "gute nacht");
  assert.deepEqual(p.utterances, ["gute nacht"]);
  assert.equal(p.customerId, "CUST1");
  assert.equal(p.locale, "de-DE");
});

test("schedule trigger builds RRULE + HHMMSS trigger time", () => {
  const t = buildTrigger({ kind: "schedule", time: "9:05", days: ["SA", "SU"], timeZoneId: "Europe/Berlin" }, ctx);
  assert.equal(t.type, "AbsoluteTimeSchedule");
  assert.equal(t.skillId, "amzn1.ask.1p.routines.schedule");
  const p = JSON.parse(t.payload);
  assert.equal(p.schedule.triggerTime, "090500");
  assert.equal(p.schedule.recurrence, "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SA,SU");
  assert.equal(p.schedule.timeZoneId, "Europe/Berlin");
  assert.equal(p.customer["@id"], "CUST1");
});

test("schedule trigger without days is daily", () => {
  const t = buildTrigger({ kind: "schedule", time: "07:10" }, ctx);
  const p = JSON.parse(t.payload);
  assert.equal(p.schedule.triggerTime, "071000");
  assert.equal(p.schedule.recurrence, "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SU,MO,TU,WE,TH,FR,SA");
});

test("actionNode auto-derives skillId + keeps operationPayload as an object", () => {
  const n = actionNode("Alexa.TextCommand", { text: "hi" });
  assert.equal(n["@type"], "com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode");
  assert.equal(n.skillId, "amzn1.ask.1p.tellalexa");
  assert.equal(typeof n.operationPayload, "object"); // NOT stringified (single-encoded)
  assert.equal(n.context, null);
});

test("buildSequence: single action = startNode directly, multi = SerialNode", () => {
  const a = actionNode("Alexa.TextCommand", { text: "a" });
  const b = actionNode("Alexa.TextCommand", { text: "b" });
  const single = buildSequence([a]);
  assert.equal(single.startNode["@type"], "com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode");
  const multi = buildSequence([a, b]);
  assert.equal(multi.startNode["@type"], "com.amazon.alexa.behaviors.model.SerialNode");
  assert.equal(multi.startNode.nodesToExecute.length, 2);
});

test("buildBody stringifies sub-fields + omits behaviorId on create", () => {
  const trigger = buildTrigger({ kind: "utterance", utterance: "x" }, ctx);
  const seq = buildSequence([actionNode("Alexa.TextCommand", { text: "x" })]);
  const create = buildBody({ name: "R", status: "ENABLED", trigger, sequence: seq });
  assert.equal(typeof create.triggerJson, "string");
  assert.ok(Array.isArray(create.triggerJsonList) && typeof create.triggerJsonList[0] === "string");
  assert.equal(typeof create.sequenceJson, "string");
  assert.equal(create.status, "ENABLED");
  assert.equal("behaviorId" in create, false);
  // update includes behaviorId
  const upd = buildBody({ name: "R", status: "DISABLED", trigger, sequence: seq, behaviorId: "id1" });
  assert.equal(upd.behaviorId, "id1");
});

// Stand-in for alexa-remote2: one Echo, validate echoes the payload back as VALID,
// the routine write answers `writeResponse`; every request is recorded in `calls`.
const ONE_ECHO = [{ deviceFamily: "ECHO", deviceOwnerCustomerId: "CUST1", deviceType: "DT1", serialNumber: "SN1" }];
const fakeAlexa = (writeResponse, devices = ONE_ECHO) => {
  const calls = [];
  return {
    calls,
    getDevices(cb) {
      cb(null, { devices });
    },
    httpsGet(_noCheck, path, cb, flags) {
      calls.push({ path, flags });
      if (path === "/api/behaviors/operation/validate") {
        const { operationPayload } = JSON.parse(flags.data);
        return cb(null, { result: "VALID", operationPayload });
      }
      cb(null, writeResponse);
    },
  };
};

const routineSpec = {
  name: "R",
  trigger: { kind: "utterance", utterance: "what time is it" },
  actions: [{ type: "Alexa.TextCommand", operationPayload: { text: "what time is it" } }],
};

test("writeRoutine throws when Alexa rejects the write with a message", async () => {
  for (const message of ["Input failed to validate.", "Object not found."]) {
    await assert.rejects(writeRoutine(fakeAlexa({ message }), routineSpec), {
      message: `Alexa rejected the routine write: ${message}`,
    });
  }
  const ok = await writeRoutine(fakeAlexa({ automationId: "amzn1.alexa.automation.x" }), routineSpec);
  assert.equal(ok.automationId, "amzn1.alexa.automation.x");
});

test("routine writes declare a UTF-8 JSON body", async () => {
  const alexa = fakeAlexa({ automationId: "amzn1.alexa.automation.x" });
  await writeRoutine(alexa, routineSpec);
  assert.ok(alexa.calls.length >= 2);
  for (const { flags } of alexa.calls) {
    assert.equal(flags.headers["Content-Type"], "application/json; charset=utf-8");
  }
});

const REGION_KEYS = ["ALEXA_MCP_ACCEPT_LANGUAGE", "ALEXA_MCP_TIMEZONE", "ALEXA_MCP_MARKETPLACE_ID"];
async function withRegionEnv(values, fn) {
  const saved = REGION_KEYS.map((k) => process.env[k]);
  REGION_KEYS.forEach((k) => (values[k] === undefined ? delete process.env[k] : (process.env[k] = values[k])));
  try {
    await fn();
  } finally {
    REGION_KEYS.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
  }
}

test("locale, marketplace and schedule timezone follow the env configuration", async () => {
  await withRegionEnv(
    { ALEXA_MCP_ACCEPT_LANGUAGE: "en-GB", ALEXA_MCP_TIMEZONE: "Europe/London", ALEXA_MCP_MARKETPLACE_ID: "A1F83G8C2ARO7P" },
    async () => {
      const c = await accountContext(fakeAlexa({}));
      assert.equal(c.locale, "en-GB");
      assert.equal(c.marketplaceId, "A1F83G8C2ARO7P");
      const p = JSON.parse(buildTrigger({ kind: "schedule", time: "07:00" }, c).payload);
      assert.equal(p.schedule.timeZoneId, "Europe/London");
    },
  );
});

test("unset or empty (as compose passes it) region settings default to a US account", async () => {
  for (const value of [undefined, ""]) {
    const env = Object.fromEntries(REGION_KEYS.map((k) => [k, value]));
    await withRegionEnv(env, async () => {
      const c = await accountContext(fakeAlexa({}));
      assert.equal(c.locale, "en-US");
      assert.equal(c.marketplaceId, "ATVPDKIKX0DER");
      const p = JSON.parse(buildTrigger({ kind: "schedule", time: "07:00" }, c).payload);
      assert.equal(p.schedule.timeZoneId, "America/New_York");
    });
  }
});

// Read-shaped routine with two utterance variants, as getAutomationRoutines returns it.
const storedRoutine = () => ({
  automationId: "amzn1.alexa.automation.r1",
  name: "Old name",
  status: "DISABLED",
  triggers: [{
    type: "CustomUtterance",
    skillId: null,
    payload: { utterance: "lights on", utterances: ["lights on", "turn the lights on"], locale: "en-US" },
  }],
  sequence: {
    "@type": "com.amazon.alexa.behaviors.model.Sequence",
    startNode: {
      "@type": "com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode",
      type: "Alexa.TextCommand",
      skillId: "amzn1.ask.1p.tellalexa",
      operationPayload: { text: "what time is it" },
    },
  },
});

// Stand-in that serves one stored routine and applies PUTs to it.
const fakeAlexaWithRoutine = (routine, devices = ONE_ECHO) => {
  const alexa = fakeAlexa({}, devices);
  const httpsGet = alexa.httpsGet;
  alexa.getAutomationRoutines = (_limit, cb) => cb(null, [routine]);
  alexa.httpsGet = (noCheck, path, cb, flags) => {
    if (flags?.method === "PUT") {
      alexa.calls.push({ path, flags });
      routine.name = JSON.parse(flags.data).name;
      return cb(null, { automationId: routine.automationId });
    }
    return httpsGet(noCheck, path, cb, flags);
  };
  return alexa;
};

test("renameRoutine dryRun keeps every utterance, the actions and the status", async () => {
  const res = await renameRoutine(fakeAlexaWithRoutine(storedRoutine()), "amzn1.alexa.automation.r1", "Light - Hall - On", true);
  assert.equal(res.current, "Old name");
  assert.equal(res.body.name, "Light - Hall - On");
  assert.equal(res.body.status, "DISABLED");
  assert.equal(res.body.behaviorId, "amzn1.alexa.automation.r1");
  const trigger = JSON.parse(res.body.triggerJson);
  assert.deepEqual(JSON.parse(trigger.payload).utterances, ["lights on", "turn the lights on"]);
  assert.equal(JSON.parse(res.body.sequenceJson).startNode.operationPayload.text, "what time is it");
});

test("renameRoutine sends a trimmed name, so Amazon trimming it is not a failed rename", async () => {
  const alexa = fakeAlexaWithRoutine(storedRoutine());
  const res = await renameRoutine(alexa, "amzn1.alexa.automation.r1", "  Movie   night ");
  assert.equal(res.name, "Movie night");
  await assert.rejects(renameRoutine(alexa, "amzn1.alexa.automation.r1", "   "), { message: /empty/ });
});

test("renameRoutine PUTs the new name and verifies it", async () => {
  const routine = storedRoutine();
  const alexa = fakeAlexaWithRoutine(routine);
  const res = await renameRoutine(alexa, "amzn1.alexa.automation.r1", "Light - Hall - On");
  assert.equal(res.name, "Light - Hall - On");
  assert.ok(alexa.calls.some((c) => c.flags?.method === "PUT" && c.path === "/api/behaviors/automations/amzn1.alexa.automation.r1"));
  await assert.rejects(renameRoutine(alexa, "amzn1.alexa.automation.missing", "x"), { message: /No routine/ });
});

test("utterance trigger carries every phrase variant", () => {
  const t = buildTrigger({ kind: "utterance", utterance: "lights on", utterances: ["lights on", "turn the lights on"] }, ctx);
  const p = JSON.parse(t.payload);
  assert.equal(p.utterance, "lights on");
  assert.deepEqual(p.utterances, ["lights on", "turn the lights on"]);
});

test("normalizeUtterances merges, trims, collapses spaces and drops case-insensitive duplicates", () => {
  assert.deepEqual(
    normalizeUtterances(" movie time ", ["Movie Time", "start  movie night", "", "  "], undefined, null),
    ["movie time", "start movie night"],
  );
  assert.deepEqual(normalizeUtterances(), []);
});

test("a multi-utterance trigger serializes as ONE trigger carrying every phrase", async () => {
  const phrases = ["movie time", "start movie night", "showtime"];
  const res = await writeRoutine(fakeAlexa({}), {
    name: "Scene - Movie Time",
    trigger: { kind: "utterance", utterance: phrases[0], utterances: phrases },
    actions: [{ type: "Alexa.TextCommand", operationPayload: { text: "turn on Movie Time" } }],
    dryRun: true,
  });
  assert.equal(res.method, "POST");
  const { body } = res;
  // triggerJson and the single triggerJsonList entry are the same string…
  assert.equal(body.triggerJsonList.length, 1);
  assert.equal(body.triggerJsonList[0], body.triggerJson);
  // …a JSON trigger whose payload is itself a JSON string (double-encoded).
  const trigger = JSON.parse(body.triggerJson);
  assert.equal(trigger.type, "CustomUtterance");
  assert.equal(typeof trigger.payload, "string");
  const payload = JSON.parse(trigger.payload);
  assert.equal(payload.utterance, "movie time");
  assert.deepEqual(payload.utterances, phrases);
  // The action carries the HA scene text and runs on the Echo you spoke to.
  const op = JSON.parse(body.sequenceJson).startNode.operationPayload;
  assert.equal(op.text, "turn on Movie Time");
  assert.equal(op.deviceSerialNumber, "ALEXA_CURRENT_DSN");
  assert.equal(op.deviceType, "ALEXA_CURRENT_DEVICE_TYPE");
});

test("buildTrigger puts the primary phrase first and refuses an empty phrase list", () => {
  const p = JSON.parse(buildTrigger({ kind: "utterance", utterance: "b", utterances: ["a", "b", "B"] }, ctx).payload);
  assert.equal(p.utterance, "b");
  assert.deepEqual(p.utterances, ["b", "a"]);
  assert.throws(() => buildTrigger({ kind: "utterance", utterance: " ", utterances: [] }, ctx), /at least one/);
});

test("routinePhrases reads phrases from an utterances array, several triggers, or a string payload", () => {
  assert.deepEqual(routinePhrases(storedRoutine()), ["lights on", "turn the lights on"]);
  const multi = {
    triggers: [
      { type: "CustomUtterance", payload: { utterance: "movie time", utterances: ["movie time"] } },
      { type: "CustomUtterance", payload: JSON.stringify({ utterance: "showtime" }) },
      { type: "AbsoluteTimeSchedule", payload: { schedule: {} } },
    ],
  };
  assert.deepEqual(routinePhrases(multi), ["movie time", "showtime"]);
  assert.deepEqual(routinePhrases({ triggers: [] }), []);
});

// Stored routine with its phrases split across two triggers (the other way
// Amazon could store them): update must re-send both untouched.
const twoTriggerRoutine = () => ({
  ...storedRoutine(),
  triggers: [
    { type: "CustomUtterance", skillId: null, payload: { utterance: "movie time", utterances: ["movie time"], locale: "en-US" } },
    { type: "CustomUtterance", skillId: null, payload: { utterance: "showtime", utterances: ["showtime"], locale: "en-US" } },
  ],
});

test("updateRoutine with no trigger keeps every existing trigger, phrase, name and status", async () => {
  const alexa = fakeAlexaWithRoutine(twoTriggerRoutine());
  const res = await updateRoutine(alexa, "amzn1.alexa.automation.r1", {
    actions: [{ type: "Alexa.TextCommand", operationPayload: { text: "turn on Movie Time" } }],
    dryRun: true,
  });
  assert.equal(res.method, "PUT");
  assert.equal(res.path, "/api/behaviors/automations/amzn1.alexa.automation.r1");
  const { body } = res;
  assert.equal(body.name, "Old name");
  assert.equal(body.status, "DISABLED"); // an update never silently re-enables
  assert.equal(body.triggerJsonList.length, 2);
  const phrases = body.triggerJsonList.map((t) => JSON.parse(JSON.parse(t).payload).utterances);
  assert.deepEqual(phrases, [["movie time"], ["showtime"]]);
  assert.equal(JSON.parse(body.sequenceJson).startNode.operationPayload.text, "turn on Movie Time");
});

test("updateRoutine with no actions keeps the existing action tree", async () => {
  const res = await updateRoutine(fakeAlexaWithRoutine(storedRoutine()), "amzn1.alexa.automation.r1", {
    name: "Light - Hall - On",
    dryRun: true,
  });
  assert.equal(res.body.name, "Light - Hall - On");
  assert.equal(JSON.parse(res.body.sequenceJson).startNode.operationPayload.text, "what time is it");
  assert.deepEqual(JSON.parse(JSON.parse(res.body.triggerJson).payload).utterances, ["lights on", "turn the lights on"]);
});

test("updateRoutine with a trigger replaces all existing triggers", async () => {
  const res = await updateRoutine(fakeAlexaWithRoutine(twoTriggerRoutine()), "amzn1.alexa.automation.r1", {
    trigger: { kind: "utterance", utterance: "movie time", utterances: ["movie time", "showtime", "film night"] },
    dryRun: true,
  });
  assert.equal(res.body.triggerJsonList.length, 1);
  assert.deepEqual(
    JSON.parse(JSON.parse(res.body.triggerJson).payload).utterances,
    ["movie time", "showtime", "film night"],
  );
});

test("updateRoutine sends the PUT and surfaces a rejection", async () => {
  const routine = storedRoutine();
  const alexa = fakeAlexaWithRoutine(routine);
  await updateRoutine(alexa, routine.automationId, { name: "New" });
  assert.equal(routine.name, "New");
  const rejecting = fakeAlexaWithRoutine(storedRoutine());
  const httpsGet = rejecting.httpsGet;
  rejecting.httpsGet = (noCheck, path, cb, flags) =>
    flags?.method === "PUT" ? cb(null, { message: "Input failed to validate." }) : httpsGet(noCheck, path, cb, flags);
  await assert.rejects(updateRoutine(rejecting, routine.automationId, { name: "x" }), {
    message: "Alexa rejected the routine write: Input failed to validate.",
  });
});

test("re-encoding a trigger whose payload is already a string does not double-encode it", async () => {
  const routine = storedRoutine();
  routine.triggers[0].payload = JSON.stringify(routine.triggers[0].payload);
  const res = await renameRoutine(fakeAlexaWithRoutine(routine), routine.automationId, "x", true);
  assert.deepEqual(JSON.parse(JSON.parse(res.body.triggerJson).payload).utterances, ["lights on", "turn the lights on"]);
});

test("setRoutineEnabled dryRun reports current and requested status without writing", async () => {
  const alexa = fakeAlexaWithRoutine(storedRoutine());
  const res = await setRoutineEnabled(alexa, "amzn1.alexa.automation.r1", true, true);
  assert.deepEqual(res, { dryRun: true, current: "DISABLED", wouldSet: "ENABLED" });
  assert.ok(!alexa.calls.some((c) => c.flags?.method === "PUT"));
});

test("routine locale is the first tag of ALEXA_MCP_ACCEPT_LANGUAGE, even a weighted list", () => {
  assert.equal(routineLocale("en-US,en;q=0.9"), "en-US");
  assert.equal(routineLocale("en-US"), "en-US");
  assert.equal(routineLocale(" fr-FR ;q=1"), "fr-FR");
  assert.equal(routineLocale(""), "en-US");
});

// Basement is the account's first Echo but offline; Family Room and Kitchen are online.
const HOUSE = [
  { accountName: "This Device", deviceFamily: "VOX", deviceOwnerCustomerId: "CUST1", deviceType: "APP", serialNumber: "app1", online: true },
  { accountName: "Basement", deviceFamily: "ECHO", deviceOwnerCustomerId: "CUST1", deviceType: "DOT", serialNumber: "base1", online: false },
  { accountName: "Family Room", deviceFamily: "ECHO", deviceOwnerCustomerId: "CUST1", deviceType: "ECHO4", serialNumber: "fam1", online: true },
  { accountName: "Kitchen", deviceFamily: "KNIGHT", deviceOwnerCustomerId: "CUST1", deviceType: "SHOW", serialNumber: "kit1", online: true },
];
const VOICE = { kind: "utterance", utterance: "connector test" };
const SCHEDULE = { kind: "schedule", time: "07:00" };
const SPOKEN_TO = { serial: "ALEXA_CURRENT_DSN", type: "ALEXA_CURRENT_DEVICE_TYPE" };
async function withDefaultDevice(env, fn) {
  const saved = process.env.ALEXA_MCP_DEFAULT_DEVICE;
  if (env === undefined) delete process.env.ALEXA_MCP_DEFAULT_DEVICE;
  else process.env.ALEXA_MCP_DEFAULT_DEVICE = env;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.ALEXA_MCP_DEFAULT_DEVICE;
    else process.env.ALEXA_MCP_DEFAULT_DEVICE = saved;
  }
}
const target = (res) => {
  const op = JSON.parse(res.body.sequenceJson).startNode.operationPayload;
  return { serial: op.deviceSerialNumber, type: op.deviceType };
};
const textCommandTarget = async (action, env, trigger = VOICE) => {
  const saved = process.env.ALEXA_MCP_DEFAULT_DEVICE;
  if (env === undefined) delete process.env.ALEXA_MCP_DEFAULT_DEVICE;
  else process.env.ALEXA_MCP_DEFAULT_DEVICE = env;
  try {
    const res = await writeRoutine(fakeAlexa({}, HOUSE), {
      name: "R",
      trigger,
      actions: [{ type: "Alexa.TextCommand", ...action, operationPayload: { text: "what time is it", ...action.operationPayload } }],
      dryRun: true,
    });
    const op = JSON.parse(res.body.sequenceJson).startNode.operationPayload;
    return { serial: op.deviceSerialNumber, type: op.deviceType };
  } finally {
    if (saved === undefined) delete process.env.ALEXA_MCP_DEFAULT_DEVICE;
    else process.env.ALEXA_MCP_DEFAULT_DEVICE = saved;
  }
};

test("a voice routine's text command without a device runs on the Echo you spoke to", async () => {
  assert.deepEqual(await textCommandTarget({}), SPOKEN_TO);
  assert.deepEqual(await textCommandTarget({}, ""), SPOKEN_TO);
});

test("a scheduled routine's text command without a device runs on the first online Echo", async () => {
  // Basement is the first Echo but offline.
  assert.deepEqual(await textCommandTarget({}, undefined, SCHEDULE), { serial: "fam1", type: "ECHO4" });
  assert.deepEqual(await textCommandTarget({}, "", SCHEDULE), { serial: "fam1", type: "ECHO4" });
});

test("ALEXA_MCP_DEFAULT_DEVICE sets the default Echo, and an unknown name fails the write", async () => {
  // The setting replaces the Echo you spoke to as well as the first online Echo.
  assert.deepEqual(await textCommandTarget({}, "Kitchen"), { serial: "kit1", type: "SHOW" });
  assert.deepEqual(await textCommandTarget({}, "Kitchen", SCHEDULE), { serial: "kit1", type: "SHOW" });
  await assert.rejects(textCommandTarget({}, "Attic"), /ALEXA_MCP_DEFAULT_DEVICE: No Alexa device is named "Attic"/);
});

test("an action's device picks its Echo by name or serial", async () => {
  assert.deepEqual(await textCommandTarget({ device: "kitchen" }), { serial: "kit1", type: "SHOW" });
  assert.deepEqual(await textCommandTarget({ device: "kitchen" }, "Family Room"), { serial: "kit1", type: "SHOW" });
  assert.deepEqual(await textCommandTarget({ device: "base1" }), { serial: "base1", type: "DOT" });
  await assert.rejects(textCommandTarget({ device: "Attic" }), /No Alexa device is named "Attic"/);
});

test("an action's device conflicts with a serial in its payload and needs a text command", async () => {
  await assert.rejects(
    textCommandTarget({ device: "Kitchen", operationPayload: { deviceSerialNumber: "fam1" } }),
    /not both/,
  );
  await assert.rejects(
    writeRoutine(fakeAlexa({}, HOUSE), {
      name: "R",
      trigger: { kind: "utterance", utterance: "connector test" },
      actions: [{ type: "Alexa.Sound", device: "Kitchen", operationPayload: { soundStringId: "x" } }],
      dryRun: true,
    }),
    /applies only to Alexa\.TextCommand/,
  );
});

test("a serial given without its deviceType gets that device's own type", async () => {
  assert.deepEqual(
    await textCommandTarget({ operationPayload: { deviceSerialNumber: "kit1" } }),
    { serial: "kit1", type: "SHOW" },
  );
});

test("isVoiceRoutine is true only when every trigger is a voice phrase", () => {
  assert.equal(isVoiceRoutine(storedRoutine()), true);
  const scheduled = { triggers: [{ type: "AbsoluteTimeSchedule", payload: {} }] };
  assert.equal(isVoiceRoutine(scheduled), false);
  assert.equal(isVoiceRoutine({ triggers: [...storedRoutine().triggers, ...scheduled.triggers] }), false);
  assert.equal(isVoiceRoutine({ triggers: [] }), false);
  assert.equal(isVoiceRoutine(undefined), false);
});

// A stored routine with a daily 07:00 trigger, shaped like getAutomationRoutines returns it.
const scheduledRoutine = () => ({
  ...storedRoutine(),
  triggers: [{
    type: "AbsoluteTimeSchedule",
    skillId: null,
    payload: {
      schedule: {
        "@type": "RRULE",
        triggerTime: "070000",
        timeZoneId: "America/New_York",
        recurrence: "RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=SU,MO,TU,WE,TH,FR,SA",
      },
    },
  }],
});
const NEW_ACTIONS = [{ type: "Alexa.TextCommand", operationPayload: { text: "turn on Garage Party" } }];

test("an update's text command follows the routine's current trigger when none is passed", async () => {
  await withDefaultDevice(undefined, async () => {
    const voice = await updateRoutine(fakeAlexaWithRoutine(storedRoutine(), HOUSE), "amzn1.alexa.automation.r1", {
      actions: NEW_ACTIONS,
      dryRun: true,
    });
    assert.deepEqual(target(voice), SPOKEN_TO);
    const scheduled = await updateRoutine(fakeAlexaWithRoutine(scheduledRoutine(), HOUSE), "amzn1.alexa.automation.r1", {
      actions: NEW_ACTIONS,
      dryRun: true,
    });
    assert.deepEqual(target(scheduled), { serial: "fam1", type: "ECHO4" });
  });
});

test("an update's text command follows the trigger passed with it", async () => {
  await withDefaultDevice(undefined, async () => {
    const toSchedule = await updateRoutine(fakeAlexaWithRoutine(storedRoutine(), HOUSE), "amzn1.alexa.automation.r1", {
      trigger: SCHEDULE,
      actions: NEW_ACTIONS,
      dryRun: true,
    });
    assert.deepEqual(target(toSchedule), { serial: "fam1", type: "ECHO4" });
    const toVoice = await updateRoutine(fakeAlexaWithRoutine(scheduledRoutine(), HOUSE), "amzn1.alexa.automation.r1", {
      trigger: VOICE,
      actions: NEW_ACTIONS,
      dryRun: true,
    });
    assert.deepEqual(target(toVoice), SPOKEN_TO);
  });
});

test("ALEXA_MCP_DEFAULT_DEVICE also replaces the Echo you spoke to on an update", async () => {
  await withDefaultDevice("Kitchen", async () => {
    const res = await updateRoutine(fakeAlexaWithRoutine(storedRoutine(), HOUSE), "amzn1.alexa.automation.r1", {
      actions: NEW_ACTIONS,
      dryRun: true,
    });
    assert.deepEqual(target(res), { serial: "kit1", type: "SHOW" });
  });
});

test("an update without actions re-sends the stored Echo unchanged", async () => {
  const routine = storedRoutine();
  routine.sequence.startNode.operationPayload = { text: "what time is it", deviceSerialNumber: "base1", deviceType: "DOT" };
  await withDefaultDevice(undefined, async () => {
    const res = await updateRoutine(fakeAlexaWithRoutine(routine, HOUSE), routine.automationId, { name: "New", dryRun: true });
    assert.deepEqual(target(res), { serial: "base1", type: "DOT" });
  });
});

// Synthetic voice-person fixtures; never use IDs copied from an Amazon account.
const PERSON_A = { id: "fake-person-a" };
const PERSON_B = { id: "fake-person-b" };
const writePayloads = (res) => res.body.triggerJsonList.map((t) => JSON.parse(JSON.parse(t).payload));
const withPerson = (person = PERSON_A, encoded = false) => {
  const r = storedRoutine();
  r.triggers[0].payload.person = person;
  if (encoded) r.triggers[0].payload = JSON.stringify(r.triggers[0].payload);
  return r;
};

for (const triggerPersonId of [undefined, null, "fake-person-a"]) {
  test(`create voice person ${String(triggerPersonId)}: double encoding and dryRun stay intact`, async () => {
    const alexa = fakeAlexa({});
    const res = await writeRoutine(alexa, { ...routineSpec, triggerPersonId, dryRun: true });
    assert.deepEqual(writePayloads(res)[0].person, triggerPersonId == null ? null : PERSON_A);
    assert.equal(res.body.triggerJson, res.body.triggerJsonList[0]);
    assert.equal(Object.hasOwn(res.body, "personId"), false, "do not invent an unverified top-level write field");
    assert.equal(res.dryRun, true);
    assert.ok(alexa.calls.every((c) => c.path === "/api/behaviors/operation/validate"));
  });
}

for (const encoded of [false, true]) {
  for (const changePhrases of [false, true]) {
    for (const triggerPersonId of [undefined, null, "fake-person-b"]) {
      test(`update person: encoded=${encoded}, new phrases=${changePhrases}, ID=${String(triggerPersonId)}`, async () => {
        const r = withPerson(PERSON_A, encoded);
        const before = structuredClone(r);
        const alexa = fakeAlexaWithRoutine(r);
        const res = await updateRoutine(alexa, r.automationId, {
          ...(triggerPersonId === undefined ? {} : { triggerPersonId }),
          ...(changePhrases ? { trigger: { kind: "utterance", utterance: "new phrase", utterances: ["new phrase", "another phrase"] } } : {}),
          dryRun: true,
        });
        const p = writePayloads(res)[0];
        assert.deepEqual(p.person, triggerPersonId === undefined ? PERSON_A : triggerPersonId === null ? null : PERSON_B);
        assert.deepEqual(p.utterances, changePhrases ? ["new phrase", "another phrase"] : ["lights on", "turn the lights on"]);
        assert.equal(res.body.name, before.name);
        assert.equal(res.body.status, before.status);
        assert.deepEqual(r, before, "no mutation of the read object");
        assert.ok(alexa.calls.every((c) => c.path === "/api/behaviors/operation/validate"));
      });
    }
  }
}

test("adding phrases preserves a complete common person object across multiple triggers", async () => {
  const r = twoTriggerRoutine();
  const person = { ...PERSON_A, extra: "synthetic-metadata" };
  r.triggers.forEach((t) => { t.payload.person = { ...person }; });
  const res = await updateRoutine(fakeAlexaWithRoutine(r), r.automationId, { trigger: VOICE, dryRun: true });
  assert.deepEqual(writePayloads(res)[0].person, person);
});

test("person-only update retains all triggers and their unrelated payload fields", async () => {
  for (const triggerPersonId of [null, "fake-person-b"]) {
    const r = twoTriggerRoutine();
    r.triggers.forEach((t) => { t.payload.person = PERSON_A; });
    const res = await updateRoutine(fakeAlexaWithRoutine(r), r.automationId, { triggerPersonId, dryRun: true });
    assert.equal(res.body.triggerJsonList.length, 2);
    writePayloads(res).forEach((p, i) => assert.deepEqual(p, { ...r.triggers[i].payload, person: triggerPersonId === null ? null : PERSON_B }));
  }
});

test("omitted person stays unbound when changing an unbound routine's phrases", async () => {
  for (const person of [undefined, null]) {
    const r = withPerson(person);
    if (person === undefined) delete r.triggers[0].payload.person;
    const res = await updateRoutine(fakeAlexaWithRoutine(r), r.automationId, { trigger: VOICE, dryRun: true });
    assert.equal(writePayloads(res)[0].person, null);
  }
});

test("different person bindings fail before validation/writes, but untouched triggers remain safe", async () => {
  for (const second of [PERSON_B, null]) {
    const r = twoTriggerRoutine();
    r.triggers[0].payload.person = PERSON_A;
    r.triggers[1].payload.person = second;
    for (const opts of [{ trigger: VOICE }, { triggerPersonId: null }, { triggerPersonId: "fake-person-b" }, { trigger: VOICE, triggerPersonId: "fake-person-b" }]) {
      const alexa = fakeAlexaWithRoutine(r);
      await assert.rejects(updateRoutine(alexa, r.automationId, { ...opts, dryRun: true }), /different person bindings/);
      assert.equal(alexa.calls.length, 0);
    }
    const res = await updateRoutine(fakeAlexaWithRoutine(r), r.automationId, { name: "Renamed", dryRun: true });
    assert.deepEqual(writePayloads(res).map((p) => p.person), [PERSON_A, second]);
  }
});

test("time triggers reject person parameters, including null and existing bindings", async () => {
  for (const triggerPersonId of [null, "fake-person-a"]) {
    const create = fakeAlexa({});
    await assert.rejects(writeRoutine(create, { ...routineSpec, trigger: SCHEDULE, triggerPersonId, dryRun: true }), /voice trigger/);
    assert.equal(create.calls.length, 0);
    const r = storedRoutine();
    r.triggers = [buildTrigger(SCHEDULE, ctx)];
    for (const extra of [{}, { trigger: SCHEDULE }]) {
      const alexa = fakeAlexaWithRoutine(r);
      await assert.rejects(updateRoutine(alexa, r.automationId, { ...extra, triggerPersonId, dryRun: true }), /voice triggers|schedule/);
      assert.equal(alexa.calls.length, 0);
    }
  }
  const r = withPerson();
  await assert.rejects(updateRoutine(fakeAlexaWithRoutine(r), r.automationId, { trigger: SCHEDULE, dryRun: true }), /person binding.*schedule/);
  const mixed = withPerson();
  mixed.triggers.push(buildTrigger(SCHEDULE, ctx));
  await assert.rejects(updateRoutine(fakeAlexaWithRoutine(mixed), mixed.automationId, { triggerPersonId: null, dryRun: true }), /only voice triggers/);
  const unbound = storedRoutine();
  const res = await updateRoutine(fakeAlexaWithRoutine(unbound), unbound.automationId, { trigger: SCHEDULE, dryRun: true });
  assert.equal(JSON.parse(res.body.triggerJson).type, "AbsoluteTimeSchedule");
});

test("invalid person IDs and malformed existing voice payloads fail closed", async () => {
  for (const triggerPersonId of ["", "  "]) {
    await assert.rejects(writeRoutine(fakeAlexa({}), { ...routineSpec, triggerPersonId, dryRun: true }), /non-empty ID/);
  }
  for (const payload of ["invalid-json", "null", null, { person: "unknown-format" }, { person: { id: "" } }]) {
    const r = storedRoutine();
    r.triggers[0].payload = payload;
    const alexa = fakeAlexaWithRoutine(r);
    await assert.rejects(updateRoutine(alexa, r.automationId, { trigger: VOICE, dryRun: true }), /Cannot preserve person/);
    assert.equal(alexa.calls.length, 0);
  }
});

test("listing exposes each voice trigger's person ID, preserving ambiguous associations", async () => {
  const { routineTriggerPersons } = await import("../dist/routines.js");
  const r = twoTriggerRoutine();
  r.triggers[0].payload.person = PERSON_A;
  r.triggers[1].payload = JSON.stringify({ ...r.triggers[1].payload, person: PERSON_B });
  r.triggers.push(buildTrigger(SCHEDULE, ctx));
  assert.deepEqual(routineTriggerPersons(r), [{ triggerIndex: 0, personId: "fake-person-a" }, { triggerIndex: 1, personId: "fake-person-b" }]);
  assert.deepEqual(routineTriggerPersons(storedRoutine()), [{ triggerIndex: 0, personId: null }]);
  assert.deepEqual(routineTriggerPersons({ triggers: [buildTrigger(SCHEDULE, ctx)] }), []);
});
