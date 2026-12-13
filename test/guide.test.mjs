import { test } from "node:test";
import assert from "node:assert/strict";
import { readGuide, GUIDE_URL, SERVER_INSTRUCTIONS } from "../dist/guide.js";

test("the guide alexa_get_guide serves is docs/home-assistant-routines.md", async () => {
  assert.match(GUIDE_URL.pathname, /\/docs\/home-assistant-routines\.md$/);
  const guide = await readGuide();
  assert.ok(guide.startsWith("# Alexa routines for Home Assistant"), guide.slice(0, 60));
  assert.match(guide, /alexa_last_request:/);
  assert.match(guide, /operations: \[\{type: "sceneActivate"\}\]/);
});

test("a missing guide file throws, so the tool can report it", async () => {
  await assert.rejects(readGuide(new URL("./no-such-guide.md", GUIDE_URL)), { code: "ENOENT" });
});

test("the server instructions stay short and point to alexa_get_guide", () => {
  assert.ok(SERVER_INSTRUCTIONS.length < 1000, `${SERVER_INSTRUCTIONS.length} characters`);
  assert.match(SERVER_INSTRUCTIONS, /alexa_get_guide/);
  assert.match(SERVER_INSTRUCTIONS, /turn on <scene name>/);
  assert.match(SERVER_INSTRUCTIONS, /sceneActivate/);
  assert.match(SERVER_INSTRUCTIONS, /dryRun/);
});
