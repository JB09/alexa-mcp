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
    try {
      identityGate = createIdentityGate(gateCfg);
    } catch (err: any) {
      log(`[alexa-mcp] ${err.message}`);
      process.exit(1);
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
    const shutdown = () => {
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
