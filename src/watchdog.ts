/**
 * Login watch for the long-running HTTP server.
 *
 * The session cookies renew themselves from the stored refresh token, but
 * nothing can redo the full Amazon login without a person at a browser. This
 * checks every `intervalMs` that Amazon still accepts the login and, when it
 * stops, says so loudly: one log line and one POST to an optional webhook
 * (for example a Home Assistant webhook trigger that notifies your phone).
 * When the login works again it logs and posts once more.
 *
 * While the login is gone it watches the token file (cheap, no Amazon
 * traffic) and checks again as soon as the file changes, i.e. right after a
 * re-login in the login container.
 *
 * Only errors that mean "log in again" (needsRelogin) change the state. A
 * network blip or an Amazon 5xx is logged and otherwise ignored. That needs
 * care: when a refresh fails for ANY reason, alexa-remote2 falls back to its
 * proxy login, so "Amazon unreachable" surfaces as the same re-login error.
 * So a re-login error alerts only if Amazon answers at all (`reachable`) and
 * the login is still refused on a second check `confirmAfterMs` later. A
 * missing token file is certain and alerts at once.
 */
import { statSync } from "node:fs";
import { needsRelogin } from "./alexa.js";

export type LoginState = "unknown" | "ok" | "relogin-needed";

export interface LoginWatchOptions {
  /** Throws when the login does not work. */
  probe: () => Promise<void>;
  /** Called when an error means the login is gone, before the alert. */
  onLoginGone?: () => void;
  /** Normal check interval. */
  intervalMs: number;
  /** Delay of the first check after start. */
  firstCheckMs?: number;
  /** How often to look at the token file while the login is gone. */
  fileCheckMs?: number;
  /** Token file to watch for a re-login. */
  authPath: string;
  /** False when Amazon cannot be reached at all (then a failure is not a logout). */
  reachable?: () => Promise<boolean>;
  /** A re-login error must still be there this much later before alerting. */
  confirmAfterMs?: number;
  /** Optional URL that gets a JSON POST on every state change. Never logged. */
  webhookUrl?: string;
  /** Shown in alerts, e.g. the re-login command. */
  reloginHint: string;
  log: (msg: string) => void;
  fetchImpl?: typeof fetch;
}

export interface LoginWatch {
  state(): LoginState;
  /** Runs one check now (also used by tests). */
  check(): Promise<LoginState>;
  stop(): void;
}

function fileStamp(path: string): string {
  try {
    const s = statSync(path);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "missing";
  }
}

export function startLoginWatch(opts: LoginWatchOptions): LoginWatch {
  const doFetch = opts.fetchImpl ?? fetch;
  let state: LoginState = "unknown";
  let alerted = false;
  let stamp = fileStamp(opts.authPath);
  let running: Promise<LoginState> | null = null;
  let stopped = false;
  const confirmAfterMs = opts.confirmAfterMs ?? 10 * 60_000;
  let suspectSince: number | null = null;
  let confirmTimer: NodeJS.Timeout | null = null;

  async function notify(event: "relogin-needed" | "login-ok", message: string): Promise<void> {
    if (!opts.webhookUrl) return;
    try {
      const res = await doFetch(opts.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "alexa-mcp", event, message, time: new Date().toISOString() }),
        signal: AbortSignal.timeout(10_000),
      });
      opts.log(`[login] alert webhook answered ${res.status} for ${event}.`);
    } catch (err: any) {
      // Name only: the URL (and a Home Assistant webhook id in it) stays out of logs.
      opts.log(`[login] alert webhook failed for ${event}: ${err?.name ?? "error"}.`);
    }
  }

  async function runCheck(): Promise<LoginState> {
    try {
      await opts.probe();
      if (state === "relogin-needed" && alerted) {
        opts.log("[login] Amazon accepts the login again.");
        await notify("login-ok", "Alexa MCP: the Amazon login works again.");
      } else if (state !== "ok") {
        opts.log("[login] Amazon login OK.");
      }
      state = "ok";
      alerted = false;
      suspectSince = null;
    } catch (err: any) {
      const msg = String(err?.message ?? err);
      if (!needsRelogin(msg)) {
        opts.log(`[login] check failed, will retry: ${msg.slice(0, 200)}`);
        return state;
      }
      opts.onLoginGone?.();
      stamp = fileStamp(opts.authPath);
      const noToken = /No Alexa auth found/i.test(msg);
      if (!noToken && state !== "relogin-needed") {
        if (opts.reachable && !(await opts.reachable())) {
          opts.log("[login] check failed but Amazon is unreachable; treating it as a network problem, will retry.");
          suspectSince = null;
          return state;
        }
        const now = Date.now();
        // 0.9: the confirming check comes from a timer of exactly confirmAfterMs.
        if (suspectSince === null || now - suspectSince < confirmAfterMs * 0.9) {
          if (suspectSince === null) {
            suspectSince = now;
            opts.log(
              `[login] Amazon refused the login once; checking again in ${Math.round(confirmAfterMs / 60000)} min before alerting.`,
            );
            confirmTimer = setTimeout(() => void check(), confirmAfterMs);
            confirmTimer.unref();
          }
          return state;
        }
      }
      suspectSince = null;
      if (state !== "relogin-needed") {
        state = "relogin-needed";
        const why = noToken
          ? "There is no Amazon login yet."
          : "Amazon no longer accepts the stored login.";
        opts.log(`[login] LOG IN AGAIN: ${why} ${opts.reloginHint}`);
        alerted = true;
        await notify("relogin-needed", `Alexa MCP needs an Amazon login. ${why} ${opts.reloginHint}`);
      }
    }
    return state;
  }

  function check(): Promise<LoginState> {
    // One check at a time; a caller during a check shares its result.
    if (!running) running = runCheck().finally(() => (running = null));
    return running;
  }

  const timers: NodeJS.Timeout[] = [];
  timers.push(setTimeout(() => void check(), opts.firstCheckMs ?? 5_000));
  timers.push(setInterval(() => void check(), opts.intervalMs));
  timers.push(
    setInterval(() => {
      if (state !== "relogin-needed") return;
      const now = fileStamp(opts.authPath);
      if (now !== stamp && now !== "missing") {
        stamp = now;
        opts.log("[login] token file changed; checking the new login.");
        void check();
      }
    }, opts.fileCheckMs ?? 30_000),
  );
  for (const t of timers) t.unref();

  return {
    state: () => state,
    check,
    stop() {
      if (stopped) return;
      stopped = true;
      for (const t of timers) clearTimeout(t);
      if (confirmTimer) clearTimeout(confirmTimer);
    },
  };
}
