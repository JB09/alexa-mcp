import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startLoginWatch } from "../dist/watchdog.js";
import { loginCheckMs, alertWebhook } from "../dist/run.js";

const HOOK = "http://ha.local:8123/api/webhook/secret-hook-id-123";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 2000) {
  for (const end = Date.now() + ms; !cond(); ) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await sleep(10);
  }
}

// A watch whose timers never fire on their own unless a test asks (fileCheckMs).
function harness({ webhook = HOOK, fileCheckMs = 60_000, confirmAfterMs = 40, fetchImpl } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "alexa-mcp-watch-"));
  const authPath = join(dir, "alexa.json");
  const posts = [];
  const logs = [];
  let gone = 0;
  let outcome = null; // null = probe passes, otherwise the message it throws
  let probes = 0;
  let amazonUp = true;
  const watch = startLoginWatch({
    probe: async () => {
      probes++;
      if (outcome) throw new Error(outcome);
    },
    onLoginGone: () => gone++,
    reachable: async () => amazonUp,
    confirmAfterMs,
    intervalMs: 3_600_000,
    firstCheckMs: 3_600_000,
    fileCheckMs,
    authPath,
    webhookUrl: webhook,
    reloginHint: "Run the login container.",
    log: (m) => logs.push(m),
    fetchImpl:
      fetchImpl ??
      (async (url, init) => {
        posts.push({ url, body: JSON.parse(init.body) });
        return { status: 200 };
      }),
  });
  return {
    watch,
    authPath,
    posts,
    logs,
    get gone() { return gone; },
    get probes() { return probes; },
    fail: (msg) => (outcome = msg),
    pass: () => (outcome = null),
    amazonDown: () => (amazonUp = false),
    amazonUp: () => (amazonUp = true),
    done: () => { watch.stop(); rmSync(dir, { recursive: true, force: true }); },
  };
}

test("a working login sends nothing", async () => {
  const h = harness();
  try {
    assert.equal(await h.watch.check(), "ok");
    assert.equal(await h.watch.check(), "ok");
    assert.equal(h.posts.length, 0);
  } finally { h.done(); }
});

test("a refused login alerts only after it is still refused on the confirming check", async () => {
  const h = harness();
  try {
    await h.watch.check();
    h.fail("Cookie invalid, Renew unsuccessful");
    assert.equal(await h.watch.check(), "ok", "one refusal is not enough");
    assert.equal(h.posts.length, 0);
    assert.ok(h.logs.some((l) => /refused the login once; checking again/.test(l)));
    await waitFor(() => h.watch.state() === "relogin-needed"); // the confirming check ran on its own
    assert.equal(h.posts.length, 1);
    const [alert] = h.posts;
    assert.equal(alert.url, HOOK);
    assert.equal(alert.body.source, "alexa-mcp");
    assert.equal(alert.body.event, "relogin-needed");
    assert.match(alert.body.message, /no longer accepts the stored login.*Run the login container/);
    assert.ok(h.logs.some((l) => /LOG IN AGAIN/.test(l)));

    assert.equal(await h.watch.check(), "relogin-needed");
    assert.equal(h.posts.length, 1, "one alert, not one per check");
    assert.ok(h.gone >= 3, "the dead client is dropped on every failed check");

    h.pass();
    assert.equal(await h.watch.check(), "ok");
    assert.equal(h.posts.length, 2);
    assert.equal(h.posts[1].body.event, "login-ok");
    assert.equal(await h.watch.check(), "ok");
    assert.equal(h.posts.length, 2, "no repeat once recovered");
  } finally { h.done(); }
});

test("a refusal that clears before the confirming check never alerts", async () => {
  const h = harness({ confirmAfterMs: 60 });
  try {
    h.fail("401 Unauthorized");
    await h.watch.check();
    h.pass();
    await sleep(120);
    assert.equal(h.watch.state(), "ok");
    assert.equal(h.posts.length, 0);
  } finally { h.done(); }
});

test("Amazon unreachable is a network problem, not a logout", async () => {
  // alexa-remote2 reports a failed refresh the same way whatever the cause.
  const h = harness({ confirmAfterMs: 0 });
  try {
    await h.watch.check();
    h.amazonDown();
    h.fail("Alexa token expired/invalid — re-login needed: `npm run auth`.");
    for (let i = 0; i < 3; i++) assert.equal(await h.watch.check(), "ok");
    await sleep(30);
    assert.equal(h.posts.length, 0);
    assert.ok(h.logs.some((l) => /Amazon is unreachable/.test(l)));
  } finally { h.done(); }
});

test("no token at all alerts at once (nothing to confirm)", async () => {
  const h = harness();
  try {
    h.fail("No Alexa auth found (/data/alexa.json). Run `npm run auth` first to log in once.");
    assert.equal(await h.watch.check(), "relogin-needed");
    assert.equal(h.posts.length, 1);
    assert.match(h.posts[0].body.message, /no Amazon login yet/);
  } finally { h.done(); }
});

test("network trouble is not a logout: no state change, no alert", async () => {
  const h = harness();
  try {
    await h.watch.check();
    for (const msg of ["socket hang up", "getaddrinfo ENOTFOUND alexa.amazon.com", "no JSON"]) {
      h.fail(msg);
      assert.equal(await h.watch.check(), "ok", msg);
    }
    assert.equal(h.posts.length, 0);
    assert.equal(h.gone, 0);
  } finally { h.done(); }
});

test("while logged out, a new token file triggers a check without waiting for the interval", async () => {
  const h = harness({ fileCheckMs: 20 });
  try {
    h.fail("No Alexa auth found (/data/alexa.json).");
    await h.watch.check();
    assert.equal(h.watch.state(), "relogin-needed");
    const before = h.probes;
    await sleep(80);
    assert.equal(h.probes, before, "no Amazon traffic while the file is unchanged");

    h.pass();
    writeFileSync(h.authPath, JSON.stringify({ refreshToken: "new" })); // the login container wrote it
    await waitFor(() => h.watch.state() === "ok");
    assert.equal(h.posts.at(-1).body.event, "login-ok");
  } finally { h.done(); }
});

test("the webhook URL never reaches a log, whether the POST works or fails", async () => {
  const ok = harness();
  const bad = harness({
    fetchImpl: async () => {
      throw Object.assign(new Error(`connect ECONNREFUSED for ${HOOK}`), { name: "TypeError" });
    },
  });
  try {
    for (const h of [ok, bad]) {
      h.fail("No Alexa auth found (/data/alexa.json).");
      await h.watch.check();
    }
    assert.ok(ok.logs.some((l) => /webhook answered 200/.test(l)));
    assert.ok(bad.logs.some((l) => /webhook failed .*TypeError/.test(l)));
    for (const line of [...ok.logs, ...bad.logs]) assert.ok(!line.includes("secret-hook-id"), line);
  } finally { ok.done(); bad.done(); }
});

test("without a webhook the alert is log-only", async () => {
  let fetched = 0;
  const h = harness({ webhook: null, fetchImpl: async () => { fetched++; return { status: 200 }; } });
  try {
    h.fail("No Alexa auth found (/data/alexa.json).");
    await h.watch.check();
    assert.equal(fetched, 0);
    assert.ok(h.logs.some((l) => /LOG IN AGAIN/.test(l)));
  } finally { h.done(); }
});

test("check interval and webhook settings are validated", () => {
  assert.equal(loginCheckMs(undefined), 3_600_000);
  assert.equal(loginCheckMs(""), 3_600_000);
  assert.equal(loginCheckMs("0"), 0);
  assert.equal(loginCheckMs("900000"), 900_000);
  for (const bad of ["abc", "1000", "-1", "3000000000"]) assert.throws(() => loginCheckMs(bad), /LOGIN_CHECK_MS/, bad);

  assert.equal(alertWebhook(""), undefined);
  assert.equal(alertWebhook(undefined), undefined);
  assert.equal(alertWebhook(HOOK), HOOK);
  assert.throws(() => alertWebhook("not a url"), /not a valid URL/);
  assert.throws(() => alertWebhook("ftp://x/y"), /http/);
  // The error never echoes the value (it may hold a webhook id).
  try { alertWebhook("ftp://x/secret-hook-id"); } catch (e) { assert.ok(!e.message.includes("secret-hook-id")); }
});
