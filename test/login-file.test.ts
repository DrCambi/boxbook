/** The sign-in file: who may refresh it, when, and what an answer means. Fake fetch, a temp config folder. Run: npm test */
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SignInEnded, accessToken, loginPath, readLogin, revokeLogin, saveLogin, writePrivate } from "../scripts/login-file";

const URL_ = "https://boxbook.example.com";
const NOW = new Date("2026-12-10T12:00:00Z");
const now = () => NOW;
let dir: string;
let saved: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "boxbook-login-"));
  saved = process.env.BOXBOOK_CONFIG_DIR;
  process.env.BOXBOOK_CONFIG_DIR = dir;
});
afterEach(() => {
  if (saved === undefined) delete process.env.BOXBOOK_CONFIG_DIR;
  else process.env.BOXBOOK_CONFIG_DIR = saved;
  rmSync(dir, { recursive: true, force: true });
});

const put = (left: number) => saveLogin("acme-website", { url: URL_, client_id: "c1" }, { access_token: "a1", refresh_token: "r1", expires_in: left }, NOW);

/** A fake Access: metadata, then whatever `answers` says for each token call. */
function access(answers: Array<() => Response | Promise<Response>>) {
  const calls: Array<{ url: string; body: string }> = [];
  const fetch_ = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${URL_}/.well-known/oauth-authorization-server`) return Response.json({ token_endpoint: "https://team.example.com/token", revocation_endpoint: "https://team.example.com/revoke" });
    calls.push({ url, body: String(init?.body ?? "") });
    const next = answers.shift();
    if (!next) throw new Error("unexpected call");
    return next();
  }) as typeof fetch;
  return { fetch: fetch_, calls };
}
const fresh = (n: number) => () => Response.json({ access_token: `a${n}`, refresh_token: `r${n}`, expires_in: 900 });

describe("the sign-in file", () => {
  test("a private file, written whole", () => {
    writePrivate(join(dir, "x.json"), "{}");
    assert.equal(statSync(join(dir, "x.json")).mode & 0o777, 0o600);
    put(900);
    assert.equal(statSync(loginPath("acme-website")).mode & 0o777, 0o600);
    assert.equal(readLogin("acme-website")?.expires_at, "2026-12-10T12:15:00.000Z");
  });
  test("a save that fails leaves no second copy of the secret behind", () => {
    const folder = join(process.env.BOXBOOK_CONFIG_DIR!, "taken");
    mkdirSync(join(folder, "agent.env"), { recursive: true }); // a folder where the file should go: the rename fails
    assert.throws(() => writePrivate(join(folder, "agent.env"), "secret"));
    assert.deepEqual(readdirSync(folder), ["agent.env"]);
  });
  test("a token with time left is used as it is", async () => {
    put(900);
    const a = access([]);
    assert.equal(await accessToken("acme-website", { fetch: a.fetch, now }), "a1");
    assert.equal(a.calls.length, 0);
  });
  test("an expiring one is refreshed, and the new refresh token is on disk before it is used", async () => {
    put(30);
    const a = access([fresh(2)]);
    assert.equal(await accessToken("acme-website", { fetch: a.fetch, now }), "a2");
    assert.equal(a.calls.length, 1);
    assert.equal(a.calls[0].url, "https://team.example.com/token");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(a.calls[0].body)), { grant_type: "refresh_token", refresh_token: "r1", client_id: "c1" });
    const on = readLogin("acme-website")!;
    assert.equal(on.refresh_token, "r2");
    assert.equal(on.expires_at, "2026-12-10T12:15:00.000Z");
    assert.equal(statSync(loginPath("acme-website")).mode & 0o777, 0o600);
    assert.equal(existsSync(`${loginPath("acme-website")}.lock`), false);
  });
  test("two at once refresh once", async () => {
    put(30);
    const a = access([async () => { await new Promise((r) => setTimeout(r, 150)); return fresh(2)(); }]);
    const both = await Promise.all([accessToken("acme-website", { fetch: a.fetch, now }), accessToken("acme-website", { fetch: a.fetch, now })]);
    assert.deepEqual(both, ["a2", "a2"]);
    assert.equal(a.calls.length, 1);
  });
  test("a refresh that keeps the old refresh token keeps it on disk", async () => {
    put(30);
    const a = access([() => Response.json({ access_token: "a2", expires_in: 900 })]);
    assert.equal(await accessToken("acme-website", { fetch: a.fetch, now }), "a2");
    assert.equal(readLogin("acme-website")!.refresh_token, "r1");
  });
  test("one failure is retried; two leave the file alone for the next poll", async () => {
    put(30);
    const a = access([() => new Response("down", { status: 500 }), fresh(2)]);
    assert.equal(await accessToken("acme-website", { fetch: a.fetch, now }), "a2");
    put(30);
    const b = access([() => { throw new TypeError("fetch failed"); }, () => { throw new TypeError("fetch failed"); }]);
    await assert.rejects(accessToken("acme-website", { fetch: b.fetch, now }), (e: Error) => !(e instanceof SignInEnded) && /try again/.test(e.message));
    assert.equal(readLogin("acme-website")!.refresh_token, "r1");
    assert.equal(existsSync(`${loginPath("acme-website")}.lock`), false);
  });
  test("invalid_grant, or no file, means the sign-in ended", async () => {
    put(30);
    const a = access([() => Response.json({ error: "invalid_grant" }, { status: 400 })]);
    await assert.rejects(accessToken("acme-website", { fetch: a.fetch, now }), SignInEnded);
    assert.ok(readLogin("acme-website"), "the file is kept so the waker can see when it changes");
    await assert.rejects(accessToken("acme-nobody", { fetch: a.fetch, now }), SignInEnded);
  });
  test("a lock left by a dead process is taken over after 30 seconds", async () => {
    put(30);
    const lock = `${loginPath("acme-website")}.lock`;
    writeFileSync(lock, "");
    const old = new Date(Date.now() - 31_000);
    utimesSync(lock, old, old);
    const a = access([fresh(2)]);
    assert.equal(await accessToken("acme-website", { fetch: a.fetch, now }), "a2");
  });
  test("an error never carries a token", async () => {
    put(30);
    const a = access([() => Response.json({ error: "server_error", refresh_token: "r1" }, { status: 500 }), () => new Response("r1 a1", { status: 502 })]);
    await assert.rejects(accessToken("acme-website", { fetch: a.fetch, now }), (e: Error) => !/r1|a1/.test(e.message));
  });
  test("logout revokes the refresh token and removes the file", async () => {
    put(900);
    const a = access([() => new Response(null, { status: 200 })]);
    await revokeLogin("acme-website", { fetch: a.fetch });
    assert.equal(a.calls[0].url, "https://team.example.com/revoke");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(a.calls[0].body)), { token: "r1", client_id: "c1" });
    assert.equal(existsSync(loginPath("acme-website")), false);
  });
});
