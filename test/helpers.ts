/** Shared test setup: a real local D1 with every migration applied, and Access-shaped JWTs. */
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { getPlatformProxy } from "wrangler";
import type { Env } from "../src/env";

// Your own wrangler.jsonc if you have one, else the committed template (fresh clones, CI).
export const CONFIG = existsSync("wrangler.jsonc") ? "wrangler.jsonc" : "wrangler.example.jsonc";
export const BASE = "http://localhost";
export const TEAM = "team.cloudflareaccess.com";
export const AUD = "aud-test";

/** Apply migrations in order: from `from`, stopping after `upTo` (filename prefixes like "0002"). */
export async function migrate(db: D1Database, upTo?: string, from?: string) {
  for (const file of readdirSync("migrations").filter((f) => f.endsWith(".sql")).sort()) {
    if (from && file < from) continue;
    const sql = readFileSync(`migrations/${file}`, "utf8")
      .split("\n")
      .map((l) => l.replace(/--.*$/, ""))
      .join("\n");
    const stmts = sql.split(/;\s*\n/).map((s) => s.trim()).filter(Boolean);
    await db.batch(stmts.map((s) => db.prepare(s)));
    if (upTo && file.startsWith(upTo)) break;
  }
}

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const enc = (obj: unknown) => b64url(new TextEncoder().encode(JSON.stringify(obj)));

/** A throwaway Access signing key; the Worker trusts its JWKS on localhost (ACCESS_JWKS). */
export async function accessKeys() {
  const pair = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const jwks = JSON.stringify({ keys: [{ ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1", alg: "RS256" }] });
  /** An Access JWT for a person, or for a service token when `email` is null. `oauth` adds a Managed OAuth sign-in's claim. */
  const jwt = async (email: string | null, oauth?: { client_id?: string; client_redirect_uri?: string }): Promise<string> => {
    const now = Math.floor(Date.now() / 1000);
    const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
    const who = email ? { email } : { common_name: "svc.access" };
    const body = enc({ iss: `https://${TEAM}`, aud: [AUD], ...who, ...(oauth ? { oauth } : {}), exp: now + 600, iat: now });
    const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
    return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
  };
  return { jwks, jwt };
}

/** A fresh local D1 with migrations, and an env with Access configured for the test key. */
export async function accessEnv(name: string, vars: Partial<Env> = {}, upTo?: string) {
  const persist = `.wrangler/test-state-${name}`;
  rmSync(persist, { recursive: true, force: true });
  const proxy = await getPlatformProxy<Env>({ configPath: CONFIG, persist: { path: persist } });
  await migrate(proxy.env.DB, upTo);
  const keys = await accessKeys();
  const env = { ...proxy.env, PUBLIC_URL: BASE, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_JWKS: keys.jwks, ...vars } as Env;
  return { env, jwt: keys.jwt, dispose: () => proxy.dispose() };
}
