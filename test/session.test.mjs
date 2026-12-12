import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClientCache } from "../dist/session.js";
import { saveAuth, loadAuth } from "../dist/store.js";

// A fake login: each init() returns a promise the test resolves by hand.
function harness() {
  const inits = [];
  const stopped = [];
  let n = 0;
  const cache = createClientCache(
    () =>
      new Promise((resolve, reject) => {
        const client = { id: ++n };
        inits.push({ client, resolve: () => resolve(client), reject });
      }),
    (client) => stopped.push(client.id),
  );
  return { cache, inits, stopped };
}

test("concurrent callers share one login", async () => {
  const { cache, inits } = harness();
  const a = cache.get();
  const b = cache.get();
  assert.equal(inits.length, 1);
  inits[0].resolve();
  assert.equal(await a, await b);
});

test("a reset while a login is loading stops that client and hands its callers a fresh one", async () => {
  const { cache, inits, stopped } = harness();
  const early = cache.get(); // login 1 starts
  cache.reset(); // e.g. another call just saw "Cookie invalid"
  const late = cache.get(); // login 2 starts
  assert.equal(inits.length, 2);
  inits[0].resolve(); // login 1 finishes after the reset
  inits[1].resolve();
  assert.equal((await early).id, 2, "the early caller gets the fresh client");
  assert.equal((await late).id, 2);
  assert.deepEqual(stopped, [1], "the stale client is stopped, not left running");
  // And it stays the one client: a reset now stops exactly it.
  cache.reset();
  assert.deepEqual(stopped, [1, 2]);
});

test("a stale login failing after a reset does not drop the fresh one", async () => {
  const { cache, inits } = harness();
  const early = cache.get();
  cache.reset();
  const late = cache.get();
  inits[0].reject(new Error("Cookie invalid, Renew unsuccessful"));
  await assert.rejects(early, /Cookie invalid/);
  inits[1].resolve();
  const client = await late;
  assert.equal(await cache.get(), client, "no third login was started");
  assert.equal(inits.length, 2);
});

test("a failed login is retried on the next call", async () => {
  const { cache, inits } = harness();
  const first = cache.get();
  inits[0].reject(new Error("No Alexa auth found"));
  await assert.rejects(first);
  const second = cache.get();
  assert.equal(inits.length, 2);
  inits[1].resolve();
  assert.equal((await second).id, 2);
});

test("token writes are atomic, private and skipped when nothing changed", () => {
  const dir = mkdtempSync(join(tmpdir(), "alexa-mcp-store-"));
  const path = join(dir, "sub", "alexa.json");
  saveAuth({ refreshToken: "a" }, path);
  assert.deepEqual(loadAuth(path), { refreshToken: "a" });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(dir, "sub")), ["alexa.json"], "no temp file left behind");

  // Same data: the file is not rewritten (its timestamp stays in the past).
  const past = new Date(Date.now() - 60_000);
  utimesSync(path, past, past);
  const before = statSync(path).mtimeMs;
  saveAuth({ refreshToken: "a" }, path);
  assert.equal(statSync(path).mtimeMs, before);

  saveAuth({ refreshToken: "b" }, path);
  assert.deepEqual(loadAuth(path), { refreshToken: "b" });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.ok(statSync(path).mtimeMs > before, "changed data is written");
});
