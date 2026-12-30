import type { Env } from "./env";

/**
 * Cloudflare Access is in front of the whole hostname: it signs people in (Managed OAuth for MCP
 * clients like Claude, a service token for headless callers) and forwards each request with a signed
 * `Cf-Access-Jwt-Assertion`. We verify that JWT against the team's JWKS, so a misconfigured edge is
 * never silently trusted, and identity comes only from it. workers_dev=false means no bypass URL.
 */

export type Jwk = JsonWebKey & { kid?: string };
export type Jwks = { keys: Jwk[] };

export type Identity = { actor: string; claims: Record<string, unknown> };

export type VerifyOptions = {
  teamDomain: string;
  aud: string;
  now?: number; // epoch seconds; defaults to wall clock
  fetchJwks?: (teamDomain: string, force?: boolean) => Promise<Jwks>;
};

// Public signing certs, not request state. Access rotates keys rarely; 1 h keeps polls off the endpoint.
const JWKS_TTL_MS = 60 * 60 * 1000;
const jwksCache = new Map<string, { jwks: Jwks; fetchedAt: number }>();

let lastForced = 0;

/** force = the cached set lacks a key id (Access rotated keys); allowed once a minute. */
async function fetchJwksDefault(teamDomain: string, force = false): Promise<Jwks> {
  const cached = jwksCache.get(teamDomain);
  const now = Date.now();
  if (cached && (force ? now - lastForced < 60_000 : now - cached.fetchedAt < JWKS_TTL_MS)) return cached.jwks;
  if (force) lastForced = now;
  const res = await fetch(`https://${teamDomain}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`);
  const jwks = (await res.json()) as Jwks;
  jwksCache.set(teamDomain, { jwks, fetchedAt: Date.now() });
  return jwks;
}

function b64urlToBytes(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

const decodeJson = (b64: string): Record<string, unknown> => JSON.parse(new TextDecoder().decode(b64urlToBytes(b64)));

/**
 * RS256 check of an Access JWT: signature, expiry, issuer (team) and audience (this app).
 * Returns who it is for the audit log: the user's email, or `service:<client id>` for a
 * service token (those JWTs carry `common_name` and no email), plus the verified claims.
 */
export async function verifyAccessJwt(token: string, opts: VerifyOptions): Promise<Identity | null> {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [headerB64, payloadB64, sigB64] = parts as [string, string, string];
    const header = decodeJson(headerB64);
    if (header.alg !== "RS256") return null;

    const payload = decodeJson(payloadB64);
    const now = opts.now ?? Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= now) return null;
    if (typeof payload.nbf === "number" && payload.nbf > now) return null;
    if (payload.iss !== `https://${opts.teamDomain}`) return null;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(opts.aud)) return null;

    const fetchKeys = opts.fetchJwks ?? fetchJwksDefault;
    let jwk = (await fetchKeys(opts.teamDomain)).keys.find((k) => k.kid === header.kid);
    if (!jwk) jwk = (await fetchKeys(opts.teamDomain, true)).keys.find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      b64urlToBytes(sigB64),
      new TextEncoder().encode(`${headerB64}.${payloadB64}`),
    );
    if (!valid) return null;

    if (typeof payload.email === "string" && payload.email) return { actor: payload.email, claims: payload };
    if (typeof payload.common_name === "string" && payload.common_name) return { actor: `service:${payload.common_name}`, claims: payload };
    return null;
  } catch {
    return null;
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/**
 * Who is calling (Access-verified actor + claims), or a Response to send back instead.
 * Without ACCESS_TEAM_DOMAIN + ACCESS_AUD only localhost is let through (wrangler dev);
 * anywhere else that is a misconfiguration and we fail closed.
 */
export async function accessIdentity(
  request: Request,
  env: Env,
  opts: Pick<VerifyOptions, "now" | "fetchJwks"> = {},
): Promise<Identity | Response> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
    if (LOCAL_HOSTS.has(new URL(request.url).hostname)) return { actor: "dev@localhost", claims: {} };
    return new Response("Cloudflare Access is not configured for this Boxbook (ACCESS_TEAM_DOMAIN, ACCESS_AUD).", { status: 503 });
  }
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  // Tests run Access-shaped sign-ins on localhost with their own signing key.
  const testKeys = env.ACCESS_JWKS && LOCAL_HOSTS.has(new URL(request.url).hostname) ? (JSON.parse(env.ACCESS_JWKS) as Jwks) : null;
  const verified = token
    ? await verifyAccessJwt(token, { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD, ...(testKeys ? { fetchJwks: async () => testKeys } : {}), ...opts })
    : null;
  return verified ?? new Response("Forbidden", { status: 403 });
}
