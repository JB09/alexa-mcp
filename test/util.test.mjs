import { test } from "node:test";
import assert from "node:assert/strict";
import { flattenAppliances, collectRoutineTargets, mapSmarthomeEntities } from "../dist/util.js";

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
    { id: "virtual@LIGHT@X", displayName: "Lights", providerData: { categoryType: "VIRTUAL_TEST" } },
    { id: "n1", displayName: "No category" },
  ];

  assert.deepEqual(mapSmarthomeEntities(raw), [
    { name: "Garage Party", type: "SCENE", id: "s1" },
    { name: "Kitchen", type: "GROUP", id: "g1" },
    { name: "Kitchen", type: "APPLIANCE", id: "a1" },
    { name: "Lights", type: "VIRTUAL_TEST", id: "virtual@LIGHT@X" },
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
