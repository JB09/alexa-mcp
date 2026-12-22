import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import AlexaRemote from "alexa-remote2";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";

// A fake registration only; every library method used below is stubbed.
const dir = mkdtempSync(join(tmpdir(), "alexa-person-tools-"));
process.env.ALEXA_MCP_AUTH_PATH = join(dir, "synthetic.json");
process.env.ALEXA_MCP_ALLOW_WRITE = "1";
writeFileSync(process.env.ALEXA_MCP_AUTH_PATH, '{"synthetic":true}', { mode: 0o600 });
const { createServer } = await import("../dist/index.js");
const { resetAlexa } = await import("../dist/session.js");

test("alexa_list_persons maps the profile GraphQL answer and surfaces errors", async () => {
  const { mapProfiles, LIST_PROFILES_QUERY } = await import("../dist/index.js");
  assert.match(LIST_PROFILES_QUERY, /listProfiles/);
  assert.deepEqual(mapProfiles({ data: { account: { profiles: [
    { personId: "amzn1.actor.person.did.FAKEA", name: { firstName: "Ann", lastName: null }, profileType: "ADULT", alexaInfo: { biometrics: { voice: { isEnrolled: true } } } },
    { personId: "amzn1.actor.person.did.FAKEB", name: { firstName: "Kid" }, profileType: "CHILD", alexaInfo: null },
    { personId: null },
  ] } } }), [
    { personId: "amzn1.actor.person.did.FAKEA", firstName: "Ann", lastName: null, profileType: "ADULT", voiceEnrolled: true },
    { personId: "amzn1.actor.person.did.FAKEB", firstName: "Kid", lastName: null, profileType: "CHILD", voiceEnrolled: null },
  ]);
  assert.throws(() => mapProfiles({ errors: [{ message: "denied" }] }), /denied/);
});

test("MCP create/update pass person IDs through, list reports them, and dryRun never writes", async () => {
  const routine = {
    automationId: "fake-routine", name: "Synthetic", status: "DISABLED",
    triggers: [{ type: "CustomUtterance", payload: { utterance: "old phrase", utterances: ["old phrase"], person: { id: "fake-person-a" } } }],
    sequence: { startNode: { "@type": "com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode", type: "Alexa.TextCommand", operationPayload: { text: "what time is it" } } },
  };
  const validations = [];
  mock.method(AlexaRemote.prototype, "init", (_options, cb) => cb());
  mock.method(AlexaRemote.prototype, "getAutomationRoutines", (_limit, cb) => cb(null, [routine]));
  mock.method(AlexaRemote.prototype, "getDevices", (cb) => cb(null, { devices: [{ deviceFamily: "ECHO", deviceOwnerCustomerId: "fake-customer", deviceType: "fake-type", serialNumber: "fake-serial", online: true }] }));
  mock.method(AlexaRemote.prototype, "httpsGet", (_check, path, cb, flags) => {
    assert.equal(path, "/api/behaviors/operation/validate", "no routine write or other network call");
    validations.push(path);
    cb(null, { result: "VALID", operationPayload: JSON.parse(flags.data).operationPayload });
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(b);
  const client = new Client({ name: "synthetic-tests", version: "1" });
  await client.connect(a);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };
  try {
    const list = await call("alexa_list_routines", {});
    assert.deepEqual(list[0].triggerPersons, [{ triggerIndex: 0, personId: "fake-person-a" }]);
    const bodyPerson = (r) => JSON.parse(JSON.parse(r.body.triggerJson).payload).person;
    for (const id of [undefined, null, "fake-person-b"]) {
      const args = { ...(id === undefined ? {} : { triggerPersonId: id }), confirm: true, dryRun: true };
      const created = await call("alexa_create_routine", { ...args, name: "Synthetic", triggerUtterance: "new phrase", actions: [{ type: "Alexa.TextCommand", operationPayload: { text: "what time is it" } }] });
      assert.deepEqual(bodyPerson(created), id == null ? null : { id });
      for (const phrases of [{}, { triggerUtterances: ["new phrase", "extra phrase"] }]) {
        const updated = await call("alexa_update_routine", { ...args, ...phrases, automationId: "fake-routine" });
        assert.deepEqual(bodyPerson(updated), id === undefined ? { id: "fake-person-a" } : id === null ? null : { id });
      }
    }
    assert.equal(validations.length, 9);
  } finally {
    await client.close();
    resetAlexa();
    mock.restoreAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
