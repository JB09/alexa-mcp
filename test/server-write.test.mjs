// Write tools are registered at import time, so this file (its own process
// under `node --test`) turns them on before importing the server.
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.ALEXA_MCP_ALLOW_WRITE = "1";
const { createServer } = await import("../dist/index.js");
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");

async function listTools() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  const { tools } = await client.listTools();
  await client.close();
  return Object.fromEntries(tools.map((t) => [t.name, t]));
}

test("each createServer() gets every tool, write tools included when enabled", async () => {
  const a = await listTools();
  const b = await listTools();
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
  for (const t of ["alexa_create_routine", "alexa_update_routine", "alexa_rename_routine", "alexa_delete_routine"]) {
    assert.ok(a[t], t);
  }
});

test("create takes triggerUtterances and still accepts triggerUtterance", async () => {
  const { inputSchema } = (await listTools()).alexa_create_routine;
  assert.equal(inputSchema.properties.triggerUtterances.type, "array");
  assert.ok(inputSchema.properties.triggerUtterance);
  assert.ok(inputSchema.required.includes("confirm"));
  assert.ok(inputSchema.required.includes("actions"));
});

test("update only requires automationId + confirm (everything else is kept when omitted)", async () => {
  const { inputSchema } = (await listTools()).alexa_update_routine;
  assert.deepEqual([...inputSchema.required].sort(), ["automationId", "confirm"]);
  assert.equal(inputSchema.properties.triggerUtterances.type, "array");
});
