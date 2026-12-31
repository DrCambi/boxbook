/**
 * `mailman login` end to end, without the network: a fake Cloudflare Access (metadata, registration,
 * token, revocation) in front of the real Worker handler and a local D1, and a temp config folder.
 * Run: npm test
 */
import { after, afterEach, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import worker from "../src/index";
import { parseEnvFile } from "../src/mailman";
import { listenerHandler, runLogin, runRotate } from "../scripts/mailman-login";
import { NotRestricted, authHeaders, mailCall } from "../scripts/mail-client";
import { mailbox } from "../scripts/codex-mailbox";
import { loginPath, readLogin } from "../scripts/login-file";
import { BASE, accessEnv } from "./helpers";

const ALEX = "alex@example.com";
let t: Awaited<ReturnType<typeof accessEnv>>;
let root: string;
let cfg: string;
let folder: string;
let savedCfg: string | undefined;
let access: ReturnType<typeof fakeAccess>;
let lines: string[];
let spawned: string[];
let clock: Date;

before(async () => {
  t = await accessEnv("login-command");
  await t.env.DB.batch([
    t.env.DB.prepare("UPDATE workspaces SET slug = 'alex', name = 'Alex', owner_email = ?1 WHERE slug = 'main'").bind(ALEX),
    t.env.DB.prepare("INSERT INTO workspace_emails (email, workspace) VALUES (?1, 'alex')").bind(ALEX),
  ]);
});
after(async () => t?.dispose());

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "boxbook-logincmd-"));
  cfg = join(root, "config");
  folder = join(root, "acme-website");
  mkdirSync(cfg);
  mkdirSync(folder);
  savedCfg = process.env.BOXBOOK_CONFIG_DIR;
  process.env.BOXBOOK_CONFIG_DIR = cfg;
  access = fakeAccess();
  lines = [];
  spawned = [];
  clock = new Date("2026-12-10T12:00:00Z");
  await t.env.DB.prepare("DELETE FROM agents WHERE workspace = 'alex'").run();
});
afterEach(() => {
  if (savedCfg === undefined) delete process.env.BOXBOOK_CONFIG_DIR;
  else process.env.BOXBOOK_CONFIG_DIR = savedCfg;
  rmSync(root, { recursive: true, force: true });
});

/** Cloudflare Access as the login command sees it. `mcp` replaces the Worker (an old deployment). */
function fakeAccess(mcp?: (req: Request) => Promise<Response>) {
  const s = { mcp, failMcp: null as null | ((headers: Headers) => boolean), revokeOk: true, mcpCalls: 0, clients: new Map<string, { redirect: string; name: string }>(), tokens: new Map<string, string>(), verifiers: [] as string[], n: 0, registrations: 0, revoked: [] as string[], code: "co:de1" };
  const fetch_ = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const body = String(init?.body ?? "");
    if (url === `${BASE}/.well-known/oauth-authorization-server`) {
      return Response.json({ authorization_endpoint: "https://team.example.com/authz", token_endpoint: "https://team.example.com/token", registration_endpoint: "https://team.example.com/register", revocation_endpoint: "https://team.example.com/revoke" });
    }
    if (url === "https://team.example.com/register") {
      const reg = JSON.parse(body) as { client_name: string; redirect_uris: string[]; token_endpoint_auth_method: string };
      assert.equal(reg.token_endpoint_auth_method, "none");
      const id = `client-${++s.registrations}`;
      s.clients.set(id, { redirect: reg.redirect_uris[0], name: reg.client_name });
      return Response.json({ client_id: id }, { status: 201 });
    }
    if (url === "https://team.example.com/token") {
      const f = Object.fromEntries(new URLSearchParams(body));
      const client = s.clients.get(f.client_id);
      if (f.grant_type === "refresh_token" && client && /^rt-secret-/.test(f.refresh_token ?? "")) {
        const at = `at-secret-${++s.n}`;
        s.tokens.set(at, f.client_id);
        return Response.json({ access_token: at, refresh_token: `rt-secret-${s.n}`, expires_in: 900 });
      }
      if (f.grant_type !== "authorization_code" || !client || f.code !== s.code || f.redirect_uri !== client.redirect || !f.code_verifier) return Response.json({ error: "invalid_grant" }, { status: 400 });
      s.verifiers.push(f.code_verifier);
      const at = `at-secret-${++s.n}`;
      s.tokens.set(at, f.client_id);
      return Response.json({ access_token: at, refresh_token: `rt-secret-${s.n}`, expires_in: 900, token_type: "bearer" });
    }
    if (url === "https://team.example.com/revoke") {
      const f = Object.fromEntries(new URLSearchParams(body));
      if (!s.revokeOk) return new Response("no", { status: 500 });
      s.revoked.push(f.token);
      s.tokens.clear();
      return new Response(null, { status: 200 });
    }
    if (url.startsWith(`${BASE}/mcp`)) {
      const headers = new Headers(init?.headers as HeadersInit);
      const client = s.clients.get(s.tokens.get(headers.get("authorization")?.replace(/^Bearer /, "") ?? "") ?? "");
      if (!client) return new Response("Unauthorized", { status: 401 });
      s.mcpCalls++;
      if (s.failMcp?.(headers)) throw new TypeError("fetch failed");
      headers.delete("authorization"); // Access keeps the sign-in's token to itself
      headers.set("Cf-Access-Jwt-Assertion", await t.jwt(ALEX, { client_id: "c", client_redirect_uri: client.redirect }));
      const req = new Request(url, { method: init?.method, headers, body: init?.body });
      return s.mcp ? s.mcp(req) : worker.fetch(req, t.env);
    }
    throw new Error(`unexpected request to ${url}`);
  }) as typeof fetch;
  return { fetch: fetch_, s };
}

const run = (argv: string[], env: Record<string, string | undefined> = {}) =>
  runLogin(argv, { env, out: (l) => lines.push(l), fetch: access.fetch, spawnListener: (slug) => spawned.push(slug), now: () => clock, checkout: "/opt/boxbook" });
const output = () => lines.join("\n");
const start = async (extra: string[] = []) => {
  assert.equal(await run(["--dir", folder, "--url", BASE, ...extra]), 0, output());
  const link = /https:\/\/team\.example\.com\/authz\?\S+/.exec(output())?.[0];
  assert.ok(link, output());
  return new URL(link).searchParams;
};
const envFile = (slug = "acme-website") => join(cfg, `mailman-${slug}.env`);
const mode = (path: string) => statSync(path).mode & 0o777;
const card = async (slug: string) => t.env.DB.prepare("SELECT name, kind, place FROM agents WHERE workspace = 'alex' AND slug = ?1").bind(slug).first<{ name: string; kind: string; place: string }>();
const noSecrets = () => {
  assert.doesNotMatch(output(), /bba_|at-secret|rt-secret/);
  for (const v of access.s.verifiers) assert.equal(output().includes(v), false);
};

describe("login", () => {
  test("Codex setup persists its runner through finish and reuses its key without Claude configuration", async () => {
    const q = await start(["--runner", "codex"]);
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]), 0, output());
    const path = join(cfg, "codex-acme-website.env");
    assert.equal(mode(path), 0o600);
    const first = parseEnvFile(readFileSync(path, "utf8"));
    assert.match(first.BOXBOOK_AGENT_KEY, /^bba_/);
    assert.equal((await card("acme-website"))?.kind, "codex");
    assert.equal(await run(["--dir", folder, "--runner", "codex"]), 0, output());
    assert.equal(parseEnvFile(readFileSync(path, "utf8")).BOXBOOK_AGENT_KEY, first.BOXBOOK_AGENT_KEY);
    assert.equal(existsSync(envFile()), false);
    assert.equal(existsSync(join(folder, ".mcp.json")), false);
    await t.env.DB.prepare(`INSERT INTO mail (workspace, id, message_id, thread_id, to_agent, from_agent, subject, body, created_at)
      VALUES ('alex', 'msg_copy', 'msg_one', 'msg_one', 'acme-website', 'owner', 'Example', 'Hello', ?1)`).bind(clock.toISOString()).run();
    const box = mailbox("acme-website", (env, args) => mailCall(env, args, { fetch: access.fetch, now: () => clock }));
    const inbox = await box.poll();
    assert.ok(inbox && inbox !== "changed");
    assert.equal(inbox.unread, 1);
    assert.match(await box.inspect("peek"), /^1 unread/);
    assert.match(await box.inspect("open"), /<mail [^>]*>.*Hello.*<\/mail>/s);
    assert.deepEqual(await box.poll(), { unread: 0, headers: [] });
    noSecrets();
  });

  test("returns at once with the link and what to do with it", async () => {
    const q = await start();
    assert.equal(q.get("redirect_uri"), `${BASE}/mailman-login/acme-website`);
    assert.equal(q.get("resource"), `${BASE}/mcp`);
    assert.equal(q.get("code_challenge_method"), "S256");
    assert.match(q.get("state")!, /^[0-9a-f]{32}\.\d{4,5}$/);
    assert.deepEqual([...access.s.clients.values()], [{ redirect: `${BASE}/mailman-login/acme-website`, name: "Boxbook mailman: acme-website" }]);
    assert.match(output(), /Give this link to your user\./);
    assert.match(output(), /If the page they end on shows a line to copy, ask them to paste it, then run `npm --prefix \/opt\/boxbook run mailman -- login --slug acme-website --finish '<line>'`/);
    assert.match(output(), /Otherwise run `npm --prefix \/opt\/boxbook run mailman -- login --slug acme-website --finish` to check\./);
    const pending = join(cfg, "mailman-acme-website.pending.json");
    assert.equal(mode(pending), 0o600);
    assert.equal(output().includes(JSON.parse(readFileSync(pending, "utf8")).verifier), false);
    assert.deepEqual(spawned, ["acme-website"]);
    assert.equal(existsSync(loginPath("acme-website")), false);
  });

  test("--finish with the pasted line sets everything up and prints no secret", async () => {
    const q = await start(["--name", "Acme website"]);
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]), 0, output());
    assert.equal(mode(loginPath("acme-website")), 0o600);
    assert.equal(readLogin("acme-website")?.url, BASE);
    assert.equal(mode(envFile()), 0o600);
    const env = parseEnvFile(readFileSync(envFile(), "utf8"));
    assert.equal(env.BOXBOOK_URL, BASE);
    assert.match(env.BOXBOOK_AGENT_KEY, /^bba_/);
    assert.equal(env.BOXBOOK_AGENT_DIR, folder);
    const mcp = JSON.parse(readFileSync(join(folder, ".mcp.json"), "utf8"));
    assert.deepEqual(mcp.mcpServers["boxbook-mail"], { command: "/opt/boxbook/node_modules/.bin/tsx", args: ["/opt/boxbook/scripts/mailman.ts"], env: { MAILMAN_ENV_FILE: envFile(), MCP_PROTOCOL_NEGOTIATION: "legacy" } });
    assert.deepEqual(await card("acme-website"), { name: "Acme website", kind: "claude-code", place: folder });
    assert.equal(existsSync(join(cfg, "mailman-acme-website.pending.json")), false);
    assert.match(output(), /claude --dangerously-load-development-channels server:boxbook-mail/);
    noSecrets();
  });

  test("--finish with no line says where things stand", async () => {
    assert.equal(await run(["--slug", "acme-website", "--finish"]), 1);
    assert.match(output(), /No sign-in is waiting/);
    const q = await start();
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish"]), 0);
    assert.match(output(), /still waiting/i);
    clock = new Date("2026-12-10T12:16:00Z");
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish"]), 1);
    assert.match(output(), /the link lapsed, run login again/i);
    assert.equal(existsSync(join(cfg, "mailman-acme-website.pending.json")), false);
    assert.ok(q.get("state"));
  });

  test("a line from another link changes nothing", async () => {
    await start();
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish", `other.8976:${access.s.code}`]), 1);
    assert.match(output(), /doesn't match/);
    assert.equal(existsSync(loginPath("acme-website")), false);
    assert.equal(existsSync(envFile()), false);
  });

  test("a code Access refuses changes nothing", async () => {
    const q = await start();
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:wrong`]), 1);
    assert.match(output(), /refused/);
    assert.equal(existsSync(loginPath("acme-website")), false);
  });

  test("the listener finishes the same way, and --finish then reports it", async () => {
    const q = await start();
    const handle = listenerHandler("acme-website", { env: {}, out: () => {}, fetch: access.fetch, now: () => clock, checkout: "/opt/boxbook" });
    const pre = await handle({ method: "OPTIONS", path: "/boxbook-mailman/callback", body: "" });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers["access-control-allow-origin"], BASE);
    assert.equal(pre.headers["access-control-allow-private-network"], "true");
    assert.match(pre.headers["access-control-allow-headers"], /content-type/i);
    assert.equal((await handle({ method: "POST", path: "/boxbook-mailman/callback", body: JSON.stringify({ code: access.s.code, state: "other.8976" }) })).status, 400);
    assert.equal((await handle({ method: "POST", path: "/elsewhere", body: "{}" })).status, 404);
    assert.equal((await handle({ method: "POST", path: "/boxbook-mailman/callback", body: "not json" })).status, 400);
    const done = await handle({ method: "POST", path: "/boxbook-mailman/callback", body: JSON.stringify({ code: access.s.code, state: q.get("state") }) });
    assert.equal(done.status, 204);
    assert.equal(done.finished, true);
    assert.ok(readLogin("acme-website"));
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish"]), 0);
    assert.match(output(), /Signed in/);
    assert.match(output(), /claude --dangerously-load-development-channels server:boxbook-mail/);
    noSecrets();
  });

  test("a second login with a working sign-in and key asks nothing of the owner", async () => {
    const q = await start();
    await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]);
    const key = parseEnvFile(readFileSync(envFile(), "utf8")).BOXBOOK_AGENT_KEY;
    const moved = join(root, "moved");
    mkdirSync(moved);
    lines = [];
    spawned = [];
    assert.equal(await run(["--dir", moved, "--slug", "acme-website"]), 0, output());
    assert.doesNotMatch(output(), /team\.example\.com/);
    assert.equal(access.s.registrations, 1);
    assert.deepEqual(spawned, []);
    assert.equal(parseEnvFile(readFileSync(envFile(), "utf8")).BOXBOOK_AGENT_KEY, key);
    assert.equal((await card("acme-website"))?.place, moved);
    assert.ok(existsSync(join(moved, ".mcp.json")));
    noSecrets();
  });

  test("an address that is taken, with no working key here, stops with what to do", async () => {
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at) VALUES ('agt_taken', 'alex', 'acme-website', 'Acme', 'claude-code', 'h', '2026-10-01T00:00:00Z')").run();
    writeFileSync(envFile(), "BOXBOOK_AGENT_KEY=bba_stale_key_from_before\nMAILMAN_WAKE=off\n", { mode: 0o600 });
    const q = await start();
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]), 1);
    assert.match(output(), /already registered/);
    assert.match(output(), /\/settings/);
    assert.match(output(), /--slug/);
    assert.equal(readFileSync(envFile(), "utf8"), "BOXBOOK_AGENT_KEY=bba_stale_key_from_before\nMAILMAN_WAKE=off\n");
    noSecrets();
  });

  test("a Boxbook that doesn't restrict the sign-in: the token is revoked and nothing is kept", async () => {
    access = fakeAccess(async (req) => {
      const rpc = (await req.json()) as { id?: number; method: string };
      if (rpc.id === undefined) return new Response(null, { status: 202 });
      const result = rpc.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "old", version: "0" } } : { content: [{ type: "text", text: "You're in Alex's Boxbook" }] };
      return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
    });
    const q = await start();
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]), 1);
    assert.match(output(), /doesn't restrict mailman sign-ins/);
    assert.deepEqual(access.s.revoked, ["rt-secret-1"]);
    assert.equal(existsSync(loginPath("acme-website")), false);
    assert.equal(existsSync(envFile()), false);
    assert.equal(existsSync(join(folder, ".mcp.json")), false);
    noSecrets();
  });

  test("the folder comes from --dir, else where npm was started (INIT_CWD), never the working directory", async () => {
    assert.equal(await run(["--url", BASE], { INIT_CWD: folder }), 0, output());
    const state = new URL(/https:\/\/team\.example\.com\/authz\?\S+/.exec(output())![0]).searchParams.get("state");
    assert.equal(await run(["--slug", "acme-website", "--finish", `${state}:${access.s.code}`], { INIT_CWD: "/somewhere/else" }), 0, output());
    assert.ok(existsSync(join(folder, ".mcp.json")));
    assert.equal(existsSync(join(process.cwd(), ".mcp.json")), false);
    lines = [];
    assert.equal(await run(["--url", BASE], {}), 1);
    assert.match(output(), /--dir/);
  });

  test("a folder name that can't be an address asks for --slug; a bad --slug is refused", async () => {
    const x = join(root, "x");
    mkdirSync(x);
    assert.equal(await run(["--dir", x, "--url", BASE]), 1);
    assert.match(output(), /--slug/);
    assert.equal(await run(["--dir", folder, "--url", BASE, "--slug", "Owner"]), 1);
    assert.equal(await run(["--dir", folder, "--url", BASE, "--slug", "owner"]), 1);
    assert.equal(await run(["--dir", join(root, "missing"), "--url", BASE]), 1);
    assert.equal(access.s.registrations, 0);
  });

  test("an .mcp.json that isn't JSON is left alone and named", async () => {
    writeFileSync(join(folder, ".mcp.json"), "{ not json");
    const q = await start();
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]), 1);
    assert.match(output(), /\.mcp\.json/);
    assert.equal(readFileSync(join(folder, ".mcp.json"), "utf8"), "{ not json");
    assert.ok(readLogin("acme-website"));
    assert.match(parseEnvFile(readFileSync(envFile(), "utf8")).BOXBOOK_AGENT_KEY, /^bba_/);
  });

  test("an env file with a service token is kept, and the output says the mailman still uses it", async () => {
    writeFileSync(envFile(), "CF_ACCESS_CLIENT_ID=id.access\nCF_ACCESS_CLIENT_SECRET=shh\n", { mode: 0o600 });
    const q = await start();
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]), 0, output());
    assert.match(readFileSync(envFile(), "utf8"), /^CF_ACCESS_CLIENT_ID=id\.access\nCF_ACCESS_CLIENT_SECRET=shh\n/);
    assert.match(output(), /service token/);
    assert.doesNotMatch(output(), /shh/);
  });

  const oldBoxbook = async (req: Request) => {
    const rpc = (await req.json()) as { id?: number; method: string };
    if (rpc.id === undefined) return new Response(null, { status: 202 });
    const result = rpc.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "old", version: "0" } } : { content: [{ type: "text", text: "0 unread" }] };
    return Response.json({ jsonrpc: "2.0", id: rpc.id, result });
  };
  const signedIn = async () => {
    const q = await start();
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]), 0, output());
    lines = [];
    const f = parseEnvFile(readFileSync(envFile(), "utf8"));
    return { BOXBOOK_URL: f.BOXBOOK_URL, BOXBOOK_AGENT_KEY: f.BOXBOOK_AGENT_KEY, slug: "acme-website" };
  };

  test("the mailman's calls go through the sign-in, and every new token is checked before it carries mail", async () => {
    const env = await signedIn();
    const o = { fetch: access.fetch, now: () => clock };
    assert.match(await mailCall(env, { action: "peek" }, o), /^0 unread/);
    const h = await authHeaders(env, o);
    assert.match(h.authorization, /^Bearer at-secret-/);
    assert.equal(h["X-Boxbook-Agent-Key"], env.BOXBOOK_AGENT_KEY);
    // The same Boxbook is replaced by a build that doesn't know mailman sign-ins. The token in hand was checked...
    access.s.mcp = oldBoxbook;
    assert.match(await mailCall(env, { action: "peek" }, o), /^0 unread/);
    // ...but after the next refresh the new token is checked again, and refused.
    clock = new Date("2026-12-10T12:20:00Z");
    await assert.rejects(mailCall(env, { action: "peek" }, o), NotRestricted);
    await assert.rejects(mailCall(env, { action: "peek" }, o), NotRestricted);
  });

  test("the sign-in's token is never sent to a different Boxbook than it was made for", async () => {
    const env = await signedIn();
    const h = await authHeaders({ ...env, BOXBOOK_URL: "https://elsewhere.example.com" }, { fetch: access.fetch, now: () => clock });
    assert.equal(h.authorization, `Bearer ${env.BOXBOOK_AGENT_KEY}`);
    assert.equal(h["X-Boxbook-Agent-Key"], undefined);
  });

  test("a passing failure while checking the saved key stops, and doesn't say to reset a good key", async () => {
    const env = await signedIn();
    access.s.failMcp = (headers) => headers.has("x-boxbook-agent-key");
    assert.equal(await run(["--dir", folder, "--slug", "acme-website"]), 1);
    assert.match(output(), /try again/i);
    assert.doesNotMatch(output(), /already registered|reset/);
    assert.equal(parseEnvFile(readFileSync(envFile(), "utf8")).BOXBOOK_AGENT_KEY, env.BOXBOOK_AGENT_KEY);
    noSecrets();
  });

  test("--finish with the line after the listener already finished reports the listener's result", async () => {
    const q = await start();
    const handle = listenerHandler("acme-website", { env: {}, out: () => {}, fetch: access.fetch, now: () => clock, checkout: "/opt/boxbook" });
    await handle({ method: "POST", path: "/boxbook-mailman/callback", body: JSON.stringify({ code: access.s.code, state: q.get("state") }) });
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]), 0);
    assert.match(output(), /claude --dangerously-load-development-channels server:boxbook-mail/);
  });

  test("a revocation Access didn't confirm is not reported as done", async () => {
    access = fakeAccess(oldBoxbook);
    access.s.revokeOk = false;
    const q = await start();
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]), 1);
    assert.doesNotMatch(output(), /was revoked/);
    assert.match(output(), /couldn't be revoked/);
    assert.equal(existsSync(loginPath("acme-website")), false);
  });

  test("the state never looks like an option, and the printed commands quote a path with spaces", async () => {
    lines = [];
    assert.equal(await runLogin(["--dir", folder, "--url", BASE], { env: {}, out: (l) => lines.push(l), fetch: access.fetch, spawnListener: () => {}, now: () => clock, checkout: "/opt/box book" }), 0);
    assert.match(new URL(/https:\/\/team\.example\.com\/authz\?\S+/.exec(output())![0]).searchParams.get("state")!, /^[0-9a-f]{32}\.\d{4,5}$/);
    assert.match(output(), /npm --prefix '\/opt\/box book' run mailman -- login --slug acme-website --finish/);
  });

  test("--logout revokes the sign-in and removes its file", async () => {
    const q = await start();
    await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]);
    lines = [];
    assert.equal(await run(["--slug", "acme-website", "--logout"]), 0);
    assert.deepEqual(access.s.revoked, ["rt-secret-1"]);
    assert.equal(existsSync(loginPath("acme-website")), false);
    assert.ok(existsSync(envFile()), "the agent key stays");
  });
});

describe("rotate", () => {
  const rotate = (argv: string[], env: Record<string, string | undefined> = {}) => runRotate(argv, { env, out: (l) => lines.push(l), fetch: access.fetch, now: () => clock });
  const saved = (path = envFile()) => parseEnvFile(readFileSync(path, "utf8")).BOXBOOK_AGENT_KEY;
  const me = (key: string) => mailCall({ BOXBOOK_URL: BASE, BOXBOOK_AGENT_KEY: key, slug: "acme-website" }, { action: "me" }, { fetch: access.fetch, now: () => clock });
  const setUp = async (extra: string[] = []) => {
    const q = await start(extra);
    assert.equal(await run(["--slug", "acme-website", "--finish", `${q.get("state")}:${access.s.code}`]), 0, output());
    lines = [];
  };

  test("saves the new key in the agent's file without printing it, and keeps the file's other lines", async () => {
    await setUp();
    writeFileSync(envFile(), `# mine\n${readFileSync(envFile(), "utf8")}MAILMAN_WAKE=off\n`);
    const before = readFileSync(envFile(), "utf8");
    const old = saved();
    assert.equal(await rotate(["--slug", "acme-website"]), 0, output());
    const fresh = saved();
    assert.match(fresh, /^bba_/);
    assert.notEqual(fresh, old);
    assert.equal(readFileSync(envFile(), "utf8"), before.replace(old, fresh));
    assert.equal(mode(envFile()), 0o600);
    assert.match(await me(fresh), /\[acme-website\]/);
    await assert.rejects(me(old));
    assert.ok(output().includes(envFile()));
    assert.equal(existsSync(`${envFile()}.lock`), false);
    noSecrets();
  });

  test("a Codex mailbox: --runner codex, and its watcher goes on with the new key", async () => {
    await setUp(["--runner", "codex"]);
    const path = join(cfg, "codex-acme-website.env");
    const old = saved(path);
    const box = mailbox("acme-website", (env, args) => mailCall(env, args, { fetch: access.fetch, now: () => clock }));
    assert.equal(await rotate(["--slug", "acme-website", "--runner", "codex"]), 0, output());
    assert.notEqual(saved(path), old);
    assert.deepEqual(await box.poll(), { unread: 0, headers: [] });
    assert.equal(mailbox("acme-website").binding, box.binding, "a pin made before the rotation still fits");
    assert.equal(await rotate(["--slug", "acme-website", "--runner", "codex"]), 0, output());
    assert.equal(mailbox("acme-website").binding, box.binding, "and after a second one");
    assert.deepEqual(await box.poll(), { unread: 0, headers: [] });
    noSecrets();
    // A key that came any other way may be another workspace's agent: same address, Boxbook and folder.
    writeFileSync(path, readFileSync(path, "utf8").replace(saved(path), "bba_from_another_workspace"));
    assert.notEqual(mailbox("acme-website").binding, box.binding);
    await assert.rejects(box.poll(), /binding changed/);
  });

  test("without --slug it is the file the mailman itself would read", async () => {
    await setUp();
    const old = saved();
    assert.equal(await rotate([], { MAILMAN_ENV_FILE: envFile() }), 0, output());
    assert.notEqual(saved(), old);
  });

  test("no answer: the file is left alone and it says to run it again; a refused key names the owner's way out", async () => {
    await setUp();
    const before = readFileSync(envFile(), "utf8");
    access.s.failMcp = (h) => h.has("x-boxbook-agent-key");
    assert.equal(await rotate(["--slug", "acme-website"]), 1);
    assert.match(output(), /No answer.*Run this again/s);
    assert.equal(readFileSync(envFile(), "utf8"), before);
    access.s.failMcp = null;
    await t.env.DB.prepare("UPDATE agents SET key_hash = 'other' WHERE slug = 'acme-website'").run();
    lines = [];
    assert.equal(await rotate(["--slug", "acme-website"]), 1);
    assert.match(output(), /Reset key/);
    assert.match(output(), /\/settings/);
    assert.equal(readFileSync(envFile(), "utf8"), before);
    noSecrets();
  });

  /** Holds Boxbook's answer to the first call that contains `what`, after the Worker has carried it out. */
  const hold = (what: string) => {
    let arrived!: () => void, release!: () => void;
    const reached = new Promise<void>((ok) => (arrived = ok));
    const gate = new Promise<void>((ok) => (release = ok));
    access.s.mcp = async (req) => {
      const body = await req.clone().text();
      const res = await worker.fetch(req, t.env);
      if (body.includes(what)) {
        arrived();
        await gate;
      }
      return res;
    };
    return { reached, release };
  };

  test("a login running at the same moment never puts the old key back", async () => {
    await setUp();
    const old = saved();
    const { reached, release } = hold('"action":"me"');
    const login = run(["--dir", folder, "--slug", "acme-website"]);
    await reached;
    const rotated = rotate(["--slug", "acme-website"]);
    await Promise.race([rotated, new Promise((ok) => setTimeout(ok, 1000))]);
    release();
    assert.deepEqual(await Promise.all([login, rotated]), [0, 0], output());
    assert.notEqual(saved(), old);
    assert.match(await me(saved()), /\[acme-website\]/);
  });

  test("an env file that changes while they wait for Boxbook (a lock that went stale) is not overwritten", async () => {
    await setUp();
    let held = hold('"action":"me"');
    const login = run(["--dir", folder, "--slug", "acme-website"]);
    await held.reached;
    const edited = readFileSync(envFile(), "utf8").replace(saved(), "bba_put_there_by_someone_else");
    const good = readFileSync(envFile(), "utf8");
    writeFileSync(envFile(), edited);
    held.release();
    assert.equal(await login, 1, output());
    assert.equal(readFileSync(envFile(), "utf8"), edited);

    writeFileSync(envFile(), good);
    held = hold('"action":"rotate"');
    let rotated = rotate(["--slug", "acme-website"]);
    await held.reached;
    writeFileSync(envFile(), `${good}MAILMAN_WAKE=off\n`); // another line: kept
    held.release();
    assert.equal(await rotated, 0, output());
    assert.match(readFileSync(envFile(), "utf8"), /MAILMAN_WAKE=off/);
    assert.match(await me(saved()), /\[acme-website\]/);

    held = hold('"action":"rotate"');
    rotated = rotate(["--slug", "acme-website"]);
    await held.reached;
    writeFileSync(envFile(), edited); // another key: not ours to replace
    held.release();
    lines = [];
    assert.equal(await rotated, 1);
    assert.match(output(), /couldn't be saved.*Reset key/);
    assert.equal(readFileSync(envFile(), "utf8"), edited);
    noSecrets();
  });

  test("an empty --slug or --runner never falls through to the default file", async () => {
    await setUp();
    const before = readFileSync(envFile(), "utf8");
    for (const argv of [["--slug", ""], ["--slug="], ["--runner", ""], ["--slug", "acme-website", "--runner="]]) {
      assert.equal(await rotate(argv, { MAILMAN_ENV_FILE: envFile() }), 1, argv.join(" "));
    }
    assert.equal(readFileSync(envFile(), "utf8"), before);
    assert.match(await me(saved()), /\[acme-website\]/);
  });

  test("a missing file, a file without a key and an unknown option change nothing", async () => {
    assert.equal(await rotate(["--slug", "acme-website"]), 1);
    assert.match(output(), /mailman-acme-website\.env/);
    writeFileSync(envFile(), `BOXBOOK_URL=${BASE}\n`);
    assert.equal(await rotate(["--slug", "acme-website"]), 1);
    assert.equal(await rotate(["--slug", "acme-website", "--finish"]), 1);
    assert.equal(await rotate(["--slug", "../x"]), 1);
    assert.equal(readFileSync(envFile(), "utf8"), `BOXBOOK_URL=${BASE}\n`);
    assert.equal(access.s.mcpCalls, 0);
  });
});
