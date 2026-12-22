import type AlexaRemote from "alexa-remote2";
import { isDeepStrictEqual } from "node:util";
import { configuredDefaultDevice, findDevice, pickDefaultEcho } from "./util.js";

/**
 * Helpers for the Alexa routine WRITE API (create / update), reverse-engineered
 * from the Alexa Android app and verified end-to-end (2026-07-14).
 *
 * Two non-obvious rules the server enforces:
 *  1. A trigger's `payload` is a JSON STRING (double-encoded), not an object.
 *  2. A node's `operationPayload` must be the VALIDATE-NORMALIZED object — you
 *     must POST the action to /api/behaviors/operation/validate first and embed
 *     the returned payload.
 *
 * Endpoints (all non-`v2`):
 *   create  POST   /api/behaviors/automations
 *   update  PUT    /api/behaviors/automations/{behaviorId}
 *   delete  DELETE /api/behaviors/automations/{behaviorId}
 */

const T_JAVA = "com.amazon.alexa.behaviors.model.Trigger";
const UTTER_PAYLOAD = "com.amazon.alexa.behaviors.model.CustomUtteranceTriggerPayload";
const SEQUENCE = "com.amazon.alexa.behaviors.model.Sequence";
const SERIAL_NODE = "com.amazon.alexa.behaviors.model.SerialNode";
const OP_NODE = "com.amazon.alexa.behaviors.model.OpaquePayloadOperationNode";

/** skillId per action type (auto-derived like the app does from its catalog). */
const ACTION_SKILL: Record<string, string> = {
  "Alexa.TextCommand": "amzn1.ask.1p.tellalexa",
  "Alexa.SmartHome.Batch": "amzn1.ask.1p.smarthome",
  "AlexaAnnouncement": "amzn1.ask.1p.messaging",
  "Alexa.Notifications.SendMobilePush": "amzn1.ask.1p.alexanotifications",
  "Alexa.Music.PlaySearchPhrase": "amzn1.ask.1p.music",
  "Alexa.Sound": "amzn1.ask.1p.sound",
  "Alexa.System.Wait": "amzn1.ask.1p.alexa-system",
};

export interface AccountContext {
  customerId: string;
  marketplaceId: string;
  locale: string;
  echoDeviceType?: string;
  echoSerial?: string;
  /** getDevices' list, for resolving an action's `device` by name or serial. */
  devices?: any[];
  /** True when ALEXA_MCP_DEFAULT_DEVICE chose the default Echo. */
  echoConfigured?: boolean;
}

/**
 * Amazon's placeholders for "the Echo you spoke to", as the Alexa app stores
 * them. Only a voice trigger has such an Echo.
 */
export const SPOKEN_TO_ECHO = {
  deviceSerialNumber: "ALEXA_CURRENT_DSN",
  deviceType: "ALEXA_CURRENT_DEVICE_TYPE",
} as const;

function raw<T = any>(
  alexa: AlexaRemote,
  method: string,
  path: string,
  data?: string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    (alexa as any).httpsGet(
      true,
      path,
      (err: any, body: any) => (err ? reject(err) : resolve(body)),
      { method, data, headers: { "Content-Type": "application/json; charset=utf-8", "Routines-Version": "3.0.264101" } },
    );
  });
}

function call<T = any>(fn: (cb: (e: any, b: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => fn((e, b) => (e ? reject(e) : resolve(b))));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True for clearly-transient network/throttle errors (safe to retry). */
function isTransient(err: any): boolean {
  const m = String(err?.message ?? err ?? "");
  return /ETIMEDOUT|ECONNRESET|EPIPE|socket hang up|network|timeout|ENOTFOUND|EAI_AGAIN|throttl|rate.?limit|too many requests|\b429\b|\b503\b/i.test(m);
}

/**
 * Retry with exponential backoff — ONLY for idempotent operations (GET, PUT,
 * DELETE, validate). Never wrap a create POST: a lost response after a
 * successful write would duplicate the routine.
 */
async function withBackoff<T>(fn: () => Promise<T>, retries = 3, baseMs = 500): Promise<T> {
  let last: any;
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (i === retries || !isTransient(e)) throw e;
      await sleep(baseMs * 2 ** i);
    }
  }
  throw last;
}

/**
 * The locale for routine payloads. ALEXA_MCP_ACCEPT_LANGUAGE doubles as the
 * Accept-Language header, which may be a weighted list ("en-US,en;q=0.9"):
 * a trigger's or action's `locale` must be its first tag alone.
 */
export function routineLocale(value: string | undefined = process.env.ALEXA_MCP_ACCEPT_LANGUAGE): string {
  return (value ?? "").split(/[,;]/)[0].trim() || "en-US";
}

/**
 * Resolves customerId / marketplace / the default Echo from the account. The
 * default Echo is ALEXA_MCP_DEFAULT_DEVICE when set, else the first online Echo
 * (see pickDefaultEcho). A voice routine's text command uses it only when the
 * setting chose it; otherwise it runs on the Echo you spoke to.
 */
export async function accountContext(
  alexa: AlexaRemote,
  locale = routineLocale(),
  marketplaceId = process.env.ALEXA_MCP_MARKETPLACE_ID || "ATVPDKIKX0DER", // amazon.com
  defaultDevice = configuredDefaultDevice(),
): Promise<AccountContext> {
  const res: any = await call((cb) => alexa.getDevices(cb));
  const devices: any[] = res?.devices ?? [];
  const echo = pickDefaultEcho(devices, defaultDevice);
  return {
    customerId: echo?.deviceOwnerCustomerId,
    marketplaceId,
    locale,
    echoDeviceType: echo?.deviceType,
    echoSerial: echo?.serialNumber,
    devices,
    echoConfigured: Boolean(defaultDevice),
  };
}

/** Whether every trigger of a stored routine is a voice phrase. */
export function isVoiceRoutine(routine: any): boolean {
  const triggers: any[] = routine?.triggers ?? [];
  return triggers.length > 0 && triggers.every((t) => t?.type === "CustomUtterance");
}

/** Validate an action and return the server-normalized operationPayload (object). */
export async function validateOperation(
  alexa: AlexaRemote,
  type: string,
  operationPayload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const body: any = await withBackoff(() => raw(alexa, "POST", "/api/behaviors/operation/validate",
    JSON.stringify({ type, operationPayload: JSON.stringify(operationPayload) })));
  if (body?.result && body.result !== "VALID") {
    throw new Error(`validate ${type}: ${body.result} ${body.message ?? ""}`.trim());
  }
  let op = body?.operationPayload;
  if (typeof op === "string") { try { op = JSON.parse(op); } catch { /* keep string */ } }
  // Some action types (e.g. SmartHome.Batch) return VALID with no normalized
  // payload — fall back to the caller's payload in that case.
  return (op ?? operationPayload) as Record<string, unknown>;
}

export interface UtteranceTrigger {
  kind: "utterance";
  utterance: string;
  utterances?: string[]; // all phrase variants (the app allows several); defaults to [utterance]
}

/**
 * Trim, drop empties and de-duplicate (case-insensitive, first spelling wins)
 * across any mix of single phrases and lists, keeping their order.
 */
export function normalizeUtterances(...parts: (string | readonly string[] | null | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    for (const raw of typeof part === "string" ? [part] : part ?? []) {
      const u = String(raw).trim().replace(/\s+/g, " ");
      const key = u.toLowerCase();
      if (u && !seen.has(key)) {
        seen.add(key);
        out.push(u);
      }
    }
  }
  return out;
}

/** A read trigger's payload as an object (the read API returns an object; tolerate a string). */
function triggerPayload(t: any): any {
  if (typeof t?.payload !== "string") return t?.payload ?? {};
  try { return JSON.parse(t.payload); } catch { return {}; }
}

/**
 * Every voice phrase of a routine as read from getAutomationRoutines, whichever
 * way Amazon stored them: one CustomUtterance trigger with an `utterances`
 * array, or several CustomUtterance triggers. Empty for non-voice routines.
 */
export function routinePhrases(routine: any): string[] {
  const parts: (string | string[])[] = [];
  for (const t of routine?.triggers ?? []) {
    if (t?.type !== "CustomUtterance") continue;
    const p = triggerPayload(t);
    if (typeof p.utterance === "string") parts.push(p.utterance);
    if (Array.isArray(p.utterances)) parts.push(p.utterances);
  }
  return normalizeUtterances(...parts);
}

/** Voice-person IDs with their trigger index; no top-level owner/person inference. */
export function routineTriggerPersons(routine: any): { triggerIndex: number; personId: string | null }[] {
  return (routine?.triggers ?? []).flatMap((t: any, triggerIndex: number) => {
    if (t?.type !== "CustomUtterance") return [];
    const id = triggerPayload(t)?.person?.id;
    return [{ triggerIndex, personId: typeof id === "string" && id.trim() ? id : null }];
  });
}

type TriggerPerson = Record<string, unknown> & { id: string };

function requestedPerson(id: string | null): TriggerPerson | null {
  if (id === null) return null;
  if (typeof id !== "string" || !id.trim()) throw new Error("triggerPersonId must be a non-empty ID or null.");
  return { id };
}

/** Fail closed when changing a binding: malformed payloads must not become unbound. */
function storedPerson(t: any): TriggerPerson | null {
  let p = t?.payload;
  if (typeof p === "string") {
    try { p = JSON.parse(p); } catch { throw new Error("Cannot preserve person: invalid voice trigger payload."); }
  }
  if (!p || typeof p !== "object" || Array.isArray(p)) {
    throw new Error("Cannot preserve person: invalid voice trigger payload.");
  }
  if (p.person == null) return null;
  if (typeof p.person !== "object" || Array.isArray(p.person) ||
      typeof p.person.id !== "string" || !p.person.id.trim()) {
    throw new Error("Cannot preserve person: unsupported voice trigger person format.");
  }
  return p.person;
}

/** Resolve a replacement only when all old voice triggers have the same binding. */
function commonPerson(routine: any): TriggerPerson | null {
  const people = (routine.triggers ?? []).filter((t: any) => t?.type === "CustomUtterance").map(storedPerson);
  if (people.some((p: TriggerPerson | null) => !isDeepStrictEqual(p, people[0]))) {
    throw new Error("Voice triggers have different person bindings; cannot unambiguously replace phrases or person. Edit them separately in the Alexa app.");
  }
  return people[0] ?? null;
}

export interface ScheduleTrigger {
  kind: "schedule";
  time: string;          // "HH:MM"
  days?: string[];       // ["MO","TU",…]; omitted = daily
  timeZoneId?: string;   // e.g. "America/Chicago"; default ALEXA_MCP_TIMEZONE or America/New_York
}
export type TriggerSpec = UtteranceTrigger | ScheduleTrigger;

/** Builds a trigger object with its double-encoded `payload` string. */
export function buildTrigger(spec: TriggerSpec, ctx: AccountContext, person: TriggerPerson | null = null): any {
  if (spec.kind !== "utterance" && person !== null) throw new Error("A person binding requires a voice trigger, not a schedule.");
  if (spec.kind === "utterance") {
    // One trigger carrying every phrase in `utterances`, primary phrase first in
    // both fields — the shape Amazon's documented Automation API uses for a
    // CustomUtterance trigger ("utterances: list of triggering utterances, in
    // order of preference").
    const utterances = normalizeUtterances(spec.utterance, spec.utterances);
    if (!utterances.length) throw new Error("A voice trigger needs at least one non-empty phrase.");
    const payload = {
      "@type": UTTER_PAYLOAD,
      locale: ctx.locale,
      marketplaceId: ctx.marketplaceId,
      utterance: utterances[0],
      utterances,
      customerId: ctx.customerId,
      person,
    };
    return { "@type": T_JAVA, id: null, skillId: null, type: "CustomUtterance", payload: JSON.stringify(payload) };
  }
  // schedule
  const [h, m] = spec.time.split(":");
  const triggerTime = `${h.padStart(2, "0")}${(m ?? "00").padStart(2, "0")}00`;
  // The app stores "every day" as WEEKLY with all seven days; FREQ=DAILY is rejected.
  const days = spec.days?.length ? spec.days : ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
  const recurrence = `RRULE:FREQ=WEEKLY;INTERVAL=1;BYDAY=${days.join(",")}`;
  const payload = {
    schedule: { "@type": "RRULE", triggerTime, triggerTimes: [], timeZoneId: spec.timeZoneId || process.env.ALEXA_MCP_TIMEZONE || "America/New_York", recurrence },
    customer: { "@id": ctx.customerId, "@type": "ac:Person" },
  };
  return { "@type": T_JAVA, id: null, skillId: "amzn1.ask.1p.routines.schedule", type: "AbsoluteTimeSchedule", payload: JSON.stringify(payload) };
}

/** Builds an action node with a (validate-normalized) operationPayload object. */
export function actionNode(type: string, operationPayload: Record<string, unknown>, skillId?: string): any {
  return { "@type": OP_NODE, type, skillId: skillId ?? ACTION_SKILL[type] ?? null, operationPayload, context: null };
}

export function buildSequence(nodes: any[]): any {
  const startNode = nodes.length === 1 ? nodes[0] : { "@type": SERIAL_NODE, nodesToExecute: nodes };
  return { "@type": SEQUENCE, startNode };
}

/** Assembles the flat write body with stringified sub-fields. */
export function buildBody(opts: {
  name: string;
  status: "ENABLED" | "DISABLED";
  trigger: any;
  sequence: any;
  behaviorId?: string;
}): Record<string, unknown> {
  const triggerJson = JSON.stringify(opts.trigger);
  const body: Record<string, unknown> = {
    name: opts.name,
    status: opts.status,
    triggerJson,
    triggerJsonList: [triggerJson],
    sequenceJson: JSON.stringify(opts.sequence),
  };
  if (opts.behaviorId) body.behaviorId = opts.behaviorId;
  return body;
}

export interface ActionSpec {
  type: string;                              // e.g. "Alexa.TextCommand"
  operationPayload: Record<string, unknown>; // raw; will be validate-normalized
  /** Alexa.TextCommand only: the Echo to run it on, by name or serial number. */
  device?: string;
}

/**
 * Full create/update flow: fill account defaults into TextCommand-style
 * payloads, validate each action, assemble + send the body.
 * Returns the parsed API response.
 */
export async function writeRoutine(
  alexa: AlexaRemote,
  opts: {
    name: string;
    trigger: TriggerSpec;
    triggerPersonId?: string | null;
    actions: ActionSpec[];
    status?: "ENABLED" | "DISABLED";
    behaviorId?: string; // present => update (PUT), absent => create (POST)
    ctx?: AccountContext;
    dryRun?: boolean;
  },
): Promise<any> {
  const ctx = opts.ctx ?? (await accountContext(alexa));
  if (!ctx.customerId) throw new Error("Could not resolve customerId from the account.");

  if (opts.trigger.kind !== "utterance" && opts.triggerPersonId !== undefined) {
    throw new Error("triggerPersonId requires a voice trigger, not a schedule (even when null).");
  }
  const trigger = buildTrigger(opts.trigger, ctx,
    opts.triggerPersonId === undefined ? null : requestedPerson(opts.triggerPersonId));
  const voice = opts.trigger.kind === "utterance";
  const sequence = buildSequence(await buildActionNodes(alexa, opts.actions, ctx, voice));
  const body = buildBody({ name: opts.name, status: opts.status ?? "ENABLED", trigger, sequence, behaviorId: opts.behaviorId });

  const path = opts.behaviorId
    ? `/api/behaviors/automations/${encodeURIComponent(opts.behaviorId)}`
    : "/api/behaviors/automations";
  const method = opts.behaviorId ? "PUT" : "POST";

  if (opts.dryRun) return { dryRun: true, method, path, body };

  // PUT (update) is idempotent → safe to retry; POST (create) is NOT (a lost
  // response after a successful write would duplicate the routine).
  const res: any = method === "PUT"
    ? await withBackoff(() => raw(alexa, method, path, JSON.stringify(body)))
    : await raw(alexa, method, path, JSON.stringify(body));
  assertWriteAccepted(res);
  return res;
}

/**
 * Fill account defaults into each action, validate it, and wrap it as a node.
 * A text command that names no Echo runs on the Echo you spoke to when `voice`
 * (the routine has only voice triggers) and ALEXA_MCP_DEFAULT_DEVICE is unset;
 * otherwise on the default Echo.
 */
async function buildActionNodes(
  alexa: AlexaRemote,
  actions: ActionSpec[],
  ctx: AccountContext,
  voice: boolean,
): Promise<any[]> {
  const nodes: any[] = [];
  for (const a of actions) {
    const op: Record<string, unknown> = { ...a.operationPayload };
    // Convenience defaults for common fields.
    if (op.customerId == null) op.customerId = ctx.customerId;
    if (op.locale == null) op.locale = ctx.locale;
    if (a.device !== undefined && a.type !== "Alexa.TextCommand") {
      throw new Error(`An action's device applies only to Alexa.TextCommand, not ${a.type}.`);
    }
    if (a.type === "Alexa.TextCommand") {
      if (a.device !== undefined) {
        if (op.deviceSerialNumber != null || op.deviceType != null) {
          throw new Error("Give an action's device, or deviceSerialNumber/deviceType in its operationPayload, not both.");
        }
        const d = findDevice(ctx.devices ?? [], a.device);
        op.deviceSerialNumber = d.serialNumber;
        op.deviceType = d.deviceType;
      } else if (op.deviceSerialNumber != null && op.deviceType == null) {
        // A serial alone: take its own model, not the default Echo's.
        const d = (ctx.devices ?? []).find((x) => x?.serialNumber === op.deviceSerialNumber);
        if (d) op.deviceType = d.deviceType;
      }
      if (op.deviceSerialNumber == null && op.deviceType == null && voice && !ctx.echoConfigured) {
        op.deviceSerialNumber = SPOKEN_TO_ECHO.deviceSerialNumber;
        op.deviceType = SPOKEN_TO_ECHO.deviceType;
      }
      if (op.deviceSerialNumber == null && ctx.echoSerial) op.deviceSerialNumber = ctx.echoSerial;
      if (op.deviceType == null && ctx.echoDeviceType) op.deviceType = ctx.echoDeviceType;
    }
    const normalized = await validateOperation(alexa, a.type, op);
    nodes.push(actionNode(a.type, normalized));
  }
  return nodes;
}

/**
 * Amazon rejects invalid writes with HTTP 200 + {"message":"Input failed to
 * validate."} (or "Object not found."); surface that as an error instead of a
 * silent success.
 */
function assertWriteAccepted(res: any): void {
  if (res && typeof res === "object" && !res.automationId && typeof res.message === "string") {
    throw new Error(`Alexa rejected the routine write: ${res.message}`);
  }
}

/**
 * Update an existing routine, changing only what is given and keeping the rest
 * from its current state:
 *  - trigger omitted  -> every existing trigger is re-sent as Amazon stored it,
 *                        so all of a routine's phrases survive (in whichever form
 *                        Amazon keeps them);
 *  - actions omitted  -> the existing action tree is re-validated and re-sent;
 *  - name / status omitted -> unchanged (an update never re-enables a routine
 *                        you disabled unless you ask).
 * A given trigger REPLACES all existing triggers, preserving their common person.
 * triggerPersonId omitted keeps it, null clears it, a string replaces it.
 * Ambiguous bindings and person/schedule combinations fail closed.
 * dryRun returns the body unsent.
 */
export async function updateRoutine(
  alexa: AlexaRemote,
  automationId: string,
  opts: {
    name?: string;
    trigger?: TriggerSpec;
    triggerPersonId?: string | null;
    actions?: ActionSpec[];
    status?: "ENABLED" | "DISABLED";
    dryRun?: boolean;
  },
): Promise<any> {
  const r = await findRoutine(alexa, automationId);
  const ctx = await accountContext(alexa);
  if (!ctx.customerId) throw new Error("Could not resolve customerId from the account.");

  let triggerJsons: string[];
  if (opts.trigger || opts.triggerPersonId !== undefined) {
    const previousPerson = commonPerson(r);
    if (opts.trigger?.kind === "schedule" && (opts.triggerPersonId !== undefined || previousPerson !== null)) {
      throw new Error("A person binding cannot be combined with a schedule. Clear the voice binding in a separate update first; omit triggerPersonId for schedules.");
    }
    if (!opts.trigger && !isVoiceRoutine(r)) {
      throw new Error("triggerPersonId requires a routine with only voice triggers.");
    }
    const person = opts.triggerPersonId === undefined ? previousPerson : requestedPerson(opts.triggerPersonId);
    triggerJsons = opts.trigger
      ? [JSON.stringify(buildTrigger(opts.trigger, ctx, person))]
      : encodeExistingTriggers({ ...r, triggers: r.triggers.map((t: any) => ({
        ...t, payload: { ...triggerPayload(t), person },
      })) });
  } else {
    triggerJsons = encodeExistingTriggers(r);
  }
  // The trigger the routine will have decides whether it has an Echo you spoke to.
  const voice = opts.trigger ? opts.trigger.kind === "utterance" : isVoiceRoutine(r);
  const sequence = opts.actions?.length
    ? buildSequence(await buildActionNodes(alexa, opts.actions, ctx, voice))
    : await rebuildSequence(alexa, r);

  const body = {
    behaviorId: r.automationId,
    name: opts.name ?? r.name,
    status: opts.status ?? r.status,
    triggerJson: triggerJsons[0],
    triggerJsonList: triggerJsons,
    sequenceJson: JSON.stringify(sequence),
  };
  const path = `/api/behaviors/automations/${encodeURIComponent(automationId)}`;
  if (opts.dryRun) return { dryRun: true, method: "PUT", path, body };

  const res: any = await withBackoff(() => raw(alexa, "PUT", path, JSON.stringify(body)));
  assertWriteAccepted(res);
  return res;
}

/**
 * Enable/disable an existing routine. Alexa has no status-only endpoint and the
 * GraphQL enable/disable mutations reject ROUTINE-type automations, so we
 * rebuild the routine's full write body from its current state (re-encode the
 * triggers, re-validate each action's operationPayload) and PUT it with the
 * status flipped — the mechanism the app itself uses. Verified live.
 */
export async function setRoutineEnabled(
  alexa: AlexaRemote,
  automationId: string,
  enabled: boolean,
  dryRun = false,
): Promise<{ status?: string; dryRun?: boolean; current?: string; wouldSet?: string }> {
  const r = await findRoutine(alexa, automationId);
  if (dryRun) return { dryRun: true, current: r.status, wouldSet: enabled ? "ENABLED" : "DISABLED" };

  const body = await rebuildWriteBody(alexa, r, { status: enabled ? "ENABLED" : "DISABLED" });
  const res: any = await withBackoff(() =>
    raw(alexa, "PUT", `/api/behaviors/automations/${encodeURIComponent(automationId)}`, JSON.stringify(body)));
  assertWriteAccepted(res);

  // Verify.
  const status = (await findRoutine(alexa, automationId)).status;
  return { status };
}

/**
 * Rename an existing routine, keeping everything else as it is: all triggers
 * (including every utterance variant), all actions, and the status. Uses the same
 * rebuild-and-PUT mechanism as setRoutineEnabled, so it works for routines that
 * alexa_update_routine cannot express (several utterances, skill actions, …).
 * dryRun builds and returns the write body without sending it.
 */
export async function renameRoutine(
  alexa: AlexaRemote,
  automationId: string,
  rawName: string,
  dryRun = false,
): Promise<{ name?: string; dryRun?: boolean; current?: string; wouldSet?: string; body?: Record<string, unknown> }> {
  // Sent trimmed, so Amazon storing it trimmed doesn't read as a failed rename.
  const name = String(rawName).trim().replace(/\s+/g, " ");
  if (!name) throw new Error("The new routine name is empty.");
  const r = await findRoutine(alexa, automationId);
  const body = await rebuildWriteBody(alexa, r, { name });
  if (dryRun) return { dryRun: true, current: r.name, wouldSet: name, body };

  const res: any = await withBackoff(() =>
    raw(alexa, "PUT", `/api/behaviors/automations/${encodeURIComponent(automationId)}`, JSON.stringify(body)));
  assertWriteAccepted(res);

  // Verify.
  const after = (await findRoutine(alexa, automationId)).name;
  if (String(after ?? "").trim().replace(/\s+/g, " ") !== name) {
    throw new Error(`Rename not applied: routine is still named "${after}".`);
  }
  return { name: after };
}

async function findRoutine(alexa: AlexaRemote, automationId: string): Promise<any> {
  const routines: any = await call((cb) => alexa.getAutomationRoutines(2000, cb));
  const r = (Array.isArray(routines) ? routines : []).find((x: any) => x.automationId === automationId);
  if (!r) throw new Error(`No routine with automationId=${automationId}`);
  return r;
}

/**
 * Re-encode a read routine's triggers into write form (double-encoded payload),
 * keeping every trigger and every field of its payload — so all phrase
 * variants survive however Amazon stores them.
 */
function encodeExistingTriggers(r: any): string[] {
  const triggers = (r.triggers ?? []).map((t: any) => ({
    "@type": T_JAVA,
    id: null,
    skillId: t.skillId ?? null,
    type: t.type,
    payload: typeof t.payload === "string" ? t.payload : JSON.stringify(t.payload),
  }));
  if (!triggers.length) throw new Error("Routine has no triggers to re-encode.");
  return triggers.map((t: any) => JSON.stringify(t));
}

/** Rebuild the sequence node tree, re-validating each action's operationPayload. */
async function rebuildSequence(alexa: AlexaRemote, r: any): Promise<any> {
  const rebuildNode = async (n: any): Promise<any> => {
    if (!n || typeof n !== "object") return n;
    if (String(n["@type"] || "").endsWith("OpaquePayloadOperationNode")) {
      const op = await validateOperation(alexa, n.type, n.operationPayload ?? {});
      return actionNode(n.type, op, n.skillId);
    }
    if (Array.isArray(n.nodesToExecute)) {
      return { "@type": n["@type"], nodesToExecute: await Promise.all(n.nodesToExecute.map(rebuildNode)) };
    }
    return n;
  };
  return { "@type": SEQUENCE, startNode: await rebuildNode(r.sequence?.startNode) };
}

/**
 * Rebuild a routine's full write body from its current (read) state: re-encode
 * the triggers and re-validate each action's operationPayload, then apply the
 * overrides (name and/or status).
 */
async function rebuildWriteBody(
  alexa: AlexaRemote,
  r: any,
  overrides: { name?: string; status?: "ENABLED" | "DISABLED" },
): Promise<Record<string, unknown>> {
  const triggerJsons = encodeExistingTriggers(r);
  const sequence = await rebuildSequence(alexa, r);
  return {
    behaviorId: r.automationId,
    name: overrides.name ?? r.name,
    status: overrides.status ?? r.status,
    triggerJson: triggerJsons[0],
    triggerJsonList: triggerJsons,
    sequenceJson: JSON.stringify(sequence),
  };
}
