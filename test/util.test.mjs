import { test } from "node:test";
import assert from "node:assert/strict";
import {
  flattenAppliances,
  collectRoutineTargets,
  mapSmarthomeEntities,
  sameDeviceName,
  findDevice,
  pickDefaultEcho,
  configuredDefaultDevice,
} from "../dist/util.js";

test("flattenAppliances walks the nested phoenix tree + dedupes by applianceId", () => {
  const phoenix = {
    locationDetails: {
      Default_Location: {
        amazonBridgeDetails: {
          amazonBridgeDetails: {
            bridgeA: { applianceDetails: { applianceDetails: {
              x: { applianceId: "A1", friendlyName: "Lamp", entityId: "e1" },
              y: { applianceId: "A2", friendlyName: "Plug", entityId: "e2" },
            } } },
            bridgeB: { applianceDetails: { applianceDetails: {
              z: { applianceId: "A1", friendlyName: "Lamp dup", entityId: "e1" }, // dup id
            } } },
          },
        },
      },
    },
  };
  const list = flattenAppliances(phoenix);
  assert.equal(list.length, 2); // A1 deduped
  assert.deepEqual(list.map((a) => a.applianceId).sort(), ["A1", "A2"]);
});

test("flattenAppliances tolerates junk / empty input", () => {
  assert.deepEqual(flattenAppliances(null), []);
  assert.deepEqual(flattenAppliances({}), []);
  assert.deepEqual(flattenAppliances({ a: 1, b: "x", c: [1, 2] }), []);
});

const routine = (name, ...targets) => ({
  name,
  automationId: "amzn1.alexa.automation." + name,
  sequence: {
    "@type": "com.amazon.alexa.behaviors.model.Sequence",
    startNode: {
      "@type": "com.amazon.alexa.behaviors.model.SerialNode",
      nodesToExecute: [
        {
          "@type": "com.amazon.alexa.behaviors.model.ParallelNode",
          nodesToExecute: targets.map((t) => ({
            "@type": "com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode",
            type: "Alexa.SmartHome.Batch",
            operationPayload: { target: t, operations: [{ type: "sceneActivate" }] },
          })),
        },
      ],
    },
  },
});

test("collectRoutineTargets extracts nested action targets", () => {
  const t = collectRoutineTargets(routine("R", "dev-1", "dev-2"));
  assert.deepEqual(t.map((x) => x.target).sort(), ["dev-1", "dev-2"]);
  assert.equal(t[0].op, "sceneActivate");
});

test("collectRoutineTargets: no targets / malformed routine", () => {
  assert.deepEqual(collectRoutineTargets({}), []);
  assert.deepEqual(collectRoutineTargets({ sequence: { startNode: null } }), []);
});

test("broken-reference detection: target missing from the valid set", () => {
  // mirror the audit logic: a target not in the valid id universe is dangling
  const valid = new Set(["dev-1", "dev-2"]);
  const targets = collectRoutineTargets(routine("R", "dev-1", "dev-GONE"));
  const dangling = targets.filter((t) => !valid.has(t.target));
  assert.deepEqual(dangling.map((d) => d.target), ["dev-GONE"]);
});

test("library log lines that may carry credentials are dropped, harmless ones pass", async () => {
  const { isSensitiveLogLine, redactingLogger } = await import("../dist/util.js");
  const leaky = [
    JSON.stringify({ refreshToken: "Atnr|x", macDms: { device_private_key: "k" } }),
    "Alexa-Cookie: Update Cookie session-id = 123-456",
    "Alexa-Cookie: Sending Request with {\"host\":\"www.amazon.com\"}",
    "Alexa-Cookie: Result: csrf=abc, Cookie=x",
    "Handle token registration Start: {}",
    "Alexa-Cookie: Response (302) - Redirect to https://www.amazon.com/ap/maplanding?openid.oa2.access_token=Atna",
  ];
  for (const line of leaky) assert.ok(isSensitiveLogLine(line), line);
  const fine = [
    "Alexa-Remote: Use as Login-Amazon-URL: amazon.com",
    "Alexa-Cookie: Proxy-Mode enabled if needed: 192.168.1.10:3456 to listen on 0.0.0.0",
    "Alexa-Remote: Authentication checked: true",
  ];
  for (const line of fine) assert.ok(!isSensitiveLogLine(line), line);
  const seen = [];
  const log = redactingLogger((m) => seen.push(m));
  [...leaky, ...fine].forEach(log);
  assert.deepEqual(seen, fine);
});

test("mapSmarthomeEntities reports Amazon's category as type and filters on it", () => {
  // Shaped like GET /api/behaviors/entities?skillId=amzn1.ask.1p.smarthome:
  // the category lives in providerData.categoryType.
  const raw = [
    { id: "s1", displayName: "Garage Party", providerData: { categoryType: "SCENE" } },
    { id: "g1", displayName: "Kitchen", providerData: { categoryType: "GROUP" } },
    { id: "a1", displayName: "Kitchen", providerData: { categoryType: "APPLIANCE" } },
    { id: "virtual@LIGHT@X", displayName: "Lights", providerData: { categoryType: "VIRTUALGROUP" } },
    { id: "n1", displayName: "No category" },
  ];

  assert.deepEqual(mapSmarthomeEntities(raw), [
    { name: "Garage Party", type: "SCENE", id: "s1" },
    { name: "Kitchen", type: "GROUP", id: "g1" },
    { name: "Kitchen", type: "APPLIANCE", id: "a1" },
    { name: "Lights", type: "VIRTUALGROUP", id: "virtual@LIGHT@X" },
    { name: "No category", type: undefined, id: "n1" },
  ]);

  // type matches the category exactly, ignoring case.
  assert.deepEqual(mapSmarthomeEntities(raw, { type: "scene" }).map((e) => e.id), ["s1"]);
  assert.deepEqual(mapSmarthomeEntities(raw, { type: "GROUP" }).map((e) => e.id), ["g1"]);
  assert.deepEqual(mapSmarthomeEntities(raw, { type: "VIRTUAL" }), []);

  // filter still searches the whole raw record, and combines with type.
  assert.deepEqual(mapSmarthomeEntities(raw, { filter: "kitchen" }).map((e) => e.id), ["g1", "a1"]);
  assert.deepEqual(mapSmarthomeEntities(raw, { filter: "kitchen", type: "appliance" }).map((e) => e.id), ["a1"]);

  // Anything that isn't a list maps to an empty list.
  assert.deepEqual(mapSmarthomeEntities(null), []);
  assert.deepEqual(mapSmarthomeEntities({ error: "x" }), []);
});

// Shaped like getDevices' list; the order is Amazon's.
const accountDevices = [
  { accountName: "This Device", deviceFamily: "VOX", deviceType: "APP", serialNumber: "app1", online: true },
  { accountName: "Basement", deviceFamily: "ECHO", deviceType: "DOT", serialNumber: "base1", online: false },
  { accountName: "Everywhere", deviceFamily: "WHA", deviceType: "GRP", serialNumber: "wha1", online: true },
  { accountName: "Family Room", deviceFamily: "ECHO", deviceType: "ECHO4", serialNumber: "fam1", online: true },
  { accountName: "Amelia's Room", deviceFamily: "ROOK", deviceType: "SPOT", serialNumber: "rook1", online: true },
  { accountName: "This Device", deviceFamily: "VOX", deviceType: "APP", serialNumber: "app2", online: true },
];

test("sameDeviceName ignores case, spacing and curly apostrophes", () => {
  assert.ok(sameDeviceName("Amelia\u2019s  Room", "amelia's room"));
  assert.ok(sameDeviceName(" Family Room ", "family room"));
  assert.ok(!sameDeviceName("Family Room", "Family"));
  assert.ok(!sameDeviceName("", ""));
  assert.ok(!sameDeviceName(undefined, ""));
});

test("findDevice matches a serial or a name, and refuses none or several", () => {
  assert.equal(findDevice(accountDevices, "fam1").accountName, "Family Room");
  assert.equal(findDevice(accountDevices, "family room").serialNumber, "fam1");
  assert.equal(findDevice(accountDevices, "Amelia\u2019s Room").serialNumber, "rook1");
  assert.throws(() => findDevice(accountDevices, "Attic"), /No Alexa device is named "Attic"/);
  assert.throws(() => findDevice(accountDevices, "This Device"), /2 Alexa devices .*app1, app2/);
  assert.throws(() => findDevice([], "Family Room"), /No Alexa device/);
});

test("pickDefaultEcho prefers the configured device, then an online Echo", () => {
  // Basement is the first Echo but offline: the first online one wins.
  assert.equal(pickDefaultEcho(accountDevices).serialNumber, "fam1");
  // An Echo screen (ROOK/KNIGHT) counts as an Echo; the app and groups don't.
  const noSpeaker = accountDevices.filter((d) => d.deviceFamily !== "ECHO");
  assert.equal(pickDefaultEcho(noSpeaker).serialNumber, "rook1");
  // With every Echo offline, the first Echo is still used.
  const allOffline = accountDevices.map((d) => ({ ...d, online: false }));
  assert.equal(pickDefaultEcho(allOffline).serialNumber, "base1");
  // No Echo at all: the first device.
  assert.equal(pickDefaultEcho(accountDevices.filter((d) => d.deviceFamily === "VOX")).serialNumber, "app1");
  assert.equal(pickDefaultEcho([]), undefined);
  // A configured device wins even when offline; an unknown one throws.
  assert.equal(pickDefaultEcho(accountDevices, "Basement").serialNumber, "base1");
  assert.throws(() => pickDefaultEcho(accountDevices, "Attic"), /^Error: ALEXA_MCP_DEFAULT_DEVICE: No Alexa device/);
});

test("configuredDefaultDevice treats unset and empty (as compose passes it) as none", () => {
  assert.equal(configuredDefaultDevice(undefined), undefined);
  assert.equal(configuredDefaultDevice(""), undefined);
  assert.equal(configuredDefaultDevice("  "), undefined);
  assert.equal(configuredDefaultDevice(" Family Room "), "Family Room");
});
