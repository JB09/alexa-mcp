/**
 * Streamable HTTP transport (stateless), for running behind Pomerium.
 *
 *   POST /mcp     MCP over Streamable HTTP. Stateless: no Mcp-Session-Id is
 *                 issued or checked, so a client that sends a new one on every
 *                 request (claude.ai's connector does, SEP-2567) just works.
 *   GET  /mcp     405 (no standalone SSE stream in stateless mode)
 *   GET  /healthz liveness only: no guard, no gate, no Alexa call
 *
 * Every POST gets its own McpServer + transport (the SDK refuses to reuse a
 * stateless transport); they all share the one module-level alexa-remote2
 * client in index.ts, so there is exactly one Amazon session and one token
 * refresh timer no matter how many requests arrive.
 *
 * No auth of its own beyond the optional Pomerium assertion check
 * (pomerium.ts): Pomerium's MCP mode owns the Authorization header.
 */
import { createServer as createNodeServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { IdentityCheck } from "./pomerium.js";

export interface HttpAppOptions {
  /** Builds a fresh, fully registered McpServer (one per request). */
  createServer: () => McpServer;
  /** Host allowlist for /mcp. Empty = guard off. `name:*` allows any port. */
  allowedHosts?: string[];
  /** Origin allowlist; defaults to https://<each allowed host>. No Origin header always passes. */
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

/** Builds (but does not start) the HTTP server. */
export function createHttpApp(opts: HttpAppOptions): Server {
  const log = opts.log ?? ((m: string) => console.error(m));
  const allowedHosts = opts.allowedHosts ?? [];
  const allowedOrigins = opts.allowedOrigins?.length
    ? opts.allowedOrigins
    : allowedHosts.map((h) => `https://${h}`);
  const identityGate = opts.identityGate ?? (async () => ({ ok: true }) as IdentityCheck);

  return createNodeServer(async (req, res) => {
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

    if (req.method !== "POST") {
      return sendJsonRpcError(res, 405, "Method not allowed.", { Allow: "POST" });
    }

    const server = opts.createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err: any) {
      log(`[http] Error handling /mcp request: ${err?.message ?? err}`);
      if (!res.headersSent) sendJsonRpcError(res, 500, "Internal server error");
    }
  });
}
