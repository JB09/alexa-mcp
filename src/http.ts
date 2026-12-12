/**
 * Streamable HTTP transport (stateless), for running behind Pomerium.
 *
 *   POST /mcp     MCP over Streamable HTTP, served by the SDK's createMcpHandler:
 *                 2026-07-28 clients (no initialize, per-request _meta envelope)
 *                 and 2025-era clients (initialize, then calls) on one endpoint.
 *                 Stateless either way: no Mcp-Session-Id is issued or checked,
 *                 so a client that sends a new one on every request (claude.ai's
 *                 connector does, SEP-2567) just works.
 *   GET  /mcp     405 for 2025-era session streams (answered by the SDK)
 *   GET  /healthz liveness only: no guard, no gate, no Alexa call
 *
 * The SDK builds a fresh McpServer from createServer() for each request; they
 * all share the one module-level alexa-remote2 client in index.ts, so there is
 * exactly one Amazon session and one token refresh timer no matter how many
 * requests arrive.
 *
 * createMcpHandler checks no Host, Origin or token itself, so the DNS-rebinding
 * guard and the optional Pomerium assertion check (pomerium.ts) run here, in
 * front of it. Nothing else authenticates: Pomerium's MCP mode owns the
 * Authorization header.
 */
import { createServer as createNodeServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, type McpServer } from "@modelcontextprotocol/server";
import type { IdentityCheck } from "./pomerium.js";

export interface HttpAppOptions {
  /** Builds a fresh, fully registered McpServer (the SDK calls it once per request). */
  createServer: () => McpServer;
  /** Host allowlist for /mcp. Empty = guard off. `name:*` allows any port. */
  allowedHosts?: string[];
  /** Origin allowlist; defaults to https://<each allowed host>. Applies on its own too. No Origin header always passes. */
  allowedOrigins?: string[];
  /** Pomerium assertion check; defaults to allow-all. */
  identityGate?: (headers: IncomingMessage["headers"]) => Promise<IdentityCheck>;
  log?: (msg: string) => void;
}

export function parseList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

/**
 * Literal match (case-insensitive), plus `name:*` for any port — the same rule
 * as the Python MCP SDK's guard in the owner's other servers. A bare `name`
 * does NOT match a Host that carries a port.
 */
export function matchesAllowlist(value: string, allowed: string[]): boolean {
  const v = value.toLowerCase();
  return allowed.some((entry) => {
    const a = entry.toLowerCase();
    if (a === v) return true;
    return a.endsWith(":*") && v.startsWith(a.slice(0, -1));
  });
}

function sendText(res: ServerResponse, status: number, body: string, extra: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", ...extra }).end(body);
}

function sendJsonRpcError(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}) {
  res
    .writeHead(status, { "Content-Type": "application/json", ...extra })
    .end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
}

/** The HTTP server plus the MCP handler behind it (close both on shutdown). */
export interface HttpApp {
  server: Server;
  close: () => Promise<void>;
}

/** Builds (but does not start) the HTTP server. */
export function createHttpApp(opts: HttpAppOptions): HttpApp {
  const log = opts.log ?? ((m: string) => console.error(m));
  const allowedHosts = opts.allowedHosts ?? [];
  const allowedOrigins = opts.allowedOrigins?.length
    ? opts.allowedOrigins
    : allowedHosts.map((h) => `https://${h}`);
  const identityGate = opts.identityGate ?? (async () => ({ ok: true }) as IdentityCheck);

  // Reports both server faults and requests the SDK refused (bad headers, wrong
  // media type); the client already got the matching 4xx/5xx.
  const onerror = (err: Error) => log(`[http] /mcp: ${err?.message ?? err}`);
  // Default legacy: 'stateless' keeps 2025-era clients working next to 2026-07-28 ones.
  const mcp = createMcpHandler(() => opts.createServer(), { onerror, logger: sdkLogger(log) });
  const handle = toNodeHandler(mcp, { onerror });

  const server = createNodeServer(async (req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;

    if (path === "/healthz") {
      if (req.method === "GET" || req.method === "HEAD") return sendText(res, 200, "ok");
      return sendText(res, 405, "Method not allowed.", { Allow: "GET, HEAD" });
    }
    if (path !== "/mcp" && path !== "/mcp/") return sendText(res, 404, "Not found.");

    // DNS-rebinding guard. This is the Host the container RECEIVES, which
    // behind Pomerium is usually the upstream (alexa-mcp:8080), not the
    // public route name. /healthz is deliberately outside it.
    if (allowedHosts.length) {
      const host = req.headers.host ?? "";
      if (!matchesAllowlist(host, allowedHosts)) {
        log(`[http] Rejected /mcp request: Invalid Host header ${JSON.stringify(host)} (421).`);
        return sendText(res, 421, "Invalid Host header");
      }
    }
    // Checked on its own: MCP_ALLOWED_ORIGINS alone (no host list) still applies.
    if (allowedOrigins.length) {
      const origin = req.headers.origin;
      if (origin && !matchesAllowlist(origin, allowedOrigins)) {
        log(`[http] Rejected /mcp request: Invalid Origin header ${JSON.stringify(origin)} (403).`);
        return sendText(res, 403, "Invalid Origin header");
      }
    }

    const identity = await identityGate(req.headers);
    if (!identity.ok) {
      log(`[http] Rejected /mcp request: ${identity.reason}.`);
      return sendText(res, identity.status, identity.body);
    }

    try {
      await handle(req, res);
    } catch (err: any) {
      onerror(err);
      if (!res.headersSent) sendJsonRpcError(res, 500, "Internal server error");
    }
  });

  return { server, close: () => mcp.close() };
}

/**
 * Routes the SDK's warnings to our stderr log (debug is dropped). Only the
 * first argument, the message, is kept: never the extra arguments, which can
 * carry request material, so nothing token-like reaches a log.
 */
function sdkLogger(log: (m: string) => void) {
  return { warn: (msg: unknown) => log(`[mcp] ${String(msg)}`) };
}
