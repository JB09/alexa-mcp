import AlexaRemote from "alexa-remote2";
import { AUTH_PATH, loadAuth, saveAuth, CookieData } from "./store.js";
import { redactingLogger } from "./util.js";

/**
 * Central alexa-remote2 initialization.
 *
 * Two ways, one code path:
 *  - First login: no token file present -> proxy mode. The library
 *    starts a local HTTP proxy that serves Amazon's REAL login page (incl. 2FA)
 *    and then captures the cookie + refreshToken.
 *  - Subsequent starts: `formerRegistrationData` from the file -> no login
 *    needed; the library refreshes the token itself (cookieRefreshInterval).
 *
 * On every `cookie` event we write `alexa.cookieData` back to disk so the
 * refreshed token stays persisted.
 */

/**
 * The one-time Amazon login as run on the Docker host. A plain `docker run`
 * rather than a compose service, so it works the same under Compose and
 * Portainer; the token volume must be named alexa-mcp-data.
 */
export const LOGIN_COMMAND =
  "docker run --rm -it -v alexa-mcp-data:/data -p <host LAN IP>:3456:3456 " +
  "-e ALEXA_MCP_PROXY_IP=<host LAN IP> ghcr.io/jb09/alexa-mcp:latest node dist/auth-cli.js";

export interface AlexaConfig {
  amazonPage: string;        // e.g. "amazon.com"
  acceptLanguage: string;    // e.g. "en-US" (Accept-Language header)
  proxyLanguage: string;     // e.g. "en_US" (language= param on the proxy login page)
  proxyOwnIp: string;        // IP/host the browser reaches the proxy at
  proxyPort: number;
  proxyListenBind?: string;  // "0.0.0.0" to be reachable from other devices
  cookieRefreshIntervalMs: number;
  usePushConnection: boolean; // push connection; not needed for pure auditing
  /**
   * App name sent when the login registers this server as a device. Amazon
   * lists it under Manage Your Content and Devices as "<first name>'s <name>".
   */
  deviceAppName: string;
  logger?: (msg: string) => void;
}

export function defaultConfig(): AlexaConfig {
  return {
    // US account defaults. `||`, not `??`: compose passes an unset variable as "".
    amazonPage: process.env.ALEXA_MCP_AMAZON_PAGE || "amazon.com",
    acceptLanguage: process.env.ALEXA_MCP_ACCEPT_LANGUAGE || "en-US",
    proxyLanguage: process.env.ALEXA_MCP_PROXY_LANGUAGE || "en_US",
    proxyOwnIp: process.env.ALEXA_MCP_PROXY_IP ?? "127.0.0.1",
    proxyPort: Number(process.env.ALEXA_MCP_PROXY_PORT ?? 3456),
    proxyListenBind: process.env.ALEXA_MCP_PROXY_BIND ?? "0.0.0.0",
    cookieRefreshIntervalMs: Number(
      process.env.ALEXA_MCP_REFRESH_MS ?? 4 * 24 * 60 * 60 * 1000, // 4 days
    ),
    usePushConnection: (process.env.ALEXA_MCP_WS_MQTT ?? "false") === "true",
    // `||`, not `??`: compose passes an unset variable through as "".
    deviceAppName: process.env.ALEXA_MCP_DEVICE_NAME || "alexa-mcp",
    logger: undefined,
  };
}

/**
 * The app name to hand the libraries. A token keeps the name it was registered
 * under, so its refreshes match that registration; the configured name only
 * applies to a new login. (alexa-cookie2's own default, "ioBroker Alexa2", is
 * why an unnamed login shows up in Amazon as "<first name>'s ioBroker Alexa2".)
 */
export function registrationName(cfg: Pick<AlexaConfig, "deviceAppName">, stored?: CookieData | null): string {
  const name = stored?.deviceAppName;
  return typeof name === "string" && name.trim() ? name : cfg.deviceAppName;
}

/**
 * True for the errors that mean the stored login is gone and only a fresh
 * one-time login (the proxy login) will fix it: no token file, or Amazon
 * refusing the token and the automatic cookie renewal failing too.
 */
export function needsRelogin(message: string): boolean {
  return /No Alexa auth found|re-login needed|Cookie invalid|Renew unsuccessful|401 Unauthorized|No former registration data|please open http|login to amazon/i.test(
    message,
  );
}

/**
 * Stops a client's refresh timer and any login proxy the library started.
 * After a failed refresh alexa-cookie2 falls back to its proxy login and
 * starts listening on ALEXA_MCP_PROXY_PORT inside whatever process asked; in
 * the server nobody can reach it (the login has its own container).
 */
export function stopClient(alexa: AlexaRemote): void {
  const a = alexa as unknown as { stop?: () => void; stopProxyServer?: (cb?: () => void) => void };
  try {
    a.stop?.();
    a.stopProxyServer?.();
  } catch {
    // best effort
  }
}

/** Detects the "Please open http://…" login prompt from alexa-cookie2. */
function isProxyPrompt(err: Error): boolean {
  return /please open|login to amazon/i.test(err.message ?? "");
}

function extractUrl(err: Error): string | undefined {
  return (err.message ?? "").match(/https?:\/\/\S+/)?.[0]?.replace(/\.$/, "");
}

export interface InitResult {
  alexa: AlexaRemote;
  /** true if loaded from a persisted token (no interactive login needed). */
  fromStoredToken: boolean;
}

/**
 * Initializes alexa-remote2 and resolves once the init callback fires without
 * an error (i.e. after a successful login or token reload).
 *
 * @param interactive  When false and no token exists -> reject instead of
 *                     starting a proxy (the MCP server must never pop a login
 *                     prompt; it should fail loudly and tell the user to run
 *                     the one-time login, LOGIN_COMMAND).
 */
export function initAlexa(
  cfg: AlexaConfig = defaultConfig(),
  interactive = false,
): Promise<InitResult> {
  const stored = loadAuth();

  if (!stored && !interactive) {
    return Promise.reject(
      new Error(
        `No Alexa auth found (${AUTH_PATH}). Run the one-time login first.`,
      ),
    );
  }

  const alexa = new AlexaRemote();

  // Write the token back on every refresh/login.
  // The 'cookie' event fires on the first login AND on every 4-day refresh
  // (setCookie() emits it). cookieData is the complete formerRegistrationData
  // object (refreshToken, macDms, deviceSerial, …).
  alexa.on("cookie", () => {
    const data = (alexa as unknown as { cookieData?: CookieData }).cookieData;
    if (data && typeof data === "object" && Object.keys(data).length > 0) {
      try {
        saveAuth(data);
        (cfg.logger ?? (() => {}))("[alexa] Token updated and persisted.");
      } catch (err) {
        // Thrown inside the library's event; never let it take the client down.
        (cfg.logger ?? console.error)(`[alexa] Could not save the token to ${AUTH_PATH} (${(err as Error).name}).`);
      }
    }
  });

  return new Promise<InitResult>((resolvePromise, reject) => {
    // NOTE: alexa-remote2 has NO 'ready' event. Success is signalled by the
    // init callback firing WITHOUT an error. That callback is also called AGAIN
    // on every automatic refresh (default every 4 days) — hence the settled
    // guard (resolve the promise only once).
    let settled = false;

    alexa.init(
      {
        // Replay the persisted registration (no login needed).
        // setCookie() accepts the full object as `cookie`.
        cookie: stored as any,
        formerRegistrationData: stored as any,
        proxyOnly: true,
        proxyOwnIp: cfg.proxyOwnIp,
        proxyPort: cfg.proxyPort,
        proxyListenBind: cfg.proxyListenBind,
        proxyLogLevel: "warn",
        bluetooth: false,
        notifications: false,
        // Never hand the libraries a raw logger: they log the token file and
        // cookie values. Lines that might carry credentials are dropped.
        logger: cfg.logger && redactingLogger(cfg.logger),
        amazonPage: cfg.amazonPage,
        acceptLanguage: cfg.acceptLanguage,
        amazonPageProxyLanguage: cfg.proxyLanguage,
        deviceAppName: registrationName(cfg, stored),
        usePushConnection: cfg.usePushConnection,
        cookieRefreshInterval: cfg.cookieRefreshIntervalMs,
      } as any,
      (err?: Error) => {
        if (settled) {
          // Re-fired by the refresh timer: just log; the promise is long resolved.
          if (err && !interactive && isProxyPrompt(err)) {
            // The refresh failed (Amazon refused the token, or could not be
            // reached: the library treats both alike) and the library fell
            // back to a proxy login nobody can reach here. Close it. The next
            // call starts over from the token file; the login watch tells a
            // refused login from an outage before it alerts.
            (alexa as unknown as { stopProxyServer?: () => void }).stopProxyServer?.();
            (cfg.logger ?? console.error)(
              "[alexa] Cookie refresh failed: Amazon refused the stored login or could not be reached.",
            );
          } else if (err) {
            (cfg.logger ?? console.error)(`[alexa] refresh error: ${err.message}`);
          }
          return;
        }
        // alexa-cookie2 calls this callback TWICE: first with the
        // "Please open http://…" prompt (once the proxy is listening), then
        // again with the real result AFTER the user logs in. During an
        // interactive login do NOT treat the prompt as a failure — keep waiting
        // for the second callback (the proxy server keeps the event loop alive).
        if (err && interactive && isProxyPrompt(err)) {
          (cfg.logger ?? console.error)(
            `\n>>> Open this in your browser now:\n>>> ${extractUrl(err) ?? err.message}\n`,
          );
          return;
        }
        settled = true;
        if (err) {
          // This client is abandoned: stop its timer and any proxy it started,
          // or every retry would leave another one behind.
          if (!interactive) stopClient(alexa);
          if (!interactive && isProxyPrompt(err)) {
            reject(new Error("Alexa token expired/invalid — re-login needed."));
          } else {
            reject(err);
          }
          return;
        }
        resolvePromise({ alexa, fromStoredToken: !!stored });
      },
    );
  });
}
