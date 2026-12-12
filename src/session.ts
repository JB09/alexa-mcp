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

export interface ClientCache<T> {
  /** The shared client, logging in from the token file on first use. */
  get(): Promise<T>;
  /** Drop the client (and stop it); the next get() starts a fresh one. */
  reset(): void;
}

/**
 * Keeps at most one live client. A reset that lands while a client is still
 * logging in wins: that client is stopped as soon as it is ready and its
 * callers are handed the fresh one, so no stray client keeps a refresh timer
 * running or writes the token file behind the current one's back.
 */
export function createClientCache<T>(init: () => Promise<T>, stop: (client: T) => void): ClientCache<T> {
  let pending: Promise<T> | null = null;
  let current: T | null = null;

  function get(): Promise<T> {
    if (pending) return pending;
    const p: Promise<T> = init().then(
      (client) => {
        if (pending !== p) {
          // reset() ran while this one was logging in.
          stop(client);
          return get();
        }
        current = client;
        return client;
      },
      (err) => {
        if (pending === p) pending = null; // retry on the next call
        throw err;
      },
    );
    pending = p;
    return p;
  }

  function reset(): void {
    const old = current;
    current = null;
    pending = null;
    if (old) stop(old);
  }

  return { get, reset };
}

const shared = createClientCache<AlexaRemote>(
  () => initAlexa(undefined, /* interactive */ false).then((r) => r.alexa),
  stopClient,
);

export const getAlexa = (): Promise<AlexaRemote> => shared.get();

/**
 * Forget the current client. Stops its refresh timer and any login proxy the
 * library started after a failed refresh (nobody can reach that proxy inside
 * the server container; the login has its own container).
 */
export const resetAlexa = (): void => shared.reset();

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
