/**
 * Cloudflare Access sign-in: JWT verification. Routing is tested end to end in auth.test.ts.
 * Tokens are signed with a throwaway RSA key; the JWKS fetch is injected.
 * Run: npm test
 */
import { before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { accessIdentity, verifyAccessJwt, type Jwks } from "../src/access";
import type { Env } from "../src/env";

const TEAM = "team.cloudflareaccess.com";
const AUD = "aud-tag-123";
const NOW = 1_800_000_000;

let signer: CryptoKey;
let otherSigner: CryptoKey;
let jwks: Jwks;
const fetchJwks = async () => jwks;

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
const enc = (obj: unknown) => b64url(new TextEncoder().encode(JSON.stringify(obj)));

async function keyPair(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
}

async function sign(claims: Record<string, unknown>, key = signer): Promise<string> {
  const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
  const body = enc({ iss: `https://${TEAM}`, aud: [AUD], email: "owner@example.com", exp: NOW + 600, iat: NOW, ...claims });
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(new Uint8Array(sig))}`;
}

const opts = { teamDomain: TEAM, aud: AUD, now: NOW, fetchJwks };
const prodEnv = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD } as Env;
const req = (url: string, token?: string) =>
  new Request(url, { headers: token ? { "Cf-Access-Jwt-Assertion": token } : {} });

before(async () => {
  const kp = await keyPair();
  signer = kp.privateKey;
  otherSigner = (await keyPair()).privateKey;
  const pub = (await crypto.subtle.exportKey("jwk", kp.publicKey)) as JsonWebKey;
  jwks = { keys: [{ ...pub, kid: "k1" }] };
});

describe("verifyAccessJwt", () => {
  test("accepts a valid token and returns the email", async () => {
    const r = await verifyAccessJwt(await sign({}), opts);
    assert.equal(r?.actor, "owner@example.com");
    assert.equal(r?.claims.iss, `https://${TEAM}`, "returns the verified claims for client labels");
  });

  test("rejects a token for another Access app", async () => {
    assert.equal(await verifyAccessJwt(await sign({ aud: ["someone-else"] }), opts), null);
  });

  test("rejects an expired token", async () => {
    assert.equal(await verifyAccessJwt(await sign({ exp: NOW - 1 }), opts), null);
  });

  test("rejects a token from another team", async () => {
    assert.equal(await verifyAccessJwt(await sign({ iss: "https://evil.cloudflareaccess.com" }), opts), null);
  });

  test("rejects a token signed by a key not in the JWKS", async () => {
    assert.equal(await verifyAccessJwt(await sign({}, otherSigner), opts), null);
  });

  test("refetches the keys once when a token uses a key id it hasn't seen (Access rotated keys)", async () => {
    const forced: boolean[] = [];
    const stale: Jwks = { keys: [{ ...jwks.keys[0], kid: "old" }] };
    const rotating = async (_team: string, force?: boolean) => (forced.push(!!force), force ? jwks : stale);
    const r = await verifyAccessJwt(await sign({}), { ...opts, fetchJwks: rotating });
    assert.equal(r?.actor, "owner@example.com");
    assert.deepEqual(forced, [false, true]);
  });

  test("rejects garbage", async () => {
    assert.equal(await verifyAccessJwt("not.a.jwt", opts), null);
  });
});

describe("accessIdentity", () => {
  test("returns the signed-in email when the Access token is valid", async () => {
    const id = await accessIdentity(req("https://boxbook.example.com/mcp", await sign({})), prodEnv, { now: NOW, fetchJwks });
    assert.equal((id as { actor: string }).actor, "owner@example.com");
  });

  test("identifies a service token by its client ID", async () => {
    const token = await sign({ email: undefined, sub: "", common_name: "abc123.access" });
    const id = await accessIdentity(req("https://boxbook.example.com/mcp", token), prodEnv, { now: NOW, fetchJwks });
    assert.equal((id as { actor: string }).actor, "service:abc123.access");
  });

  test("refuses a token with neither an email nor a service token ID", async () => {
    const id = await accessIdentity(req("https://boxbook.example.com/mcp", await sign({ email: undefined })), prodEnv, { now: NOW, fetchJwks });
    assert.ok(id instanceof Response);
    assert.equal(id.status, 403);
  });

  test("refuses a request with no Access token", async () => {
    const id = await accessIdentity(req("https://boxbook.example.com/mcp"), prodEnv, { now: NOW, fetchJwks });
    assert.ok(id instanceof Response);
    assert.equal(id.status, 403);
  });

  test("refuses a request with an invalid Access token", async () => {
    const id = await accessIdentity(req("https://boxbook.example.com/mcp", await sign({}, otherSigner)), prodEnv, { now: NOW, fetchJwks });
    assert.ok(id instanceof Response);
    assert.equal(id.status, 403);
  });

  test("lets localhost through when Access is not configured (wrangler dev)", async () => {
    const id = await accessIdentity(req("http://localhost:8787/mcp"), { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" } as Env);
    assert.equal((id as { actor: string }).actor, "dev@localhost");
  });

  test("fails closed on a public host when Access is not configured", async () => {
    for (const env of [{ ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" }, { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: "" }]) {
      const id = await accessIdentity(req("https://boxbook.example.com/mcp"), env as Env);
      assert.ok(id instanceof Response);
      assert.equal(id.status, 503);
    }
  });
});
