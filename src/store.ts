import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Persistence of the alexa-remote2 registration/cookie data.
 *
 * We store the complete `alexa.cookieData` object (refreshToken, macDms,
 * deviceSerial, csrf, localCookie, …) verbatim as JSON. Deliberately
 * field-agnostic: alexa-remote2 can read the object back 1:1 as
 * `formerRegistrationData`, no matter how its inner fields change across
 * library versions.
 *
 * In the image it is /data/alexa.json on the alexa-mcp-data volume (it holds a
 * long-lived token — treat it, and backups of the volume, like a password).
 */

export const AUTH_PATH = resolve(process.env.ALEXA_MCP_AUTH_PATH || "/data/alexa.json");

export type CookieData = Record<string, unknown>;

export function loadAuth(path: string = AUTH_PATH): CookieData | undefined {
  if (!existsSync(path)) return undefined;
  try {
    const raw = readFileSync(path, "utf8").trim();
    if (!raw) return undefined;
    return JSON.parse(raw) as CookieData;
  } catch (err) {
    // Name only: a JSON.parse message quotes part of the file (the token).
    console.error(`[store] Could not read ${path} (${(err as Error).name}); log in again with the alexa-mcp-auth container.`);
    return undefined;
  }
}

/**
 * Writes the token atomically (temp file + rename), so a container stopped
 * mid-write never leaves a half-written token behind, and the server never
 * reads one the login container is still writing. Skips the write when the
 * file already holds exactly this data (the library re-announces the stored
 * token on every start).
 */
export function saveAuth(data: CookieData, path: string = AUTH_PATH): void {
  const dir = dirname(path);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const json = JSON.stringify(data, null, 2);
  try {
    if (readFileSync(path, "utf8") === json) return;
  } catch {
    // no file yet
  }
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, json, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function hasAuth(path: string = AUTH_PATH): boolean {
  const d = loadAuth(path);
  return !!d && Object.keys(d).length > 0;
}
