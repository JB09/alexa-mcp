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
   * APPLIANCE (one device), or VIRTUALGROUP for Amazon's automatic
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

/**
 * Device families that run a routine's text command: Echo speakers (ECHO) and
 * Echo screens such as the Echo Show (KNIGHT, ROOK). The Alexa app (VOX),
 * multi-room groups (WHA), tablets and Fire TVs are left out.
 */
const ECHO_FAMILIES = new Set(["ECHO", "KNIGHT", "ROOK"]);

/** Compares device names as a person types them: case, spacing and curly apostrophes don't matter. */
export function sameDeviceName(a: unknown, b: unknown): boolean {
  const norm = (s: unknown) =>
    String(s ?? "").replace(/[\u2018\u2019]/g, "'").trim().replace(/\s+/g, " ").toLowerCase();
  return norm(a) !== "" && norm(a) === norm(b);
}

/**
 * One device from getDevices' list, by serial number or by name as
 * alexa_list_devices shows it. Throws when no device or several match.
 */
export function findDevice(devices: readonly any[], nameOrSerial: string): any {
  const bySerial = devices.filter((d) => d?.serialNumber === nameOrSerial);
  const hits = bySerial.length ? bySerial : devices.filter((d) => sameDeviceName(d?.accountName, nameOrSerial));
  if (hits.length === 1) return hits[0];
  if (!hits.length) {
    throw new Error(`No Alexa device is named "${nameOrSerial}" or has that serial number (see alexa_list_devices).`);
  }
  const serials = hits.map((d) => d?.serialNumber).join(", ");
  throw new Error(`${hits.length} Alexa devices are named "${nameOrSerial}" (serials ${serials}); give a serial number.`);
}

/**
 * The Echo a text command runs on, and a routine is triggered on, when none is
 * named: the configured device if one is set (an unknown name throws), else
 * the first Echo that is online, else the first Echo, else the first device.
 */
export function pickDefaultEcho(devices: readonly any[], configured?: string): any | undefined {
  if (configured) {
    try {
      return findDevice(devices, configured);
    } catch (e: any) {
      throw new Error(`ALEXA_MCP_DEFAULT_DEVICE: ${e.message}`);
    }
  }
  const isEcho = (d: any) => ECHO_FAMILIES.has(d?.deviceFamily);
  return devices.find((d) => isEcho(d) && d.online === true) ?? devices.find(isEcho) ?? devices[0];
}

/** ALEXA_MCP_DEFAULT_DEVICE, or undefined when unset or empty (as compose passes it). */
export function configuredDefaultDevice(value: string | undefined = process.env.ALEXA_MCP_DEFAULT_DEVICE): string | undefined {
  return value?.trim() || undefined;
}
