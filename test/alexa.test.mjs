import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, registrationName, needsRelogin, stopClient } from "../dist/alexa.js";
import { createRequire } from "node:module";

test("the login library strips Amazon's upgrade-insecure-requests (alexa-cookie2 >= 5.0.7)", () => {
  // Amazon's sign-in page sends `Content-Security-Policy: upgrade-insecure-requests`.
  // The login proxy is plain HTTP, so with alexa-cookie2 <= 5.0.6 the browser
  // switches to https://<host>:3456 when the email is submitted and the login dies
  // ("can't establish a secure connection"). 5.0.7 removes that directive.
  // Resolve it the way alexa-remote2 does, so this checks the copy actually used.
  const fromRemote = createRequire(createRequire(import.meta.url).resolve("alexa-remote2"));
  const { version } = fromRemote("alexa-cookie2/package.json");
  const [major, minor, patch] = version.split(".").map(Number);
  assert.ok(
    major > 5 || (major === 5 && (minor > 0 || patch >= 7)),
    `alexa-cookie2 ${version} lets Amazon's CSP break the login; need >= 5.0.7`,
  );
});

test("proxy login page language comes from ALEXA_MCP_PROXY_LANGUAGE, default en_US", () => {
  const saved = process.env.ALEXA_MCP_PROXY_LANGUAGE;
  try {
    delete process.env.ALEXA_MCP_PROXY_LANGUAGE;
    assert.equal(defaultConfig().proxyLanguage, "en_US");
    process.env.ALEXA_MCP_PROXY_LANGUAGE = "de_DE";
    assert.equal(defaultConfig().proxyLanguage, "de_DE");
  } finally {
    if (saved === undefined) delete process.env.ALEXA_MCP_PROXY_LANGUAGE;
    else process.env.ALEXA_MCP_PROXY_LANGUAGE = saved;
  }
});

test("the login defaults to a US account (amazon.com, en-US), also for empty values", () => {
  const keys = ["ALEXA_MCP_AMAZON_PAGE", "ALEXA_MCP_ACCEPT_LANGUAGE", "ALEXA_MCP_PROXY_LANGUAGE"];
  const saved = keys.map((k) => process.env[k]);
  try {
    for (const value of [undefined, ""]) {
      keys.forEach((k) => (value === undefined ? delete process.env[k] : (process.env[k] = value)));
      const cfg = defaultConfig();
      assert.equal(cfg.amazonPage, "amazon.com");
      assert.equal(cfg.acceptLanguage, "en-US");
      assert.equal(cfg.proxyLanguage, "en_US");
    }
    process.env.ALEXA_MCP_AMAZON_PAGE = "amazon.co.uk";
    assert.equal(defaultConfig().amazonPage, "amazon.co.uk");
  } finally {
    keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
  }
});

test("the login registers as alexa-mcp unless ALEXA_MCP_DEVICE_NAME says otherwise", () => {
  const saved = process.env.ALEXA_MCP_DEVICE_NAME;
  try {
    delete process.env.ALEXA_MCP_DEVICE_NAME;
    assert.equal(defaultConfig().deviceAppName, "alexa-mcp");
    process.env.ALEXA_MCP_DEVICE_NAME = ""; // compose passes an unset variable as ""
    assert.equal(defaultConfig().deviceAppName, "alexa-mcp");
    process.env.ALEXA_MCP_DEVICE_NAME = "Home Alexa MCP";
    assert.equal(defaultConfig().deviceAppName, "Home Alexa MCP");
  } finally {
    if (saved === undefined) delete process.env.ALEXA_MCP_DEVICE_NAME;
    else process.env.ALEXA_MCP_DEVICE_NAME = saved;
  }
});

test("an existing token keeps the name it was registered with; a new login uses the setting", () => {
  const cfg = { deviceAppName: "alexa-mcp" };
  assert.equal(registrationName(cfg, undefined), "alexa-mcp");
  assert.equal(registrationName(cfg, { refreshToken: "x" }), "alexa-mcp");
  assert.equal(registrationName(cfg, { deviceAppName: "ioBroker Alexa2" }), "ioBroker Alexa2");
  assert.equal(registrationName(cfg, { deviceAppName: "  " }), "alexa-mcp");
});

test("errors that mean the login is gone are recognized; ordinary failures are not", () => {
  for (const msg of [
    "No Alexa auth found (/data/alexa.json). Run `npm run auth` first to log in once.",
    "Cookie invalid, Renew unsuccessful",
    "401 Unauthorized",
    "Please open http://127.0.0.1:3456/ with your browser and login to Amazon.",
    "No former registration data provided for Cookie Refresh",
  ]) {
    assert.ok(needsRelogin(msg), msg);
  }
  for (const msg of ["no JSON", "socket hang up", "No routine with automationId=x", "Request timed out"]) {
    assert.ok(!needsRelogin(msg), msg);
  }
});

test("an abandoned client gets its refresh timer and its login proxy stopped", () => {
  const calls = [];
  stopClient({ stop: () => calls.push("stop"), stopProxyServer: () => calls.push("proxy") });
  assert.deepEqual(calls, ["stop", "proxy"]);
  // Best effort: a client that throws while stopping does not throw here.
  stopClient({ stop: () => { throw new Error("boom"); } });
});
