import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultConfig, registrationName, needsRelogin, stopClient } from "../dist/alexa.js";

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

test("the login registers as alexa-mcp unless ALEXA_MCP_DEVICE_NAME says otherwise", () => {
  const saved = process.env.ALEXA_MCP_DEVICE_NAME;
  try {
    delete process.env.ALEXA_MCP_DEVICE_NAME;
    assert.equal(defaultConfig().deviceAppName, "alexa-mcp");
    process.env.ALEXA_MCP_DEVICE_NAME = ""; // compose passes an unset variable as ""
    assert.equal(defaultConfig().deviceAppName, "alexa-mcp");
    process.env.ALEXA_MCP_DEVICE_NAME = "NUC Alexa MCP";
    assert.equal(defaultConfig().deviceAppName, "NUC Alexa MCP");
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
