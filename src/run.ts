/**
 * Transport startup, called from index.ts when it is the process entrypoint:
 *
 *   ALEXA_MCP_TRANSPORT=stdio (default)  one server on stdin/stdout
 *   ALEXA_MCP_TRANSPORT=http             stateless Streamable HTTP on BIND:PORT/mcp,
 *                                        meant to sit behind Pomerium (see README)
 *
 * Takes createServer as an argument (rather than importing index.ts) so there
 * is no import cycle. Logs go to stderr in both modes (stdout is the protocol
 * channel for stdio).
 */
import type { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createHttpApp, parseList } from "./http.js";
import { createIdentityGate, pomeriumConfigFromEnv } from "./pomerium.js";
import { amazonReachable, probeLogin, resetAlexa } from "./session.js";
import { AUTH_PATH } from "./store.js";
import { startLoginWatch, type LoginWatch } from "./watchdog.js";

const RELOGIN_HINT =
  "On the NUC run: ALEXA_MCP_PROXY_IP=<NUC LAN IP> docker compose run --rm --service-ports alexa-mcp-auth " +
  "- then open http://<NUC LAN IP>:3456/ in a browser on your network (not one with the Alexa app). " +
  "The server picks the new login up by itself.";

/** ALEXA_MCP_LOGIN_CHECK_MS: 0 = off, otherwise 1 min .. ~24 days (setInterval's limit). */
export function loginCheckMs(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 60 * 60 * 1000;
  const n = Number(value);
  if (n === 0) return 0;
  if (!Number.isSafeInteger(n) || n < 60_000 || n > 2_147_483_647) {
    throw new Error(`ALEXA_MCP_LOGIN_CHECK_MS must be 0 (off) or 60000..2147483647 ms, got ${JSON.stringify(value)}`);
  }
  return n;
}

/** ALEXA_MCP_ALERT_WEBHOOK: an http(s) URL or empty. The value itself is never logged. */
export function alertWebhook(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v) return undefined;
  let url: URL;
  try {
    url = new URL(v);
  } catch {
    throw new Error("ALEXA_MCP_ALERT_WEBHOOK is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("ALEXA_MCP_ALERT_WEBHOOK must be an http:// or https:// URL.");
  }
  return v;
}

export async function run(createServer: () => McpServer, allowWrite: boolean): Promise<void> {
  const log = (msg: string) => console.error(msg);
  const writeNote = `write=${allowWrite ? "ON" : "off"}`;
  const transportName = (process.env.ALEXA_MCP_TRANSPORT ?? "stdio").trim().toLowerCase();

  if (transportName === "http") {
    const port = Number(process.env.PORT ?? 8080);
    // Loopback by default so a bare `npm start` never exposes an unauthenticated
    // server; the container image sets BIND=0.0.0.0 (it publishes no host port).
    const bind = process.env.BIND ?? "127.0.0.1";
    const allowedHosts = parseList(process.env.MCP_ALLOWED_HOSTS);
    const allowedOrigins = parseList(process.env.MCP_ALLOWED_ORIGINS);

    const gateCfg = pomeriumConfigFromEnv();
    let identityGate;
    let checkMs: number;
    let webhookUrl: string | undefined;
    try {
      identityGate = createIdentityGate(gateCfg);
      checkMs = loginCheckMs(process.env.ALEXA_MCP_LOGIN_CHECK_MS);
      webhookUrl = alertWebhook(process.env.ALEXA_MCP_ALERT_WEBHOOK);
    } catch (err: any) {
      log(`[alexa-mcp] ${err.message}`);
      process.exit(1);
    }

    if (allowedOrigins.length) {
      log(`[alexa-mcp] Origin check enabled — allowed origins: ${allowedOrigins.join(", ")}`);
    }
    if (allowedHosts.length) {
      log(`[alexa-mcp] DNS-rebinding guard enabled — allowed hosts: ${allowedHosts.join(", ")}`);
    } else {
      log(
        "[alexa-mcp] MCP_ALLOWED_HOSTS not set — DNS-rebinding guard DISABLED. The authorization " +
          "proxy is then the only check on the Host header. Set it to the Host the app receives " +
          "(see the proxy log; often the upstream address, e.g. alexa-mcp:8080).",
      );
    }
    log(
      gateCfg.enabled
        ? `[alexa-mcp] Pomerium identity gate ENABLED — headers: ${gateCfg.headers.join(", ")}; ` +
            `audience: ${gateCfg.audience ?? "(not checked)"}; issuer: ${gateCfg.issuer ?? "(not checked)"}`
        : "[alexa-mcp] Pomerium identity gate off (REQUIRE_POMERIUM_IDENTITY=false); the proxy is the only gate.",
    );

    const app = createHttpApp({ createServer, allowedHosts, allowedOrigins, identityGate, log });
    app.server.listen(port, bind, () => {
      log(`[alexa-mcp] HTTP listening on http://${bind}:${port}/mcp (stateless; ${writeNote}).`);
    });

    let watch: LoginWatch | undefined;
    if (checkMs > 0) {
      watch = startLoginWatch({
        probe: probeLogin,
        onLoginGone: resetAlexa,
        reachable: amazonReachable,
        intervalMs: checkMs,
        authPath: AUTH_PATH,
        webhookUrl,
        reloginHint: RELOGIN_HINT,
        log,
      });
      log(
        `[alexa-mcp] Login watch: checking the Amazon login every ${Math.round(checkMs / 60000)} min; ` +
          (webhookUrl ? "alerts go to ALEXA_MCP_ALERT_WEBHOOK." : "ALEXA_MCP_ALERT_WEBHOOK not set, so alerts are log-only."),
      );
    } else {
      log("[alexa-mcp] Login watch off (ALEXA_MCP_LOGIN_CHECK_MS=0): an expired login shows up only as tool errors.");
    }

    const shutdown = () => {
      watch?.stop();
      void app.close();
      app.server.close(() => process.exit(0));
      // An in-flight request must not hold `docker stop` until its 10s SIGKILL.
      setTimeout(() => process.exit(0), 5000).unref();
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  } else if (transportName === "stdio") {
    // One server for the connection; serves 2026-07-28 and 2025-era clients alike.
    serveStdio(() => createServer());
    log(
      `[alexa-mcp] ready (${writeNote}). ` +
        `${allowWrite ? "" : "Set ALEXA_MCP_ALLOW_WRITE=1 for trigger/delete tools."}`,
    );
  } else {
    log(`[alexa-mcp] Unknown ALEXA_MCP_TRANSPORT=${JSON.stringify(transportName)} (use stdio or http).`);
    process.exit(1);
  }
}
