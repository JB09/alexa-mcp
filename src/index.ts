/**
 * alexa-mcp — MCP server over stateless HTTP (see run.ts), run from the Docker image.
 *
 * Read-only by default. Destructive tools (trigger/delete) are only registered
 * when ALEXA_MCP_ALLOW_WRITE=1. The server NEVER starts a proxy login; if the
 * token is missing, the tools give the one-time login command (LOGIN_COMMAND).
 *
 * `createServer()` returns a fresh McpServer with every tool registered. It is
 * the server factory the MCP SDK (2.x) asks for: the stateless HTTP handler
 * builds one per request. The Alexa
 * client below is a module-level singleton, so every one of those servers
 * shares ONE long-lived alexa-remote2 session and its token refresh timer.
 */
import { McpServer } from "@modelcontextprotocol/server";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type AlexaRemote from "alexa-remote2";
import { LOGIN_COMMAND, needsRelogin } from "./alexa.js";
import { getAlexa, resetAlexa } from "./session.js";
import {
  writeRoutine,
  updateRoutine,
  setRoutineEnabled,
  renameRoutine,
  routinePhrases,
  routineTriggerPersons,
  normalizeUtterances,
  type TriggerSpec,
} from "./routines.js";
import {
  flattenAppliances,
  collectRoutineTargets,
  mapSmarthomeEntities,
  configuredDefaultDevice,
  pickDefaultEcho,
} from "./util.js";
import { run } from "./run.js";
import { readGuide, SERVER_INSTRUCTIONS } from "./guide.js";

const ALLOW_WRITE = process.env.ALEXA_MCP_ALLOW_WRITE === "1";

// -- Shared Alexa client (session.ts): one for every server instance ------

// Callback API -> Promise (the library uses (err, body) callbacks).
function call<T>(fn: (cb: (err: any, body: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) =>
    fn((err, body) => (err ? reject(err) : resolve(body))),
  );
}

// Some read endpoints (lists, notifications) intermittently return an empty
// body -> alexa-remote2 surfaces "no JSON"/"no body". Retry those transients.
async function callRetry<T>(fn: (cb: (err: any, body: T) => void) => void, tries = 4): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await call(fn); }
    catch (e: any) {
      if (i >= tries - 1 || !/no json|no body/i.test(e?.message ?? "")) throw e;
      await new Promise((r) => setTimeout(r, 1200));
    }
  }
}

function ok(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}
function fail(msg: string) {
  return { isError: true, content: [{ type: "text" as const, text: msg }] };
}

export const SERVER_INFO = { name: "alexa-mcp", version: "0.9.0" } as const;

// Tool registrations below run once, at import, against this recorder rather
// than a live McpServer; createServer() replays them onto each new instance.
// This keeps every `server.registerTool(...)` call exactly as upstream writes
// it (so upstream changes still merge cleanly) while letting the HTTP
// transport build a fresh server per request. Typed as McpServer's own
// registerTool so handler arguments are still inferred from each inputSchema.
const registrations: unknown[][] = [];
const server: Pick<McpServer, "registerTool"> = {
  registerTool: ((...args: unknown[]) => {
    registrations.push(args);
  }) as unknown as McpServer["registerTool"],
};

// How long (ms) a 2026-07-28 client may reuse a cached tools/list result. The
// catalog is fixed for the life of the process (ALEXA_MCP_ALLOW_WRITE is read
// once at start), so only a restart changes it. `public` is safe because the
// list is identical for every caller: nothing in it depends on who is asking.
// If a tool is ever registered per identity, this must become "private".
const TOOLS_LIST_TTL_MS = Number(process.env.TOOLS_LIST_TTL_MS || 60 * 60 * 1000);
if (!Number.isSafeInteger(TOOLS_LIST_TTL_MS) || TOOLS_LIST_TTL_MS < 0) {
  throw new Error(`TOOLS_LIST_TTL_MS must be a whole number of milliseconds >= 0, got ${JSON.stringify(process.env.TOOLS_LIST_TTL_MS)}`);
}
const SERVER_OPTIONS = {
  cacheHints: { "tools/list": { ttlMs: TOOLS_LIST_TTL_MS, cacheScope: "public" as const } },
  // The routine pattern in brief, and a pointer to alexa_get_guide (guide.ts).
  instructions: SERVER_INSTRUCTIONS,
};

/** A new McpServer with every tool registered (write tools only if enabled). */
export function createServer(): McpServer {
  const s = new McpServer(SERVER_INFO, SERVER_OPTIONS);
  for (const args of registrations) (s.registerTool as (...a: unknown[]) => unknown)(...args);
  return s;
}

export { ALLOW_WRITE };

// -- Read tools -------------------------------------------------------------
server.registerTool(
  "alexa_get_guide",
  {
    title: "Read the routines guide",
    description:
      "Read-only, no Amazon call. The guide to Alexa routines that run Home Assistant scripts: " +
      "exposing a script as a scene, choosing the text command or a direct scene action, scene " +
      "names Alexa misreads, answering on the Echo that was asked, telling phrases apart, timings " +
      "and testing. Read it before creating or changing such routines.",
    inputSchema: z.object({}),
  },
  async () => {
    try {
      return { content: [{ type: "text" as const, text: await readGuide() }] };
    } catch (e: any) {
      return fail(`The routines guide is not available in this build: ${e?.message ?? e}`);
    }
  },
);

server.registerTool(
  "alexa_list_devices",
  {
    title: "List Alexa devices",
    description: "All registered Echos / apps / Fire TVs (name, type, serial number).",
    inputSchema: z.object({}),
  },
  async () => {
    try {
      const alexa = await getAlexa();
      const res: any = await call((cb) => alexa.getDevices(cb));
      const devices = (res?.devices ?? []).map((d: any) => ({
        name: d.accountName,
        type: d.deviceType,
        serial: d.serialNumber,
        online: d.online,
        family: d.deviceFamily,
      }));
      return ok(devices);
    } catch (e: any) {
      return fail(hint(e));
    }
  },
);

server.registerTool(
  "alexa_list_routines",
  {
    title: "List Alexa routines",
    description:
      "All routines: automationId, name, status, phrases (every voice phrase that triggers it, " +
      "however Amazon stores them), triggerPersons (triggerIndex/personId), and raw triggers. " +
      "Use this to identify a routine (e.g. a " +
      "scheduled one that fires an unexpected scene) or to find which routine owns a phrase.",
    inputSchema: z.object({ limit: z.number().int().positive().max(5000).optional() }),
  },
  async ({ limit }) => {
    try {
      const alexa = await getAlexa();
      const res: any = await call((cb) => alexa.getAutomationRoutines(limit ?? 2000, cb));
      const list = (Array.isArray(res) ? res : []).map((r: any) => ({
        automationId: r.automationId,
        name: r.name,
        status: r.status,
        phrases: routinePhrases(r),
        triggerPersons: routineTriggerPersons(r),
        triggers: (r.triggers ?? []).map((t: any) => ({
          type: t?.type,
          payload: t?.payload,
        })),
      }));
      return ok(list);
    } catch (e: any) {
      return fail(hint(e));
    }
  },
);

/**
 * The household's people as the Alexa app's routine "who" picker lists them,
 * from the profile GraphQL service (query copied from the app). personId is the
 * amzn1.actor.person.did.* form that voice triggers store in payload.person.id.
 */
export const LIST_PROFILES_QUERY =
  "query NodeJSBehaviorsReactNative_listProfiles { account { profiles { personId " +
  "name { firstName lastName } profileType alexaInfo { biometrics { voice { isEnrolled } } } } } }";

export function mapProfiles(res: any): { personId: string; firstName: string | null; lastName: string | null; profileType: string | null; voiceEnrolled: boolean | null }[] {
  const profiles = res?.data?.account?.profiles;
  if (!Array.isArray(profiles)) {
    const why = Array.isArray(res?.errors) ? res.errors.map((e: any) => e?.message).join("; ") : "no profiles in the response";
    throw new Error(`Could not read the household's people: ${why}`);
  }
  return profiles
    .filter((p: any) => typeof p?.personId === "string" && p.personId)
    .map((p: any) => ({
      personId: p.personId,
      firstName: p.name?.firstName ?? null,
      lastName: p.name?.lastName ?? null,
      profileType: p.profileType ?? null,
      voiceEnrolled: typeof p.alexaInfo?.biometrics?.voice?.isEnrolled === "boolean" ? p.alexaInfo.biometrics.voice.isEnrolled : null,
    }));
}

server.registerTool(
  "alexa_list_persons",
  {
    title: "List household people",
    description:
      "The people in the Alexa household (adults and children) with personId, name, profileType " +
      "and whether a voice profile is enrolled. personId is what triggerPersonId takes on " +
      "alexa_create_routine / alexa_update_routine to make a voice routine respond only to that " +
      "person; Alexa can only recognize people with voiceEnrolled: true. Read-only.",
    inputSchema: z.object({}),
  },
  async () => {
    try {
      const alexa = await getAlexa();
      const res: any = await new Promise((resolve, reject) =>
        (alexa as any).httpsGet(true, "/api/profile/graphql", (err: any, body: any) => (err ? reject(err) : resolve(body)), {
          method: "POST",
          data: JSON.stringify({ query: LIST_PROFILES_QUERY }),
          headers: { "Content-Type": "application/json; charset=utf-8" },
        }),
      );
      return ok(mapProfiles(res));
    } catch (e: any) {
      return fail(hint(e));
    }
  },
);

server.registerTool(
  "alexa_get_routine",
  {
    title: "Inspect an Alexa routine",
    description: "Raw JSON of one routine (incl. action sequence) by automationId.",
    inputSchema: z.object({ automationId: z.string() }),
  },
  async ({ automationId }) => {
    try {
      const alexa = await getAlexa();
      const res: any = await call((cb) => alexa.getAutomationRoutines(2000, cb));
      const found = (Array.isArray(res) ? res : []).find((r: any) => r.automationId === automationId);
      return found ? ok(found) : fail(`No routine with automationId=${automationId}`);
    } catch (e: any) {
      return fail(hint(e));
    }
  },
);

server.registerTool(
  "alexa_list_scenes",
  {
    title: "List scenes / smart-home entities",
    description:
      "Smart-home entities usable as routine actions, each with name, type and id. type is " +
      "Amazon's category: SCENE, GROUP (a room or group), APPLIANCE (one device), or " +
      "VIRTUALGROUP for Amazon's automatic groups such as \"Lights\". One name can belong " +
      "to several entities (a group and a device both called \"Kitchen\"), so check type " +
      "before using a name. Pass type: \"SCENE\" to list only scenes. filter matches " +
      "anywhere in the raw record.",
    inputSchema: z.object({ filter: z.string().optional(), type: z.string().optional() }),
  },
  async ({ filter, type }) => {
    try {
      const alexa = await getAlexa();
      const res: any = await call((cb) => alexa.getSmarthomeEntities(cb));
      return ok(mapSmarthomeEntities(res, { filter, type }));
    } catch (e: any) {
      return fail(hint(e));
    }
  },
);

server.registerTool(
  "alexa_get_activity",
  {
    title: "Activity history",
    description:
      "Activity history (customer-history-records-v2). Shows what fired when — useful to " +
      "confirm when a routine or command was triggered.",
    inputSchema: z.object({
      startTimeMs: z.number().int().optional(),
      endTimeMs: z.number().int().optional(),
      recordType: z.string().optional(),
    }),
  },
  async ({ startTimeMs, endTimeMs, recordType }) => {
    try {
      const alexa = await getAlexa();
      const res: any = await call((cb) =>
        alexa.getCustomerHistoryRecords(
          {
            startTime: startTimeMs ?? Date.now() - 24 * 60 * 60 * 1000,
            endTime: endTimeMs ?? Date.now(),
            recordType: recordType ?? "VOICE_HISTORY",
            maxRecordSize: 50,
          },
          cb,
        ),
      );
      return ok(res);
    } catch (e: any) {
      return fail(hint(e));
    }
  },
);

server.registerTool(
  "alexa_list_smarthome_devices",
  {
    title: "List smart-home devices (with source)",
    description:
      "All smart-home devices with applianceId, source (manufacturerName + applianceId prefix: " +
      "SKILL = a smart-home skill, AAA = Matter/Matter bridge) and — for skill devices — the " +
      "backing entity id. Use this to find orphaned devices (still in Alexa but no longer " +
      "exposed by their source).",
    inputSchema: z.object({
      manufacturer: z.string().optional(),
      onlyManufacturer: z.string().optional(),
    }),
  },
  async ({ manufacturer, onlyManufacturer }) => {
    try {
      const alexa = await getAlexa();
      const raw = await call((cb) => alexa.getSmarthomeDevices(cb));
      let list = flattenAppliances(raw).map((a: any) => ({
        applianceId: a.applianceId,
        friendlyName: a.friendlyName,
        manufacturerName: a.manufacturerName,
        source: String(a.applianceId).split("_")[0],
        entityId: a.entityId,
        haEntityId: /^SKILL/.test(a.applianceId)
          ? (a.friendlyDescription || "").replace(/ via .*$/, "").trim()
          : undefined,
        reachability: a.applianceNetworkState?.reachability,
      }));
      const mfr = onlyManufacturer ?? manufacturer;
      if (mfr) list = list.filter((d) => d.manufacturerName === mfr);
      return ok({ count: list.length, devices: list });
    } catch (e: any) {
      return fail(hint(e));
    }
  },
);

server.registerTool(
  "alexa_audit_broken_references",
  {
    title: "Audit routines for broken references",
    description:
      "Read-only. Scans every routine's action targets and reports any that point to a device, " +
      "scene or group that no longer exists (dangling references — e.g. after a device was " +
      "deleted). Catches routines silently broken by cleanup.",
    inputSchema: z.object({}),
  },
  async () => {
    try {
      const alexa = await getAlexa();
      const [devRaw, ents, groups, routines] = await Promise.all([
        call<any>((cb) => alexa.getSmarthomeDevices(cb)),
        call<any>((cb) => alexa.getSmarthomeEntities(cb)),
        call<any>((cb) => alexa.getSmarthomeGroups(cb)),
        call<any>((cb) => alexa.getAutomationRoutines(2000, cb)),
      ]);

      // Build the universe of valid target ids: appliances (applianceId +
      // entityId), smart-home entities, and groups.
      const valid = new Set<string>();
      for (const a of flattenAppliances(devRaw)) {
        if (a.applianceId) valid.add(a.applianceId);
        if (a.entityId) valid.add(a.entityId);
      }
      for (const e of Array.isArray(ents) ? ents : []) {
        for (const k of ["id", "entityId", "applianceId"]) if (e?.[k]) valid.add(e[k]);
      }
      for (const g of groups?.applianceGroups ?? []) {
        for (const k of ["groupId", "entityId", "applianceId", "id"]) if (g?.[k]) valid.add(g[k]);
      }

      // Targets that are placeholders / skill ids are not device references.
      const isSpecial = (t?: string) => !t || /^ALEXA_|CURRENT|^amzn1\./i.test(t);
      const collectTargets = (r: any) => {
        const out: { target: string; op: string }[] = [];
        const walk = (n: any) => {
          if (!n || typeof n !== "object") return;
          if (String(n["@type"] || "").endsWith("OpaquePayloadOperationNode")) {
            const p = n.operationPayload || {};
            if (p.target) {
              out.push({ target: p.target, op: (p.operations || []).map((o: any) => o.type).join(",") || n.type });
            }
          }
          for (const k of ["startNode", "nodesToExecute", "nodes"]) {
            const v = n[k];
            if (Array.isArray(v)) v.forEach(walk);
            else if (v) walk(v);
          }
        };
        walk(r.sequence?.startNode);
        return out;
      };

      const rList = Array.isArray(routines) ? routines : [];
      const broken = [];
      for (const r of rList) {
        const dangling = collectTargets(r).filter((t) => !isSpecial(t.target) && !valid.has(t.target));
        if (dangling.length) {
          broken.push({ name: r.name, automationId: r.automationId, status: r.status, dangling });
        }
      }
      return ok({
        routinesTotal: rList.length,
        healthy: rList.length - broken.length,
        brokenCount: broken.length,
        broken,
      });
    } catch (e: any) {
      return fail(hint(e));
    }
  },
);

// -- Control read tools (parity with control-focused servers) ---------------
server.registerTool(
  "alexa_get_volumes",
  { title: "Get device volumes", description: "Current speaker volume of every device.", inputSchema: z.object({}) },
  async () => {
    try { const alexa = await getAlexa(); return ok(await call((cb) => (alexa as any).getAllDeviceVolumes(cb))); }
    catch (e: any) { return fail(hint(e)); }
  },
);

server.registerTool(
  "alexa_get_do_not_disturb",
  { title: "Get Do-Not-Disturb status", description: "Do-Not-Disturb state per device.", inputSchema: z.object({}) },
  async () => {
    try { const alexa = await getAlexa(); return ok(await call((cb) => (alexa as any).getDoNotDisturb(cb))); }
    catch (e: any) { return fail(hint(e)); }
  },
);

server.registerTool(
  "alexa_query_device",
  {
    title: "Query smart-home device state",
    description: "Live state of smart-home devices/groups by applianceId (or entityId).",
    inputSchema: z.object({ applianceIds: z.array(z.string()).min(1), entityType: z.enum(["APPLIANCE", "GROUP"]).optional() }),
  },
  async ({ applianceIds, entityType }) => {
    try {
      const alexa = await getAlexa();
      const res = entityType
        ? await call((cb) => (alexa as any).querySmarthomeDevices(applianceIds, entityType, cb))
        : await call((cb) => (alexa as any).querySmarthomeDevices(applianceIds, cb));
      return ok(res);
    } catch (e: any) { return fail(hint(e)); }
  },
);

server.registerTool(
  "alexa_list_groups",
  { title: "List smart-home groups", description: "Smart-home groups (rooms/spaces) with members.", inputSchema: z.object({}) },
  async () => {
    try {
      const alexa = await getAlexa();
      const res: any = await call((cb) => alexa.getSmarthomeGroups(cb));
      const groups = (res?.applianceGroups ?? []).map((g: any) => ({
        name: g.name, groupId: g.groupId ?? g.entityId, applianceIds: g.applianceIds, type: g.type,
      }));
      return ok(groups);
    } catch (e: any) { return fail(hint(e)); }
  },
);

server.registerTool(
  "alexa_list_lists",
  { title: "List shopping/to-do lists", description: "Alexa lists (shopping list, to-do, custom).", inputSchema: z.object({}) },
  async () => {
    try {
      const alexa = await getAlexa();
      const res: any = await callRetry((cb) => (alexa as any).getListsV2(cb));
      const arr = res?.lists ?? (Array.isArray(res) ? res : Object.values(res ?? {}));
      // getListsV2 returns `id` as a single-element array — normalize to a string listId.
      const lists = (arr as any[]).filter((l) => l && typeof l === "object").map((l: any) => ({
        listId: Array.isArray(l.id) ? l.id[0] : (l.id ?? l.listId),
        name: l.name,
        type: l.type,
      }));
      return ok(lists);
    } catch (e: any) { return fail(hint(e)); }
  },
);

server.registerTool(
  "alexa_get_list_items",
  {
    title: "Get items of a list",
    description: "Items of a list by listId (from alexa_list_lists).",
    inputSchema: z.object({ listId: z.string() }),
  },
  async ({ listId }) => {
    try {
      const alexa = await getAlexa();
      // v1 returns PLAINTEXT item names (`value`); v2's `encryptedItemName` is ciphertext.
      const res: any = await callRetry((cb) => (alexa as any).getListItems(listId, {}, cb));
      const items = (Array.isArray(res) ? res : Object.values(res ?? {})).filter(
        (v: any) => v && typeof v === "object" && v.id,
      );
      return ok(items.map((i: any) => ({ itemId: i.id, value: i.value, completed: i.completed, version: i.version })));
    } catch (e: any) { return fail(hint(e)); }
  },
);

server.registerTool(
  "alexa_get_player_info",
  {
    title: "Now playing / player state",
    description: "Current media player state (now playing, progress, provider) for a device.",
    inputSchema: z.object({ device: z.string() }),
  },
  async ({ device }) => {
    try {
      const alexa = await getAlexa();
      const res: any = await call((cb) => (alexa as any).getPlayerInfo(device, cb));
      return ok(res?.playerInfo ?? res);
    } catch (e: any) { return fail(hint(e)); }
  },
);

server.registerTool(
  "alexa_list_notifications",
  {
    title: "List reminders / alarms / timers",
    description: "All notifications (reminders, alarms, timers) with id, type, time, label, status.",
    inputSchema: z.object({ type: z.enum(["Reminder", "Alarm", "Timer"]).optional() }),
  },
  async ({ type }) => {
    try {
      const alexa = await getAlexa();
      // uncached read; retry the transient empty-body ("no JSON") error.
      const res: any = await callRetry((cb) => (alexa as any).getNotifications(false, cb));
      let list = res?.notifications ?? [];
      if (type) list = list.filter((n: any) => n.type === type);
      const mapped = list.map((n: any) => ({
        id: n.id, type: n.type, status: n.status,
        label: n.reminderLabel ?? n.timerLabel ?? n.alarmLabel,
        date: n.originalDate, time: n.originalTime,
        device: n.deviceSerialNumber, recurrence: n.recurringPattern,
      }));
      return ok({ count: mapped.length, notifications: mapped });
    } catch (e: any) { return fail(hint(e)); }
  },
);

// -- Write tools (gated) ----------------------------------------------------
if (ALLOW_WRITE) {
  server.registerTool(
    "alexa_delete_smarthome_device",
    {
      title: "Delete a smart-home device (reference-safe)",
      description:
        "Deletes a smart-home device (DELETE /api/phoenix/appliance/{id}) to clean up orphans. " +
        "SAFETY: refuses if the device is referenced by a routine or group (pass force:true to " +
        "override) and verifies afterwards that it is actually gone. The applianceId is " +
        "URL-encoded automatically (it contains #/=), otherwise the DELETE is a silent no-op. " +
        "Requires confirm:true.",
      inputSchema: z.object({
        applianceId: z.string(),
        confirm: z.literal(true),
        force: z.boolean().optional(),
      }),
    },
    async ({ applianceId, force }) => {
      try {
        const alexa = await getAlexa();

        // Resolve the device (to also match by its entityId, which is what
        // routines reference) and run the reference check.
        const before = flattenAppliances(await call((cb) => alexa.getSmarthomeDevices(cb)));
        const dev = before.find((a) => a.applianceId === applianceId);
        const entityId: string | undefined = dev?.entityId;
        const ids = new Set([applianceId, entityId].filter(Boolean) as string[]);

        const [routines, groups] = await Promise.all([
          call<any>((cb) => alexa.getAutomationRoutines(2000, cb)),
          call<any>((cb) => alexa.getSmarthomeGroups(cb)),
        ]);
        const refRoutines = (Array.isArray(routines) ? routines : [])
          .filter((r) => collectRoutineTargets(r).some((t) => ids.has(t.target)))
          .map((r) => ({ name: r.name, automationId: r.automationId }));
        const refGroups = (groups?.applianceGroups ?? [])
          .filter((g: any) => [...ids].some((id) => JSON.stringify(g).includes(id)))
          .map((g: any) => ({ name: g.name, id: g.groupId ?? g.entityId ?? g.applianceId }));

        if ((refRoutines.length || refGroups.length) && !force) {
          return fail(
            `Refusing to delete "${dev?.friendlyName ?? applianceId}": still referenced by ` +
              `${refRoutines.length} routine(s) and ${refGroups.length} group(s). Deleting would ` +
              `break them. Pass force:true to override.\n` +
              `routines: ${JSON.stringify(refRoutines)}\ngroups: ${JSON.stringify(refGroups)}`,
          );
        }

        const path = `/api/phoenix/appliance/${encodeURIComponent(applianceId)}`;
        const result = await new Promise<any>((resolve, reject) => {
          (alexa as any).httpsGet(
            true,
            path,
            (err: any, body: any) => (err ? reject(err) : resolve(body ?? { success: true })),
            { method: "DELETE" },
          );
        });

        // Verify: re-query and confirm the device is actually gone.
        const after = flattenAppliances(await call((cb) => alexa.getSmarthomeDevices(cb)));
        const stillThere = after.some((a) => a.applianceId === applianceId);

        return ok({
          deleted: applianceId,
          friendlyName: dev?.friendlyName,
          apiSuccess: result?.success === true,
          verifiedGone: !stillThere,
          note: stillThere ? "device still present after delete (may have respawned / no-op)" : undefined,
          wasReferenced: { routines: refRoutines, groups: refGroups },
          forced: !!force,
        });
      } catch (e: any) {
        return fail(hint(e));
      }
    },
  );

  server.registerTool(
    "alexa_trigger_routine",
    {
      title: "Execute a routine",
      description:
        "Executes a routine (replays its sequence as a PREVIEW behavior) on one Echo, given by " +
        "serial. Without deviceSerial it uses ALEXA_MCP_DEFAULT_DEVICE if set, else the first " +
        "online Echo.",
      inputSchema: z.object({
        automationId: z.string(),
        deviceSerial: z.string().optional(),
      }),
    },
    async ({ automationId, deviceSerial }) => {
      try {
        const alexa = await getAlexa();
        const routines: any = await call((cb) => alexa.getAutomationRoutines(2000, cb));
        const routine = (Array.isArray(routines) ? routines : []).find(
          (r: any) => r.automationId === automationId,
        );
        if (!routine) return fail(`No routine with automationId=${automationId}`);

        let serial = deviceSerial;
        if (!serial) {
          const dev: any = await call((cb) => alexa.getDevices(cb));
          serial = pickDefaultEcho(dev?.devices ?? [], configuredDefaultDevice())?.serialNumber;
        }
        if (!serial) return fail("No target device found.");

        const result: any = await call((cb) => alexa.executeAutomationRoutine(serial!, routine, cb));
        return ok({ triggered: automationId, on: serial, result });
      } catch (e: any) {
        return fail(hint(e));
      }
    },
  );

  server.registerTool(
    "alexa_delete_routine",
    {
      title: "Delete a routine",
      description:
        "Deletes a routine via DELETE /api/behaviors/automations/{id} (the non-v2 path; verified " +
        "end-to-end). Requires confirm:true.",
      inputSchema: z.object({
        automationId: z.string(),
        confirm: z.literal(true),
      }),
    },
    async ({ automationId }) => {
      try {
        const alexa = await getAlexa();
        // NOTE: the non-v2 path. `/api/behaviors/v2/automations/{id}` is GET-only (404 on DELETE).
        const path = `/api/behaviors/automations/${encodeURIComponent(automationId)}`;
        await new Promise<any>((resolve, reject) => {
          (alexa as any).httpsGet(
            true,
            path,
            (err: any, body: any) => (err ? reject(err) : resolve(body ?? { ok: true })),
            { method: "DELETE" },
          );
        });
        // Verify it's gone.
        const routines: any = await call((cb) => alexa.getAutomationRoutines(2000, cb));
        const stillThere = (Array.isArray(routines) ? routines : []).some(
          (r: any) => r.automationId === automationId,
        );
        return ok({ deleted: automationId, verifiedGone: !stillThere });
      } catch (e: any) {
        return fail(hint(e));
      }
    },
  );

  const triggerShape = {
    triggerUtterance: z.string().optional(),
    triggerUtterances: z.array(z.string().min(1)).min(1).optional(),
    triggerPersonId: z.string().trim().min(1).nullable().optional(),
    triggerTime: z.string().optional(),
    triggerDays: z.array(z.string()).optional(),
    triggerTimeZone: z.string().optional(),
  } as const;
  const actionsShape = z
    .array(z.object({
      type: z.string(),
      operationPayload: z.record(z.string(), z.any()),
      device: z.string().min(1).optional(),
    }))
    .min(1);
  const routineWriteShape = z.object({
    name: z.string(),
    ...triggerShape,
    actions: actionsShape,
    status: z.enum(["ENABLED", "DISABLED"]).optional(),
    dryRun: z.boolean().optional(),
    confirm: z.literal(true),
  });

  // triggerUtterance (back-compat) and triggerUtterances are merged into one
  // voice trigger: triggerUtterance first, duplicates dropped.
  const buildTriggerSpec = (a: any): TriggerSpec | null => {
    const phrases = normalizeUtterances(a.triggerUtterance, a.triggerUtterances);
    if (phrases.length) return { kind: "utterance", utterance: phrases[0], utterances: phrases };
    if (a.triggerTime)
      return { kind: "schedule", time: a.triggerTime, days: a.triggerDays, timeZoneId: a.triggerTimeZone };
    return null;
  };

  // Inputs buildTriggerSpec would otherwise drop without a word (and update
  // would then keep the old trigger while reporting success).
  const triggerProblem = (a: any): string | null => {
    const phrasesGiven = a.triggerUtterance !== undefined || a.triggerUtterances !== undefined;
    const phrases = normalizeUtterances(a.triggerUtterance, a.triggerUtterances);
    if (a.triggerPersonId !== undefined && a.triggerTime !== undefined)
      return "triggerPersonId requires a voice trigger, not triggerTime (even when null).";
    if (phrasesGiven && !phrases.length) return "triggerUtterance(s) contain no words.";
    if (phrases.length && a.triggerTime) return "Give voice phrases or triggerTime, not both.";
    if ((a.triggerDays !== undefined || a.triggerTimeZone !== undefined) && !a.triggerTime)
      return "triggerDays and triggerTimeZone need triggerTime too: a schedule is replaced as a whole.";
    return null;
  };

  server.registerTool(
    "alexa_create_routine",
    {
      title: "Create a routine",
      description:
        "Creates a routine (POST /api/behaviors/automations, verified). Give a trigger — either " +
        "voice phrases (triggerUtterances: ['movie time', 'start movie night'], all firing the " +
        "same routine; triggerUtterance still works for a single phrase) or triggerTime 'HH:MM' " +
        "(+ optional triggerDays like ['MO','TU'] and triggerTimeZone) — and one or more actions " +
        "{type, operationPayload}. Each action's operationPayload is server-normalized via " +
        "/operation/validate. For Alexa.TextCommand pass operationPayload {text}, e.g. " +
        "{text: 'turn on Movie Time'} to run a Home Assistant script exposed as a scene. A text " +
        "command runs on one Echo: name it with the action's device (a name or serial from " +
        "alexa_list_devices, e.g. device: 'Family Room'). Without one, a voice routine's text " +
        "command runs on the Echo you spoke to and a scheduled routine's on the first online " +
        "Echo; ALEXA_MCP_DEFAULT_DEVICE, if set, replaces both. deviceType/deviceSerialNumber/" +
        "locale/customerId are filled in. Check " +
        "alexa_list_routines first: a phrase already used by another routine conflicts. " +
        "triggerPersonId optionally binds a voice trigger to a personId from alexa_list_persons; " +
        "omitted or null means unbound on create. Not supported with a time trigger. " +
        "dryRun returns the body without sending it. Requires confirm:true.",
      inputSchema: routineWriteShape,
    },
    async (a) => {
      const problem = triggerProblem(a);
      if (problem) return fail(problem);
      const trigger = buildTriggerSpec(a);
      if (!trigger) return fail("Provide triggerUtterances (or triggerUtterance) or triggerTime.");
      try {
        const alexa = await getAlexa();
        const res: any = await writeRoutine(alexa, {
          name: a.name,
          trigger,
          triggerPersonId: a.triggerPersonId,
          actions: a.actions as any,
          status: a.status,
          dryRun: a.dryRun,
        });
        return ok(a.dryRun ? res : { created: res?.automationId, name: a.name, response: res });
      } catch (e: any) {
        return fail(hint(e));
      }
    },
  );

  server.registerTool(
    "alexa_update_routine",
    {
      title: "Update a routine",
      description:
        "Updates a routine (PUT /api/behaviors/automations/{id}). Pass automationId plus only what " +
        "should change; everything omitted is kept from the routine's current state. Omit the " +
        "trigger to keep ALL existing phrases exactly as stored; a trigger you pass " +
        "(triggerUtterances, triggerUtterance or triggerTime) REPLACES every existing trigger, so " +
        "to add a phrase send the full list (read it from alexa_list_routines). Omitted actions, " +
        "name and status are kept too. Omit triggerPersonId to preserve the person even with new " +
        "phrases; null clears it, a string replaces it (also without new phrases). Different " +
        "existing person bindings are ambiguous and cannot be replaced. No person with schedules. " +
        "Same action shape as alexa_create_routine. dryRun returns " +
        "the body without sending it. Requires confirm:true.",
      inputSchema: z.object({
        automationId: z.string(),
        name: z.string().optional(),
        ...triggerShape,
        actions: actionsShape.optional(),
        status: z.enum(["ENABLED", "DISABLED"]).optional(),
        dryRun: z.boolean().optional(),
        confirm: z.literal(true),
      }),
    },
    async (a) => {
      const problem = triggerProblem(a);
      if (problem) return fail(problem);
      try {
        const alexa = await getAlexa();
        const res: any = await updateRoutine(alexa, a.automationId, {
          name: a.name,
          trigger: buildTriggerSpec(a) ?? undefined,
          triggerPersonId: a.triggerPersonId,
          actions: a.actions as any,
          status: a.status,
          dryRun: a.dryRun,
        });
        return ok(a.dryRun ? res : { updated: a.automationId, response: res });
      } catch (e: any) {
        return fail(hint(e));
      }
    },
  );

  server.registerTool(
    "alexa_set_routine_enabled",
    {
      title: "Enable or disable a routine",
      description:
        "Enables or disables an existing routine (by automationId). Alexa has no status-only " +
        "endpoint, so this rebuilds the routine's write body from its current state and PUTs it " +
        "with the status flipped; verifies the new status. Works for voice/time-triggered " +
        "routines; exotic trigger/action types may not round-trip. Requires confirm:true.",
      inputSchema: z.object({
        automationId: z.string(),
        enabled: z.boolean(),
        dryRun: z.boolean().optional(),
        confirm: z.literal(true),
      }),
    },
    async ({ automationId, enabled, dryRun }) => {
      try {
        const alexa = await getAlexa();
        const res = await setRoutineEnabled(alexa, automationId, enabled, dryRun);
        return ok(dryRun ? res : { automationId, requested: enabled ? "ENABLED" : "DISABLED", status: (res as any).status });
      } catch (e: any) {
        return fail(hint(e));
      }
    },
  );

  server.registerTool(
    "alexa_rename_routine",
    {
      title: "Rename a routine",
      description:
        "Renames an existing routine (by automationId) and keeps everything else: every trigger, " +
        "every utterance variant, all actions and the status. Rebuilds the write body from the " +
        "routine's current state (like alexa_set_routine_enabled), so it also works for routines " +
        "alexa_update_routine cannot express. Verifies the new name. dryRun returns the body " +
        "without sending it. Requires confirm:true.",
      inputSchema: z.object({
        automationId: z.string(),
        name: z.string().min(1),
        dryRun: z.boolean().optional(),
        confirm: z.literal(true),
      }),
    },
    async ({ automationId, name, dryRun }) => {
      try {
        const alexa = await getAlexa();
        const res = await renameRoutine(alexa, automationId, name, dryRun);
        return ok(dryRun ? res : { automationId, renamed: res.name });
      } catch (e: any) {
        return fail(hint(e));
      }
    },
  );

  // -- Control write tools (parity) ----------------------------------------
  server.registerTool(
    "alexa_speak",
    {
      title: "Make a device speak / announce",
      description:
        "Makes an Echo say something. mode 'speak' = plain TTS, 'announcement' = the chime + " +
        "'announcement on all/one device', 'ssml' = SSML markup in text. device = Echo name or serial.",
      inputSchema: z.object({
        device: z.string(),
        text: z.string(),
        mode: z.enum(["speak", "announcement", "ssml"]).optional(),
        confirm: z.literal(true),
      }),
    },
    async ({ device, text, mode }) => {
      try {
        const alexa = await getAlexa();
        await call((cb) => alexa.sendSequenceCommand(device, mode ?? "speak", text, cb));
        return ok({ device, mode: mode ?? "speak", said: text });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  server.registerTool(
    "alexa_text_command",
    {
      title: "Send a text command to Alexa",
      description: "Runs a typed command as if spoken to the device (e.g. 'what time is it').",
      inputSchema: z.object({ device: z.string(), text: z.string(), confirm: z.literal(true) }),
    },
    async ({ device, text }) => {
      try {
        const alexa = await getAlexa();
        await call((cb) => alexa.sendSequenceCommand(device, "textCommand", text, cb));
        return ok({ device, command: text });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  server.registerTool(
    "alexa_set_volume",
    {
      title: "Set device volume",
      description: "Sets an Echo's speaker volume (0–100). device = name or serial.",
      inputSchema: z.object({ device: z.string(), volume: z.number().int().min(0).max(100), confirm: z.literal(true) }),
    },
    async ({ device, volume }) => {
      try {
        const alexa = await getAlexa();
        await call((cb) => alexa.sendSequenceCommand(device, "volume", volume, cb));
        return ok({ device, volume });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  server.registerTool(
    "alexa_set_do_not_disturb",
    {
      title: "Set Do-Not-Disturb",
      description: "Enables/disables Do-Not-Disturb on a device. device = name or serial.",
      inputSchema: z.object({ device: z.string(), enabled: z.boolean(), confirm: z.literal(true) }),
    },
    async ({ device, enabled }) => {
      try {
        const alexa = await getAlexa();
        await call((cb) => (alexa as any).setDoNotDisturb(device, enabled, cb));
        return ok({ device, doNotDisturb: enabled });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  server.registerTool(
    "alexa_add_list_item",
    {
      title: "Add an item to a list",
      description: "Adds an item (text) to a list by listId (from alexa_list_lists).",
      inputSchema: z.object({ listId: z.string(), value: z.string(), confirm: z.literal(true) }),
    },
    async ({ listId, value }) => {
      try {
        const alexa = await getAlexa();
        const res = await call((cb) => (alexa as any).addListItem(listId, value, cb));
        return ok({ listId, added: value, result: res });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  server.registerTool(
    "alexa_media_control",
    {
      title: "Media transport control",
      description:
        "Controls media playback on a device: play, pause, next, previous, forward, rewind, " +
        "shuffle, repeat. For shuffle/repeat pass value:true/false. device = name or serial. " +
        "Verified on Echo Show.",
      inputSchema: z.object({
        device: z.string(),
        command: z.enum(["play", "pause", "next", "previous", "forward", "rewind", "shuffle", "repeat"]),
        value: z.boolean().optional(),
        confirm: z.literal(true),
      }),
    },
    async ({ device, command, value }) => {
      try {
        const alexa = await getAlexa();
        await call((cb) => alexa.sendCommand(device, command as any, (value ?? null) as any, cb));
        return ok({ device, command, value: value ?? null });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  server.registerTool(
    "alexa_create_group",
    {
      title: "Create a smart-home group",
      description:
        "Creates a smart-home group (room/space) via POST /api/phoenix/group and returns its " +
        "groupId. Pass applianceIds (from alexa_list_smarthome_devices) to add members, or none " +
        "for an empty group. Requires confirm:true.",
      inputSchema: z.object({
        name: z.string(),
        applianceIds: z.array(z.string()).optional(),
        confirm: z.literal(true),
      }),
    },
    async ({ name, applianceIds }) => {
      try {
        const alexa = await getAlexa();
        const body = { name, applianceIds: applianceIds ?? [], type: "SPACE", defaults: [], childIds: [] };
        const result = await new Promise<any>((resolve, reject) => {
          (alexa as any).httpsGet(
            true,
            "/api/phoenix/group",
            (err: any, b: any) => (err ? reject(err) : resolve(b ?? { success: true })),
            { method: "POST", data: JSON.stringify(body), headers: { "Content-Type": "application/json" } },
          );
        });
        if (result?.success !== true) return fail(`Create returned: ${JSON.stringify(result)}`);
        // Re-query to return the assigned groupId.
        const g: any = await call((cb) => alexa.getSmarthomeGroups(cb));
        const created = (g?.applianceGroups ?? []).find((x: any) => x.name === name);
        return ok({ created: name, groupId: created?.groupId, members: applianceIds ?? [] });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  server.registerTool(
    "alexa_delete_group",
    {
      title: "Delete a smart-home group",
      description: "Deletes a smart-home group by groupId (from alexa_list_groups). The member " +
        "devices are NOT deleted — only the group. Requires confirm:true.",
      inputSchema: z.object({ groupId: z.string(), confirm: z.literal(true) }),
    },
    async ({ groupId }) => {
      try {
        const alexa = await getAlexa();
        await call((cb) => (alexa as any).deleteSmarthomeGroup(groupId, cb));
        return ok({ deletedGroup: groupId });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  // -- List item update/delete (read-before-write for version + text) -------
  // v1 getListItems returns plaintext {id, value, completed, version}; match by id.
  const findListItem = async (alexa: AlexaRemote, listId: string, itemId: string) => {
    const res: any = await callRetry((cb) => (alexa as any).getListItems(listId, {}, cb));
    const arr = (Array.isArray(res) ? res : Object.values(res ?? {})).filter((v: any) => v && typeof v === "object" && v.id);
    return arr.find((x: any) => x.id === itemId);
  };

  server.registerTool(
    "alexa_update_list_item",
    {
      title: "Update a list item",
      description:
        "Edits a list item's text and/or marks it complete. Reads the item first for its required " +
        "version (optimistic concurrency). Pass value (new text) and/or completed (true/false).",
      inputSchema: z.object({
        listId: z.string(), itemId: z.string(),
        value: z.string().optional(), completed: z.boolean().optional(),
        confirm: z.literal(true),
      }),
    },
    async ({ listId, itemId, value, completed }) => {
      try {
        const alexa = await getAlexa();
        const item = await findListItem(alexa, listId, itemId);
        if (!item) return fail(`No item ${itemId} in list ${listId}`);
        const opts: any = { version: item.version, value: value ?? item.value };
        if (completed !== undefined) opts.completed = completed;
        await call((cb) => (alexa as any).updateListItem(listId, itemId, opts, cb));
        return ok({ updated: itemId, value: opts.value, completed });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  server.registerTool(
    "alexa_delete_list_item",
    {
      title: "Delete a list item",
      description: "Removes an item from a list (reads its version first). Requires confirm:true.",
      inputSchema: z.object({ listId: z.string(), itemId: z.string(), confirm: z.literal(true) }),
    },
    async ({ listId, itemId }) => {
      try {
        const alexa = await getAlexa();
        const item = await findListItem(alexa, listId, itemId);
        if (!item) return fail(`No item ${itemId} in list ${listId}`);
        await call((cb) => (alexa as any).deleteListItem(listId, itemId, { version: item.version }, cb));
        return ok({ deleted: itemId });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  // -- Smart-home device enable/disable ------------------------------------
  server.registerTool(
    "alexa_set_smarthome_enablement",
    {
      title: "Enable/disable a smart-home device",
      description:
        "Enables or disables a smart-home device by applianceId (from alexa_list_smarthome_devices). " +
        "Disabled devices stay in Alexa but are inactive. Requires confirm:true.",
      inputSchema: z.object({ applianceId: z.string(), enabled: z.boolean(), confirm: z.literal(true) }),
    },
    async ({ applianceId, enabled }) => {
      try {
        const alexa = await getAlexa();
        // The lib interpolates the applianceId raw; SKILL ids contain #/= and
        // break the URL (empty non-2xx -> "no body"). Encode it (like delete).
        const path = `/api/phoenix/v2/appliance/${encodeURIComponent(applianceId)}/enablement`;
        const res: any = await new Promise((resolve, reject) => {
          (alexa as any).httpsGet(
            true, path,
            (err: any, b: any) => (err ? reject(err) : resolve(b ?? { success: true })),
            { method: "PUT", data: JSON.stringify({ applianceId, enabled }), headers: { "Content-Type": "application/json" } },
          );
        });
        return ok({ applianceId, enabled, success: res?.success !== false });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  // -- Group update (read-modify-write; PUT is full-replace) ----------------
  server.registerTool(
    "alexa_update_group",
    {
      title: "Update a smart-home group",
      description:
        "Renames a group and/or sets its members. NOTE: applianceIds is a full REPLACE list — " +
        "the tool reads the current group and preserves fields you don't pass (so a rename keeps " +
        "members). Requires confirm:true.",
      inputSchema: z.object({
        groupId: z.string(),
        name: z.string().optional(),
        applianceIds: z.array(z.string()).optional(),
        confirm: z.literal(true),
      }),
    },
    async ({ groupId, name, applianceIds }) => {
      try {
        const alexa = await getAlexa();
        const g: any = await call((cb) => alexa.getSmarthomeGroups(cb));
        const cur = (g?.applianceGroups ?? []).find((x: any) => (x.groupId ?? x.entityId) === groupId);
        if (!cur) return fail(`No group ${groupId}`);
        const body = {
          name: name ?? cur.name,
          applianceIds: applianceIds ?? cur.applianceIds ?? [],
          type: cur.type ?? "SPACE",
        };
        const result = await new Promise<any>((resolve, reject) => {
          (alexa as any).httpsGet(
            true,
            `/api/phoenix/group/${encodeURIComponent(groupId)}`,
            (err: any, b: any) => (err ? reject(err) : resolve(b ?? { success: true })),
            { method: "PUT", data: JSON.stringify(body), headers: { "Content-Type": "application/json" } },
          );
        });
        if (result?.success !== true) return fail(`Update returned: ${JSON.stringify(result)}`);
        return ok({ updated: groupId, name: body.name, memberCount: body.applianceIds.length });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  // -- Reminders / alarms (notifications) ----------------------------------
  const parseWhen = (s: string) => { const d = new Date(s); return isNaN(d.getTime()) ? null : d; };

  server.registerTool(
    "alexa_create_reminder",
    {
      title: "Create a reminder",
      description:
        "Creates a reminder on a device. when = ISO datetime (e.g. 2026-07-20T07:30:00), local " +
        "time. device = Echo name or serial. Requires confirm:true.",
      inputSchema: z.object({ device: z.string(), label: z.string(), when: z.string(), confirm: z.literal(true) }),
    },
    async ({ device, label, when }) => {
      try {
        const alexa = await getAlexa();
        const d = parseWhen(when);
        if (!d) return fail("Invalid 'when' — use an ISO datetime like 2026-07-20T07:30:00");
        const obj = (alexa as any).createNotificationObject(device, "Reminder", label, d, "ON");
        const created: any = await call((cb) => (alexa as any).createNotification(obj, cb));
        return ok({ createdReminder: created?.id, label, when });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  server.registerTool(
    "alexa_create_alarm",
    {
      title: "Create an alarm",
      description:
        "Creates an alarm on a device (it WILL ring). when = ISO datetime, must be < 1 year out " +
        "(Amazon rejects beyond that). device = Echo name or serial. Requires confirm:true.",
      inputSchema: z.object({ device: z.string(), when: z.string(), label: z.string().optional(), confirm: z.literal(true) }),
    },
    async ({ device, when, label }) => {
      try {
        const alexa = await getAlexa();
        const d = parseWhen(when);
        if (!d) return fail("Invalid 'when' — use an ISO datetime like 2026-07-20T07:30:00");
        const obj = (alexa as any).createNotificationObject(device, "Alarm", label ?? "Alarm", d, "ON");
        const created: any = await call((cb) => (alexa as any).createNotification(obj, cb));
        return ok({ createdAlarm: created?.alarmToken ?? created?.id, when });
      } catch (e: any) { return fail(hint(e)); }
    },
  );

  server.registerTool(
    "alexa_delete_notification",
    {
      title: "Delete a reminder / alarm / timer",
      description: "Deletes a notification by id (from alexa_list_notifications). Requires confirm:true.",
      inputSchema: z.object({ id: z.string(), confirm: z.literal(true) }),
    },
    async ({ id }) => {
      try {
        const alexa = await getAlexa();
        const res: any = await callRetry((cb) => (alexa as any).getNotifications(false, cb));
        const notif = (res?.notifications ?? []).find((n: any) => n.id === id);
        if (!notif) return fail(`No notification ${id}`);
        await call((cb) => (alexa as any).deleteNotification(notif, cb));
        return ok({ deleted: id });
      } catch (e: any) { return fail(hint(e)); }
    },
  );
}

const RELOGIN_STEPS =
  `Log in (one time): on the Docker host run \`${LOGIN_COMMAND}\`, then open ` +
  "http://<host LAN IP>:3456/ in a browser on your network (not one with the Alexa app). No restart needed afterwards.";

function hint(e: any): string {
  const msg = e?.message ?? String(e);
  if (needsRelogin(msg)) {
    // Drop the dead client so the next call reads the token file again: a
    // re-login in the login container then works without a restart.
    resetAlexa();
    if (/No Alexa auth found/i.test(msg)) {
      return `${msg}\n-> There is no Amazon login yet. ${RELOGIN_STEPS}`;
    }
    // alexa-remote2 reports an unreachable Amazon the same way as a refused
    // login, so don't send anyone to log in over a network blip.
    return (
      `${msg}\n-> Amazon refused the stored login, or could not be reached. Try again in a ` +
      `minute (the next call reads the token file afresh). If it keeps failing: ${RELOGIN_STEPS}`
    );
  }
  return msg;
}

// Start only when run as a program (the image runs `node dist/index.js`);
// importing this module (tests) just gets createServer().
// Node keeps argv[1] as typed, so `node dist/index` (no extension) is checked too.
const isEntrypoint = (() => {
  const self = realpathSync(fileURLToPath(import.meta.url));
  const arg = process.argv[1] ?? "";
  for (const candidate of [arg, `${arg}.js`]) {
    try {
      if (realpathSync(candidate) === self) return true;
    } catch {
      // not this one
    }
  }
  return false;
})();
if (isEntrypoint) await run(createServer, ALLOW_WRITE);
