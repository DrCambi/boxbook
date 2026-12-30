/**
 * API tokens for headless callers (the smoke test, Hermes): `bbk_` + 32 random bytes, bound to one
 * workspace. Only the SHA-256 is stored; scripts/admin.ts creates, lists and revokes them.
 */
export const TOKEN_PREFIX = "bbk_";

export function newApiToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return TOKEN_PREFIX + btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Agent keys: `bba_` + 32 random bytes, one per agent identity. Only the SHA-256 is stored. */
export const AGENT_KEY_PREFIX = "bba_";

export function newAgentKey(): string {
  return AGENT_KEY_PREFIX + newApiToken().slice(TOKEN_PREFIX.length);
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The owner key is a phrase a person picks, so it's stored stretched and salted, not as a plain
 * SHA-256: `pbkdf2-sha256$<rounds>$<salt>$<hash>` (base64url). 100,000 rounds is the most the
 * Workers runtime's PBKDF2 accepts. The rounds are in the string, so they can change later.
 */
const OWNER_KEY_ROUNDS = 100_000;
const OWNER_KEY_SCHEME = "pbkdf2-sha256";

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const unb64url = (s: string) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

async function stretch(key: string, salt: Uint8Array, rounds: number): Promise<Uint8Array> {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), "PBKDF2", false, ["deriveBits"]);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations: rounds }, material, 256));
}

/** Same length always, and no early exit: the time taken says nothing about where two values differ. */
function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ (b[i] ?? 0);
  return diff === 0;
}

export async function hashOwnerKey(key: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return [OWNER_KEY_SCHEME, OWNER_KEY_ROUNDS, b64url(salt), b64url(await stretch(key, salt, OWNER_KEY_ROUNDS))].join("$");
}

/** `legacy`: the stored value is a plain SHA-256 from before the stretch; the caller replaces it once the key proves right. */
export async function verifyOwnerKey(key: string, stored: string): Promise<{ ok: boolean; legacy: boolean }> {
  if (/^[0-9a-f]{64}$/.test(stored)) {
    const enc = new TextEncoder();
    return { ok: sameBytes(enc.encode(await hashToken(key)), enc.encode(stored)), legacy: true };
  }
  const [scheme, rounds, salt, hash, ...rest] = stored.split("$");
  const n = Number(rounds);
  if (scheme !== OWNER_KEY_SCHEME || rest.length || !salt || !hash || !Number.isInteger(n) || n < 1000 || n > 10_000_000) return { ok: false, legacy: false };
  try {
    return { ok: sameBytes(await stretch(key, unb64url(salt), n), unb64url(hash)), legacy: false };
  } catch {
    return { ok: false, legacy: false }; // not base64, or more rounds than this runtime allows
  }
}

/** Wrong owner keys in a row before it locks. */
export const OWNER_KEY_TRIES = 5;

/** Locked from the 5th miss in a row: 1 minute, doubling with each further miss, an hour at most. Null when it isn't locked. */
export function ownerKeyLockedUntil(m: { fails: number; last: string | null }): Date | null {
  if (m.fails < OWNER_KEY_TRIES || !m.last) return null;
  const minutes = Math.min(60, 2 ** Math.min(m.fails - OWNER_KEY_TRIES, 10));
  return new Date(Date.parse(m.last) + minutes * 60_000);
}

/** "365d" -> ms. Days only: tokens are long-lived, and an unclear unit is worse than none. */
export function parseExpiry(s: string): number {
  const m = s.trim().match(/^(\d{1,4})d$/);
  if (!m || Number(m[1]) < 1) throw new Error(`Can't read --expires "${s}". Use days, e.g. 365d, or --no-expiry.`);
  return Number(m[1]) * 86_400_000;
}

/** The longest a temporary agent may ask to live. */
export const AGENT_MAX_LIFETIME_MS = 30 * 86_400_000;
export const AGENT_LIFETIME_HELP = "Pass `expires_in` as hours, days or weeks, e.g. 24h, 7d or 2w: one hour at least, 30 days at most.";

/** A temporary agent's lifetime, "24h" / "7d" / "2w" -> ms; null when it isn't one of those or is out of range. */
export function agentLifetime(s: string): number | null {
  const m = s.trim().match(/^(\d{1,3})(h|d|w)$/);
  if (!m) return null;
  const ms = Number(m[1]) * { h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 }[m[2] as "h" | "d" | "w"];
  return ms >= 3_600_000 && ms <= AGENT_MAX_LIFETIME_MS ? ms : null;
}

export const DEFAULT_EXPIRY = "365d";
