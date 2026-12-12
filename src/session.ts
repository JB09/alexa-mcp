/**
 * The one shared alexa-remote2 client, for every tool call and every MCP
 * server instance in this process.
 *
 * It is created lazily from the token file and dropped again (resetAlexa) when
 * Amazon no longer accepts that login, so the next call reads the file afresh:
 * after a re-login in the separate login container, the running server picks
 * the new token up without a restart.
 */
import type AlexaRemote from "alexa-remote2";
import { initAlexa, stopClient } from "./alexa.js";

let alexaPromise: Promise<AlexaRemote> | null = null;
let current: AlexaRemote | null = null;

export async function getAlexa(): Promise<AlexaRemote> {
  if (!alexaPromise) {
    alexaPromise = initAlexa(undefined, /* interactive */ false)
      .then((r) => (current = r.alexa))
      .catch((err) => {
        alexaPromise = null; // retry on the next call
        throw err;
      });
  }
  return alexaPromise;
}

/**
 * Forget the current client. Stops its refresh timer and any login proxy the
 * library started after a failed refresh (nobody can reach that proxy inside
 * the server container; the login has its own container).
 */
export function resetAlexa(): void {
  const old = current;
  current = null;
  alexaPromise = null;
  if (old) stopClient(old);
}

/** A light authenticated call through the same path the tools use. */
export async function probeLogin(): Promise<void> {
  const alexa = await getAlexa();
  await new Promise<void>((resolve, reject) => {
    // noCheck=false: the library re-checks authentication (at most every
    // 30 min) and renews the cookies from the refresh token if it can.
    (alexa as any).httpsGet(false, "/api/customer-status", (err: any) => (err ? reject(err) : resolve()));
  });
}

/**
 * Whether Amazon's auth host answers at all. Any HTTP status counts; only a
 * network failure (DNS, refused, timeout) does not. Used to tell a network
 * outage from a revoked login, which alexa-remote2 reports the same way.
 */
export async function amazonReachable(): Promise<boolean> {
  try {
    await fetch("https://api.amazon.com/", { method: "HEAD", signal: AbortSignal.timeout(10_000) });
    return true;
  } catch {
    return false;
  }
}
