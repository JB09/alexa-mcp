import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { randomUUID } from "node:crypto";
import { generateKeyPair, exportJWK, createLocalJWKSet, SignJWT } from "jose";
import { createHttpApp, matchesAllowlist, parseList } from "../dist/http.js";
import { createIdentityGate, pomeriumConfigFromEnv } from "../dist/pomerium.js";
import { createServer } from "../dist/index.js";

// Minimal HTTP client: fetch() will not let us set Host, which the guard tests need.
function send(port, { method = "POST", path = "/mcp", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

const MCP_HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } },
};
const TOOLS_LIST = { jsonrpc: "2.0", id: 2, method: "tools/list" };

// The transport answers in SSE frames; the JSON-RPC message is the `data:` line.
const rpc = (res) => JSON.parse(res.body.split("\n").find((l) => l.startsWith("data: ")).slice(6));

async function listen(opts) {
  const server = createHttpApp({ createServer, log: () => {}, ...opts });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, port: server.address().port };
}
const close = (server) => new Promise((r) => server.close(r));

// --- stateless MCP over HTTP ------------------------------------------------

let plain;
before(async () => (plain = await listen({})));
after(() => close(plain.server));

test("initialize answers 200 with no session header and issues no session id", async () => {
  const res = await send(plain.port, { headers: MCP_HEADERS, body: INIT });
  assert.equal(res.status, 200);
  assert.equal(res.headers["mcp-session-id"], undefined);
  const msg = rpc(res);
  assert.equal(msg.result.serverInfo.name, "alexa-mcp");
  assert.ok(msg.result.capabilities.tools);
});

test("tools/list answers on a fresh connection with no session header and no initialize", async () => {
  const res = await send(plain.port, {
    headers: { ...MCP_HEADERS, "MCP-Protocol-Version": "2025-06-18" },
    body: TOOLS_LIST,
  });
  assert.equal(res.status, 200);
  const names = rpc(res).result.tools.map((t) => t.name);
  for (const t of ["alexa_list_routines", "alexa_get_routine", "alexa_list_scenes"]) assert.ok(names.includes(t), t);
  // Read-only by default: no write tools without ALEXA_MCP_ALLOW_WRITE=1.
  assert.ok(!names.includes("alexa_create_routine"));
});

test("a fresh Mcp-Session-Id on every request is accepted (claude.ai connector, SEP-2567)", async () => {
  for (let i = 0; i < 3; i++) {
    const res = await send(plain.port, {
      headers: { ...MCP_HEADERS, "Mcp-Session-Id": randomUUID() },
      body: { ...TOOLS_LIST, id: 10 + i },
    });
    assert.equal(res.status, 200);
    assert.ok(rpc(res).result.tools.length > 0);
  }
});

test("concurrent requests are served independently", async () => {
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) => send(plain.port, { headers: MCP_HEADERS, body: { ...TOOLS_LIST, id: 100 + i } })),
  );
  results.forEach((res, i) => {
    assert.equal(res.status, 200);
    assert.equal(rpc(res).id, 100 + i);
  });
});

test("GET /mcp is 405 (no standalone stream in stateless mode); unknown paths 404; /healthz ok", async () => {
  assert.equal((await send(plain.port, { method: "GET", headers: MCP_HEADERS })).status, 405);
  assert.equal((await send(plain.port, { path: "/nope", headers: MCP_HEADERS, body: INIT })).status, 404);
  const h = await send(plain.port, { method: "GET", path: "/healthz" });
  assert.equal(h.status, 200);
  assert.equal(h.body, "ok");
});

// --- DNS-rebinding guard ------------------------------------------------------

test("allowlist matching is literal, case-insensitive, and name:* allows any port", () => {
  assert.ok(matchesAllowlist("alexa-mcp:8080", ["alexa-mcp:8080"]));
  assert.ok(matchesAllowlist("ALEXA-MCP:8080", ["alexa-mcp:8080"]));
  assert.ok(!matchesAllowlist("alexa-mcp:8080", ["alexa-mcp"])); // bare name never matches a port
  assert.ok(matchesAllowlist("alexa-mcp:9000", ["alexa-mcp:*"]));
  assert.ok(!matchesAllowlist("alexa-mcp-evil:9000", ["alexa-mcp:*"]));
  assert.deepEqual(parseList(" a, ,b ,"), ["a", "b"]);
});

test("guard: allowed Host 200, foreign Host 421, bad Origin 403, /healthz stays open", async () => {
  const { server, port } = await listen({ allowedHosts: ["alexa-mcp:8080"] });
  try {
    const okRes = await send(port, { headers: { ...MCP_HEADERS, Host: "alexa-mcp:8080" }, body: INIT });
    assert.equal(okRes.status, 200);
    const foreign = await send(port, { headers: { ...MCP_HEADERS, Host: "attacker.example.com" }, body: INIT });
    assert.equal(foreign.status, 421);
    const origin = await send(port, {
      headers: { ...MCP_HEADERS, Host: "alexa-mcp:8080", Origin: "https://attacker.example.com" },
      body: INIT,
    });
    assert.equal(origin.status, 403);
    const sameOrigin = await send(port, {
      headers: { ...MCP_HEADERS, Host: "alexa-mcp:8080", Origin: "https://alexa-mcp:8080" },
      body: INIT,
    });
    assert.equal(sameOrigin.status, 200);
    const health = await send(port, { method: "GET", path: "/healthz", headers: { Host: "attacker.example.com" } });
    assert.equal(health.status, 200);
  } finally {
    await close(server);
  }
});

// --- Pomerium identity gate ---------------------------------------------------

test("gate config reads the same env names and defaults as the owner's other MCP servers", () => {
  const off = pomeriumConfigFromEnv({});
  assert.equal(off.enabled, false);
  assert.deepEqual(off.headers, ["x-pomerium-assertion", "x-pomerium-jwt-assertion"]);
  const on = pomeriumConfigFromEnv({
    REQUIRE_POMERIUM_IDENTITY: "TRUE",
    POMERIUM_JWKS_URL: "https://alexa-mcp.example.com/.well-known/pomerium/jwks.json",
    POMERIUM_AUDIENCE: "alexa-mcp.example.com",
    POMERIUM_IDENTITY_HEADER: "X-Custom-Assertion",
  });
  assert.equal(on.enabled, true);
  assert.equal(on.audience, "alexa-mcp.example.com");
  assert.equal(on.issuer, undefined);
  assert.deepEqual(on.headers, ["x-custom-assertion"]);
});

test("gate refuses to start without a JWKS URL", () => {
  assert.throws(
    () => createIdentityGate({ enabled: true, headers: ["x-pomerium-assertion"], jwksUrl: "" }),
    /POMERIUM_JWKS_URL is not set/,
  );
});

test("gate: missing, forged, expired, wrong-audience and HS256 assertions are 401; a valid one passes", async () => {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const other = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  const keySet = createLocalJWKSet({ keys: [jwk] });
  const AUD = "alexa-mcp.example.com";
  const sign = (key, { aud = AUD, exp = "5m" } = {}) =>
    new SignJWT({ email: "owner@example.com" })
      .setProtectedHeader({ alg: "ES256", kid: "k1" })
      .setIssuedAt()
      .setAudience(aud)
      .setExpirationTime(exp)
      .sign(key);

  const identityGate = createIdentityGate(
    { enabled: true, headers: ["x-pomerium-assertion", "x-pomerium-jwt-assertion"], jwksUrl: "", audience: AUD },
    keySet,
  );
  const logs = [];
  const { server, port } = await listen({ identityGate, log: (m) => logs.push(m) });
  const call = (extra) => send(port, { headers: { ...MCP_HEADERS, ...extra }, body: INIT });
  try {
    assert.equal((await call({})).status, 401);
    assert.equal((await call({ "X-Pomerium-Assertion": await sign(other.privateKey) })).status, 401);
    assert.equal((await call({ "X-Pomerium-Assertion": await sign(privateKey, { exp: Math.floor(Date.now() / 1000) - 60 }) })).status, 401);
    assert.equal((await call({ "X-Pomerium-Assertion": await sign(privateKey, { aud: "other.example.com" }) })).status, 401);
    const hs = await new SignJWT({}).setProtectedHeader({ alg: "HS256" }).setAudience(AUD).setExpirationTime("5m")
      .sign(new TextEncoder().encode("0123456789abcdef0123456789abcdef"));
    assert.equal((await call({ "X-Pomerium-Assertion": hs })).status, 401);

    const valid = await sign(privateKey);
    const okRes = await call({ "X-Pomerium-Assertion": valid });
    assert.equal(okRes.status, 200);
    assert.equal(rpc(okRes).result.serverInfo.name, "alexa-mcp");
    // The general identity header works too.
    assert.equal((await call({ "X-Pomerium-Jwt-Assertion": valid })).status, 200);
    // /healthz is never gated.
    assert.equal((await send(port, { method: "GET", path: "/healthz" })).status, 200);

    // Rejections are logged with a reason, never with the token.
    assert.ok(logs.some((l) => /missing Pomerium assertion header/.test(l)));
    assert.ok(logs.some((l) => /invalid Pomerium assertion/.test(l)));
    assert.ok(!logs.some((l) => l.includes(valid.split(".")[2])));
  } finally {
    await close(server);
  }
});
