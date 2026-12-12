/** Pure helpers shared across tools (kept dependency-free + unit-tested). */

/**
 * Flattens the nested phoenix structure (getSmarthomeDevices) into an appliance
 * list and dedupes by applianceId.
 */
export function flattenAppliances(root: unknown): any[] {
  const acc: any[] = [];
  const walk = (o: any) => {
    if (!o || typeof o !== "object") return;
    if (o.applianceId && o.friendlyName !== undefined) {
      acc.push(o);
      return;
    }
    for (const k of Object.keys(o)) walk(o[k]);
  };
  walk(root);
  const m = new Map<string, any>();
  for (const a of acc) if (!m.has(a.applianceId)) m.set(a.applianceId, a);
  return [...m.values()];
}

/** One smart-home entity as `alexa_list_scenes` returns it. */
export interface SmarthomeEntity {
  name: string | undefined;
  /**
   * Amazon's category, unchanged: SCENE, GROUP (a room or group you made),
   * APPLIANCE (one device), or a VIRTUAL… value for Amazon's automatic
   * per-kind groups such as "Lights". GROUP and APPLIANCE are the values
   * alexa_query_device takes as entityType.
   */
  type: string | undefined;
  id: string | undefined;
}

/** Amazon's category for an entity from GET /api/behaviors/entities. */
export function entityCategory(e: any): string | undefined {
  const t = e?.providerData?.categoryType ?? e?.entityType ?? e?.type;
  return typeof t === "string" && t ? t : undefined;
}

/**
 * Maps the raw entity list (getSmarthomeEntities) to name/type/id. `filter`
 * matches anywhere in the raw record, ignoring case; `type` must equal the
 * category, ignoring case.
 */
export function mapSmarthomeEntities(raw: unknown, opts: { filter?: string; type?: string } = {}): SmarthomeEntity[] {
  let list: any[] = Array.isArray(raw) ? raw : [];
  if (opts.filter) {
    const f = opts.filter.toLowerCase();
    list = list.filter((e) => JSON.stringify(e).toLowerCase().includes(f));
  }
  const mapped = list.map((e) => ({
    name: e?.friendlyName ?? e?.displayName ?? e?.name,
    type: entityCategory(e),
    id: e?.id ?? e?.entityId ?? e?.applianceId,
  }));
  if (!opts.type) return mapped;
  const want = opts.type.toUpperCase();
  return mapped.filter((e) => e.type?.toUpperCase() === want);
}

/** Collects all device-target ids referenced by a routine's action sequence. */
export function collectRoutineTargets(routine: any): { target: string; op: string }[] {
  const out: { target: string; op: string }[] = [];
  const walk = (n: any) => {
    if (!n || typeof n !== "object") return;
    if (String(n["@type"] || "").endsWith("OpaquePayloadOperationNode")) {
      const p = n.operationPayload || {};
      if (p.target) out.push({ target: p.target, op: (p.operations || []).map((o: any) => o.type).join(",") || n.type });
    }
    for (const k of ["startNode", "nodesToExecute", "nodes"]) {
      const v = n[k];
      if (Array.isArray(v)) v.forEach(walk);
      else if (v) walk(v);
    }
  };
  walk(routine?.sequence?.startNode);
  return out;
}

/**
 * True for a library log line that may carry credentials. alexa-remote2 logs
 * the whole stored registration (refreshToken, macDms, cookies) as JSON, and
 * alexa-cookie2 logs cookie values, the CSRF token and full request options.
 * Fails closed: any line with JSON, a `key=value`, or a credential word is
 * treated as sensitive and never printed.
 */
export function isSensitiveLogLine(msg: unknown): boolean {
  // Ignore the library's own "Alexa-Cookie:" tag; judge what follows it.
  const s = String(msg ?? "").replace(/^\s*Alexa-(Cookie|Remote):\s*/i, "");
  return /[{}=]|cookie|token|csrf|registration|macdms|adp_|private.?key|authori[sz]ation|bearer|password|session|redirect to/i.test(s);
}

/** Wraps a logger so library lines that may carry credentials are dropped. */
export function redactingLogger(log: (msg: string) => void): (msg: string) => void {
  return (msg: string) => {
    if (!isSensitiveLogLine(msg)) log(msg);
  };
}
