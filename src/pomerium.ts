/**
 * Optional app-layer check of Pomerium's identity assertion (defense in depth).
 *
 * Pomerium in MCP mode is the primary gate and stays REQUIRED either way. With
 * REQUIRE_POMERIUM_IDENTITY=true the app also rejects any /mcp request that
 * does not carry a Pomerium assertion JWT whose signature (ES256, against
 * Pomerium's JWKS), expiry and, when configured, audience and issuer verify.
 * That blocks anything else on the shared Docker network from reaching the
 * container directly and bypassing Pomerium.
 *
 * Same variables, defaults and behaviour as the owner's other MCP servers
 * (Parcel-API-MCP, caldav-mcp-wrapper, smtp-mcp-wrapper), so one Pomerium
 * route pattern and one .env layout fit all of them.
 *
 * The assertion is a separate header (`X-Pomerium-Assertion`); this never
 * reads `Authorization`, which belongs to Pomerium's MCP mode.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface PomeriumGateConfig {
  enabled: boolean;
  /** Lower-cased header names to read the assertion from, first match wins. */
  headers: string[];
  jwksUrl: string;
  audience?: string;
  issuer?: string;
}

const DEFAULT_HEADERS = "x-pomerium-assertion,x-pomerium-jwt-assertion";

export function pomeriumConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PomeriumGateConfig {
  return {
    enabled: (env.REQUIRE_POMERIUM_IDENTITY ?? "false").toLowerCase() === "true",
    headers: (env.POMERIUM_IDENTITY_HEADER || DEFAULT_HEADERS)
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
    jwksUrl: env.POMERIUM_JWKS_URL ?? "",
    audience: env.POMERIUM_AUDIENCE || undefined,
    issuer: env.POMERIUM_ISSUER || undefined,
  };
}

export type IdentityCheck =
  | { ok: true }
  | { ok: false; status: 401; body: string; reason: string };

/**
 * Builds the per-request check. Throws if the gate is on without a JWKS URL:
 * a security gate must not run unable to verify anything.
 */
export function createIdentityGate(
  cfg: PomeriumGateConfig,
  // Injectable for tests; defaults to a cached remote JWKS (jose refetches on
  // an unknown `kid`, so a Pomerium key rotation needs no restart).
  keySet?: JWTVerifyGetKey,
): (headers: Record<string, string | string[] | undefined>) => Promise<IdentityCheck> {
  if (!cfg.enabled) return async () => ({ ok: true });
  if (!cfg.jwksUrl && !keySet) {
    throw new Error(
      "REQUIRE_POMERIUM_IDENTITY=true but POMERIUM_JWKS_URL is not set. The gate cannot " +
        "verify assertions; refusing to start. Set POMERIUM_JWKS_URL (e.g. " +
        "https://<route-host>/.well-known/pomerium/jwks.json) and POMERIUM_AUDIENCE, or set " +
        "REQUIRE_POMERIUM_IDENTITY=false.",
    );
  }
  const jwks = keySet ?? createRemoteJWKSet(new URL(cfg.jwksUrl));

  return async (headers) => {
    let token: string | undefined;
    for (const name of cfg.headers) {
      const v = headers[name];
      const value = Array.isArray(v) ? v[0] : v;
      if (value) {
        token = value;
        break;
      }
    }
    if (!token) {
      return {
        ok: false,
        status: 401,
        body: "Missing authorization proxy identity header.",
        reason: "missing Pomerium assertion header",
      };
    }
    try {
      await jwtVerify(token, jwks, {
        algorithms: ["ES256"],
        audience: cfg.audience,
        issuer: cfg.issuer,
        requiredClaims: ["exp"],
      });
      return { ok: true };
    } catch (err: any) {
      // The reason (expired / bad signature / wrong audience), never the token.
      return {
        ok: false,
        status: 401,
        body: "Invalid authorization proxy identity.",
        reason: `invalid Pomerium assertion — ${err?.code ?? err?.name ?? "Error"}: ${err?.message ?? err}`,
      };
    }
  };
}
