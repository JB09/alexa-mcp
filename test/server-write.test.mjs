// Write tools are registered at import time, so this file (its own process
// under `node --test`) turns them on before importing the server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { tmpdir } from "node:os";

process.env.ALEXA_MCP_ALLOW_WRITE = "1";
// No token: if a call ever got past input validation it would stop at "no auth"
// instead of reaching a real Amazon account from the repo's .auth/alexa.json.
process.env.ALEXA_MCP_AUTH_PATH = join(tmpdir(), `alexa-mcp-test-no-token-${process.pid}.json`);
const { createServer } = await import("../dist/index.js");
const { Client, StreamableHTTPClientTransport } = await import("@modelcontextprotocol/client");
const { InMemoryTransport, createMcpHandler } = await import("@modelcontextprotocol/server");

// One client per protocol era: 2025-era over an in-memory pair (initialize
// handshake), 2026-07-28 through the HTTP handler served in-process.
const ERAS = {
  async legacy() {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await createServer().connect(serverSide);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(clientSide);
    return client;
  },
  async modern() {
    const handler = createMcpHandler(() => createServer());
    const client = new Client({ name: "test", version: "0" }, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://test.local/mcp"), {
        fetch: (url, init) => handler.fetch(new Request(url, init)),
      }),
    );
    assert.equal(client.getProtocolEra(), "modern");
    return client;
  },
};

async function withClient(era, fn) {
  const client = await ERAS[era]();
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

for (const era of Object.keys(ERAS)) {
  test(`${era}: the server sends its instructions and alexa_get_guide returns the guide`, async () => {
    await withClient(era, async (c) => {
      assert.match(c.getInstructions() ?? "", /alexa_get_guide/);
      const res = await c.callTool({ name: "alexa_get_guide", arguments: {} });
      assert.ok(!res.isError, JSON.stringify(res));
      assert.ok(res.content[0].text.startsWith("# Alexa routines for Home Assistant"));
    });
  });
}

const listTools = (era) =>
  withClient(era, async (c) => Object.fromEntries((await c.listTools()).tools.map((t) => [t.name, t])));

for (const era of Object.keys(ERAS)) {
  test(`${era}: each createServer() gets every tool, write tools included when enabled`, async () => {
    const a = await listTools(era);
    const b = await listTools(era);
    assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort());
    for (const t of ["alexa_create_routine", "alexa_update_routine", "alexa_rename_routine", "alexa_delete_routine"]) {
      assert.ok(a[t], t);
    }
  });

  test(`${era}: create takes triggerUtterances and still accepts triggerUtterance`, async () => {
    const { inputSchema } = (await listTools(era)).alexa_create_routine;
    assert.equal(inputSchema.properties.triggerUtterances.type, "array");
    assert.ok(inputSchema.properties.triggerUtterance);
    assert.ok(inputSchema.required.includes("confirm"));
    assert.ok(inputSchema.required.includes("actions"));
    // Action payloads stay free-form objects (zod 4 record with string keys).
    const action = inputSchema.properties.actions.items;
    assert.equal(action.properties.operationPayload.type, "object");
  });

  test(`${era}: update only requires automationId + confirm (everything else is kept when omitted)`, async () => {
    const { inputSchema } = (await listTools(era)).alexa_update_routine;
    assert.deepEqual([...inputSchema.required].sort(), ["automationId", "confirm"]);
    assert.equal(inputSchema.properties.triggerUtterances.type, "array");
  });

  test(`${era}: a write call without confirm:true is refused before its handler runs`, async () => {
    await withClient(era, async (c) => {
      for (const confirm of [undefined, false, "true"]) {
        const args = { automationId: "amzn1.alexa.automation.test", ...(confirm === undefined ? {} : { confirm }) };
        const res = await c.callTool({ name: "alexa_delete_routine", arguments: args }).catch((e) => ({ thrown: e }));
        const text = res.thrown ? String(res.thrown.message) : res.content?.map((x) => x.text).join(" ");
        assert.ok(res.thrown || res.isError, `confirm=${JSON.stringify(confirm)} must be refused`);
        assert.match(text, /confirm/i, `refusal names the confirm field: ${text}`);
        // The handler never ran: it would have stopped at the missing token.
        assert.doesNotMatch(text, /No Alexa auth found/);
      }
    });
  });
}

test("with no token a tool call says there is no login yet and gives the full re-login command", async () => {
  await withClient("legacy", async (c) => {
    const res = await c.callTool({ name: "alexa_list_devices", arguments: {} });
    const text = res.content?.map((x) => x.text).join(" ");
    assert.ok(res.isError);
    assert.match(text, /There is no Amazon login yet/);
    // The Docker login needs the host's LAN IP; a command without it would fail.
    assert.ok(
      text.includes(
        "docker run --rm -it -v alexa-mcp-data:/data -p <host LAN IP>:3456:3456 " +
          "-e ALEXA_MCP_PROXY_IP=<host LAN IP> ghcr.io/jb09/alexa-mcp:latest node dist/auth-cli.js",
      ),
      text,
    );
    assert.doesNotMatch(text, /refused the stored login/);
  });
});

test("routine writes refuse trigger fields they would otherwise drop, before any login", async () => {
  await withClient("legacy", async (c) => {
    const cases = [
      [{ automationId: "a1", triggerDays: ["SA", "SU"] }, /need triggerTime/],
      [{ automationId: "a1", triggerTimeZone: "America/New_York" }, /need triggerTime/],
      [{ automationId: "a1", triggerUtterances: ["  "] }, /contain no words/],
      [{ automationId: "a1", triggerUtterance: "movie time", triggerTime: "20:00" }, /not both/],
    ];
    for (const [args, expected] of cases) {
      const res = await c.callTool({ name: "alexa_update_routine", arguments: { ...args, confirm: true } });
      const text = res.content?.map((x) => x.text).join(" ");
      assert.ok(res.isError, JSON.stringify(args));
      assert.match(text, expected);
      assert.doesNotMatch(text, /No Alexa auth found/, "refused before reaching the login");
    }
    const create = await c.callTool({
      name: "alexa_create_routine",
      arguments: {
        name: "x",
        triggerUtterances: [" "],
        actions: [{ type: "Alexa.TextCommand", operationPayload: { text: "turn on x" } }],
        confirm: true,
      },
    });
    assert.ok(create.isError);
    assert.match(create.content.map((x) => x.text).join(" "), /contain no words/);
  });
});

for (const era of Object.keys(ERAS)) {
  test(`${era}: person parameter schema and schedule conflicts preserve write guards`, async () => {
    const tools = await listTools(era);
    for (const name of ["alexa_create_routine", "alexa_update_routine"]) {
      const schema = tools[name].inputSchema;
      assert.ok(schema.properties.triggerPersonId);
      assert.ok(!schema.required.includes("triggerPersonId"));
      await withClient(era, async (c) => {
        const base = name === "alexa_create_routine"
          ? { name: "Synthetic", actions: [{ type: "Alexa.TextCommand", operationPayload: { text: "what time is it" } }] }
          : { automationId: "fake-routine" };
        for (const triggerPersonId of [null, "fake-person-a"]) {
          const res = await c.callTool({ name, arguments: { ...base, triggerPersonId, triggerTime: "09:00", confirm: true, dryRun: true } });
          assert.ok(res.isError);
          assert.match(res.content[0].text, /triggerPersonId.*voice trigger/);
          assert.doesNotMatch(res.content[0].text, /No Alexa auth found/);
        }
        for (const triggerPersonId of ["", " ", 42, {}]) {
          const res = await c.callTool({ name, arguments: { ...base, triggerUtterance: "synthetic phrase", triggerPersonId, confirm: true, dryRun: true } }).catch(() => ({ isError: true }));
          assert.ok(res.isError);
        }
        for (const confirm of [undefined, false]) {
          const res = await c.callTool({ name, arguments: { ...base, triggerUtterance: "synthetic phrase", triggerPersonId: "fake-person-a", dryRun: true, ...(confirm === undefined ? {} : { confirm }) } }).catch(() => ({ isError: true }));
          assert.ok(res.isError);
        }
      });
    }
  });
}
