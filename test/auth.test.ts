/**
 * Sign-in and routing: Cloudflare Access in front of everything, its verified JWT picks the
 * workspace, everyone uses /mcp. The Worker's own fetch handler runs against a real local D1.
 * Run: npm test
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index";
import { hashToken, newAgentKey, newApiToken } from "../src/tokens";
import { identify } from "../src/identity";
import { serveMcp } from "../src/mcp";
import { Store, getWorkspace } from "../src/store";
import { nameFromEmail, slugFromEmail } from "../src/onboarding";
import { BASE, accessEnv, migrate } from "./helpers";

const ALEX = "alex@example.com";
const SAM = "sam@example.com";
let t: Awaited<ReturnType<typeof accessEnv>>;

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };

/** A request as Access forwards it: its JWT for `email` (null = a service token, undefined = none). */
async function send(path: string, email: string | null | undefined, body: unknown = init, headers: Record<string, string> = {}, env = t.env) {
  const access: Record<string, string> = email === undefined ? {} : { "Cf-Access-Jwt-Assertion": await t.jwt(email) };
  return worker.fetch(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...access, ...headers },
      body: JSON.stringify(body),
    }),
    env,
  );
}
async function status(path: string, email: string | null | undefined, headers: Record<string, string> = {}) {
  const res = await send(path, email, init, headers);
  await res.text();
  return res.status;
}
/** Call a tool as `email` at /mcp; returns the tool's text. */
async function tool(email: string, name: string, args: Record<string, unknown> = {}, headers: Record<string, string> = {}, as: string | null = email) {
  const res = await send("/mcp", as, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }, headers);
  const raw = await res.text();
  assert.equal(res.status, 200, raw);
  const json = raw.startsWith("{") ? JSON.parse(raw) : JSON.parse(raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
  return (json.result.content as Array<{ text: string }>).map((c) => c.text).join("\n");
}
async function apiToken(workspace: string, label: string, expires_at: string | null = null) {
  const token = newApiToken();
  await t.env.DB.prepare("INSERT INTO api_tokens (id, workspace, label, token_hash, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(`tok_${label}`, workspace, label, await hashToken(token), expires_at)
    .run();
  return token;
}

before(async () => {
  t = await accessEnv("auth");
  const db = t.env.DB;
  await db.batch([
    db.prepare("UPDATE workspaces SET slug = 'alex', name = 'Alex', owner_email = ?1 WHERE slug = 'main'").bind(ALEX),
    db.prepare("INSERT INTO workspaces (slug, name, owner_email) VALUES ('sam', 'Sam', ?1)").bind(SAM),
    db.prepare("INSERT INTO workspace_emails (email, workspace) VALUES (?1, 'alex'), (?2, 'sam')").bind(ALEX, SAM),
  ]);
});
after(async () => t?.dispose());

describe("one address, the Access identity picks the workspace", () => {
  test("each person's /mcp is their own workspace", async () => {
    await tool(ALEX, "boxbook_save_box", { title: "Alex box" });
    await tool(SAM, "boxbook_save_box", { title: "Sam box" });
    const where = async (title: string) => (await t.env.DB.prepare("SELECT workspace FROM boxes WHERE title = ?1").bind(title).first<{ workspace: string }>())?.workspace;
    assert.equal(await where("Alex box"), "alex");
    assert.equal(await where("Sam box"), "sam");
    assert.doesNotMatch(await tool(SAM, "boxbook_search", { query: "alex box" }), /alex-box/);
    assert.match(await tool(ALEX, "boxbook_overview"), /^You're in Alex's Boxbook \(workspace alex, owner alex@example\.com\), signed in as alex@example\.com\./);
  });

  test("history records the signed-in email", async () => {
    const row = await t.env.DB.prepare("SELECT actor FROM events WHERE workspace = 'sam' AND entity = 'box'").first<{ actor: string }>();
    assert.equal(row?.actor, SAM);
  });

  test("no Access JWT, or one that doesn't verify, gets nothing", async () => {
    assert.equal(await status("/mcp", undefined), 403);
    assert.equal(await status("/mcp", undefined, { "Cf-Access-Jwt-Assertion": "not.a.jwt" }), 403);
  });

  test("identity never comes from headers the client can set", async () => {
    const spoof = { "Cf-Access-Authenticated-User-Email": ALEX, "X-Forwarded-Email": ALEX, "X-Email": ALEX };
    assert.equal(await status("/mcp", undefined, spoof), 403);
    // A real JWT for someone else wins over the spoofed headers.
    assert.match(await tool(SAM, "boxbook_overview", {}, spoof), /signed in as sam@example\.com/);
  });

  test("emails match case-insensitively and normalized, and the first sign-in is recorded", async () => {
    assert.match(await tool("  ALEX@Example.COM ", "boxbook_overview"), /You're in Alex's Boxbook .*signed in as alex@example\.com\./);
    const row = await t.env.DB.prepare("SELECT verified_at FROM workspace_emails WHERE email = ?1").bind(ALEX).first<{ verified_at: string | null }>();
    assert.ok(row?.verified_at, "verified_at is set by the first Access sign-in");
  });

  test("the per-workspace addresses and the old OAuth endpoints are gone", async () => {
    for (const path of ["/alex/mcp", "/sam/mcp", "/authorize", "/oauth/register", "/oauth/token", "/.well-known/oauth-authorization-server"]) {
      assert.equal(await status(path, ALEX), 404, path);
    }
  });
});

describe("history names the app and the signed-in email", () => {
  test("the app from Anthropic's connector proxy, else agent; always with the email", async () => {
    await tool(ALEX, "boxbook_task", { title: "Label check from Cowork" }, { "x-anthropic-client": "Cowork" });
    await tool(ALEX, "boxbook_task", { title: "Label check, no name" });
    const h = await tool(ALEX, "boxbook_history");
    assert.match(h, /· Cowork \(alex@example\.com\) · create task "Label check from Cowork"/);
    assert.match(h, /· agent \(alex@example\.com\) · create task "Label check, no name"/);
  });
});

describe("agent keys as bearer tokens", () => {
  test("a bba_ key picks the workspace and the user is agent:<slug>", async () => {
    const key = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at) VALUES ('agt_1', 'alex', 'acme-website', 'Acme website', 'claude-code', ?1, '2026-10-01T00:00:00Z')").bind(await hashToken(key)).run();
    const req = new Request(`${BASE}/mcp`, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": await t.jwt(null), authorization: `Bearer ${key}` } });
    const c = await identify(req, t.env);
    assert.ok(!(c instanceof Response));
    assert.equal(c.workspace.slug, "alex");
    assert.equal(c.user, "agent:acme-website");
    assert.deepEqual(c.agent, { slug: "acme-website", mailOnly: true });
  });
  test("a bba_ bearer calls boxbook_mail me over /mcp and gets its card", async () => {
    const key = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, purpose, key_hash, approved_at) VALUES ('agt_m', 'alex', 'acme-mailer', 'Acme mailer', 'hermes', 'Sends the digests', ?1, '2026-10-01T00:00:00Z')").bind(await hashToken(key)).run();
    const text = await tool("", "boxbook_mail", { action: "me" }, { authorization: `Bearer ${key}` }, null);
    assert.match(text, /\[acme-mailer\] Acme mailer · Hermes · now: available · Sends the digests/);
    // A bearer's calls count as being seen, so others don't see it as offline while it works.
    assert.ok((await t.env.DB.prepare("SELECT last_seen_at FROM agents WHERE id = 'agt_m'").first<{ last_seen_at: string | null }>())!.last_seen_at);
  });
  test("a bba_ bearer replaces its own key, and the old one opens nothing afterwards", async () => {
    const old = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at) VALUES ('agt_rotor', 'alex', 'acme-rotor', 'Acme rotor', 'bot', ?1, '2026-10-01T00:00:00Z')").bind(await hashToken(old)).run();
    const text = await tool("", "boxbook_mail", { action: "rotate" }, { authorization: `Bearer ${old}` }, null);
    const fresh = text.match(/\bbba_[A-Za-z0-9_-]+/)![0];
    assert.match(await tool("", "boxbook_mail", { action: "me" }, { authorization: `Bearer ${fresh}` }, null), /\[acme-rotor\]/);
    const c = await identify(new Request(`${BASE}/mcp`, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": await t.jwt(null), authorization: `Bearer ${old}` } }), t.env);
    assert.ok(c instanceof Response);
    assert.equal(c.status, 401);
  });
  test("an agent revoked or expired between sign-in and the call is no agent: its mailbox stays shut", async () => {
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at, revoked_at, expires_at) VALUES ('agt_late', 'alex', 'acme-late', 'Acme late', 'bot', 'h-late', '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z', NULL), ('agt_over', 'alex', 'acme-over', 'Acme over', 'bot', 'h-over', '2026-10-01T00:00:00Z', NULL, '2020-01-01T00:00:00.000Z')").run();
    const workspace = (await getWorkspace(t.env.DB, "alex"))!;
    const body = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "peek" } } };
    for (const slug of ["acme-late", "acme-over"]) {
      const req = new Request(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
      const res = await serveMcp(req, t.env, { workspace, user: `agent:${slug}`, agent: { slug, mailOnly: true }, signals: { tokenLabel: slug } });
      const raw = await res.text();
      const json = raw.startsWith("{") ? JSON.parse(raw) : JSON.parse(raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
      assert.equal(json.result.isError, true, slug);
      assert.match(json.result.content[0].text, /requires an agent key/, slug);
    }
  });
  test("a temporary agent's key works until its time and is refused after it, before any sweep", async () => {
    const key = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at, expires_at) VALUES ('agt_temp', 'alex', 'acme-temp', 'Acme temp', 'bot', ?1, '2026-10-01T00:00:00Z', ?2)")
      .bind(await hashToken(key), new Date(Date.now() + 3_600_000).toISOString()).run();
    assert.equal(await status("/mcp", null, { authorization: `Bearer ${key}` }), 200);
    await t.env.DB.prepare("UPDATE agents SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = 'agt_temp'").run();
    assert.equal(await status("/mcp", null, { authorization: `Bearer ${key}` }), 401);
  });
  test("an unknown or revoked agent key is refused", async () => {
    assert.equal(await status("/mcp", null, { authorization: `Bearer ${newAgentKey()}` }), 401);
    const key = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at, revoked_at) VALUES ('agt_r', 'alex', 'acme-old', 'Acme old', 'bot', ?1, '2026-10-01T00:00:00Z', '2026-10-02T00:00:00Z')").bind(await hashToken(key)).run();
    assert.equal(await status("/mcp", null, { authorization: `Bearer ${key}` }), 401);
  });
});

describe("mailman sign-in", () => {
  const R = `${BASE}/mailman-login/acme-login`;
  const oauth = (redirect?: string) => ({ client_id: "c1", ...(redirect === undefined ? {} : { client_redirect_uri: redirect }) });
  const req = async (path: string, claim: Parameters<typeof t.jwt>[1], headers: Record<string, string> = {}, body: unknown = init, method = "POST") =>
    new Request(`${BASE}${path}`, {
      method,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "Cf-Access-Jwt-Assertion": await t.jwt(ALEX, claim), ...headers },
      ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    });
  const who = async (claim: Parameters<typeof t.jwt>[1], headers: Record<string, string> = {}) => identify(await req("/mcp", claim, headers), t.env);
  /** A tool call through the whole Worker; returns the result's text and isError. */
  const call = async (claim: Parameters<typeof t.jwt>[1], name: string, args: Record<string, unknown>, headers: Record<string, string> = {}) => {
    const res = await worker.fetch(await req("/mcp", claim, headers, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } }), t.env);
    const raw = await res.text();
    assert.equal(res.status, 200, raw);
    const json = raw.startsWith("{") ? JSON.parse(raw) : JSON.parse(raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
    return { text: (json.result.content as Array<{ text: string }>).map((c) => c.text).join("\n"), isError: !!json.result.isError };
  };
  const agentKey = async (id: string, workspace: string, slug: string, revoked = false) => {
    const key = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at, revoked_at) VALUES (?1, ?2, ?3, ?3, 'claude-code', ?4, '2026-10-01T00:00:00Z', ?5)")
      .bind(id, workspace, slug, await hashToken(key), revoked ? "2026-10-02T00:00:00Z" : null)
      .run();
    return key;
  };

  test("no oauth claim, or a chat connector's, is a full sign-in as before", async () => {
    for (const claim of [undefined, oauth("https://claude.ai/api/mcp/auth_callback"), oauth("http://localhost:8976/x")]) {
      const c = await who(claim);
      assert.ok(!(c instanceof Response));
      assert.equal(c.user, ALEX);
      assert.equal(c.registerOnly, undefined);
      assert.equal(c.agent, undefined);
    }
  });
  test("an oauth claim without a redirect address is refused", async () => {
    for (const claim of [{}, oauth(), { client_id: "c1", client_redirect_uri: "" }]) {
      const c = await who(claim);
      assert.ok(c instanceof Response);
      assert.equal(c.status, 403);
      assert.match(await c.text(), /can't tell which app signed in/);
    }
  });
  test("another site's address is not a mailman sign-in", async () => {
    for (const redirect of ["https://evil.example.com/mailman-login/acme-login", `${BASE}.example.com/mailman-login/acme-login`, `${BASE}:8443/mailman-login/acme-login`, `${BASE}/other/mailman-login/acme-login`]) {
      const c = await who(oauth(redirect));
      assert.ok(!(c instanceof Response), redirect);
      assert.equal(c.registerOnly, undefined, redirect);
    }
  });
  test("a new workspace starts in light mode, and a change carries the app install that made it", async () => {
    const claim = { client_id: "1a2b3c4d-0000-4000-8000-000000000001", client_redirect_uri: "http://localhost:8976/x" };
    const made = await call(claim, "boxbook_save_box", { title: "Stamped box" });
    assert.equal(made.isError, false, made.text);
    const ws = await t.env.DB.prepare("SELECT w.agent_mode FROM workspaces w JOIN workspace_emails e ON e.workspace = w.slug WHERE e.email = ?1").bind(ALEX).first<{ agent_mode: string }>();
    assert.equal(ws?.agent_mode, "light");
    const ev = await t.env.DB.prepare("SELECT data FROM events WHERE entity = 'box' ORDER BY id DESC LIMIT 1").first<{ data: string }>();
    assert.equal(JSON.parse(ev!.data).app, "1a2b3c4d");
    // A browser session or service token has no OAuth client: nothing is stamped.
    await call(undefined, "boxbook_save_box", { title: "Plain box" });
    const plain = await t.env.DB.prepare("SELECT data FROM events WHERE entity = 'box' ORDER BY id DESC LIMIT 1").first<{ data: string | null }>();
    assert.doesNotMatch(plain?.data ?? "", /"app"/);
  });

  test("an address under this Boxbook's /mailman-login that isn't exactly one agent's is refused, never a full sign-in", async () => {
    for (const redirect of [`${R}/x`, `${R}/`, `${R}?a=1`, `${R}#f`, `${BASE}/mailman-login/owner`, `${BASE}/mailman-login/A`, `${BASE}/mailman-login/My.Site`, `${BASE}/mailman-login/`, `${BASE}/mailman-login`, `${BASE}/Mailman-Login/acme-login`, `${BASE}/mailman-login/acme%2Dlogin`, "not a url"]) {
      const c = await who(oauth(redirect));
      assert.ok(c instanceof Response, redirect);
      assert.equal(c.status, 403, redirect);
    }
  });
  test("the host's case and PUBLIC_URL's trailing slash don't matter", async () => {
    const c = await identify(await req("/mcp", oauth("HTTP://LOCALHOST/mailman-login/acme-login")), { ...t.env, PUBLIC_URL: `${BASE}/` });
    assert.ok(!(c instanceof Response));
    assert.equal(c.registerOnly, "acme-login");
  });
  test("without a key it can register its own address and nothing else", async () => {
    const c = await who(oauth(R));
    assert.ok(!(c instanceof Response));
    assert.equal(c.registerOnly, "acme-login");
    assert.equal(c.user, ALEX);
    assert.equal(c.signals.mailman, true);
    await tool(ALEX, "boxbook_save_box", { title: "Linden house" });
    for (const [name, args] of [
      ["boxbook_overview", {}],
      ["boxbook_search", { query: "linden" }],
      ["boxbook_mail", { action: "me" }],
      ["boxbook_mail", { action: "directory" }],
      ["boxbook_mail", { action: "send", to: "owner", subject: "s", body: "b", box: "lind" }],
      ["boxbook_mail", { action: "register", slug: "acme-other", name: "Other", kind: "claude-code" }],
    ] as const) {
      const r = await call(oauth(R), name, args);
      assert.equal(r.isError, true, name);
      assert.match(r.text, /opens only boxbook_mail/, name);
      assert.doesNotMatch(r.text, /linden/i, name);
    }
    const made = await call(oauth(R), "boxbook_mail", { action: "register", slug: "acme-login", name: "Acme login", kind: "claude-code" });
    assert.equal(made.isError, false, made.text);
    assert.match(made.text, /bba_/);
    const again = await call(oauth(R), "boxbook_mail", { action: "register", slug: "acme-login", name: "Acme login", kind: "claude-code" });
    assert.equal(again.isError, true);
    assert.match(again.text, /taken/);
    assert.doesNotMatch(again.text, /Addresses here|acme-website/);
    const ev = await t.env.DB.prepare("SELECT actor, client FROM events WHERE workspace = 'alex' AND entity = 'agent' ORDER BY id DESC").first<{ actor: string; client: string }>();
    assert.deepEqual(ev, { actor: ALEX, client: "Boxbook mailman" });
  });
  test("with its agent's key it is exactly an agent-key bearer", async () => {
    const key = await agentKey("agt_l1", "alex", "acme-keyed");
    const claim = oauth(`${BASE}/mailman-login/acme-keyed`);
    const c = await who(claim, { "x-boxbook-agent-key": key });
    assert.ok(!(c instanceof Response));
    assert.equal(c.user, "agent:acme-keyed");
    assert.deepEqual(c.agent, { slug: "acme-keyed", mailOnly: true });
    assert.equal(c.registerOnly, undefined);
    assert.match((await call(claim, "boxbook_mail", { action: "me" }, { "x-boxbook-agent-key": key })).text, /\[acme-keyed\]/);
    const over = await call(claim, "boxbook_overview", {}, { "x-boxbook-agent-key": key });
    assert.equal(over.isError, true);
    assert.match(over.text, /opens only boxbook_mail/);
    await tool(ALEX, "boxbook_save_box", { title: "Maple cottage" });
    for (const [name, args] of [["boxbook_search", { query: "maple" }], ["boxbook_get", { box: "maple" }], ["boxbook_history", {}], ["boxbook_agenda", {}], ["boxbook_mail", { action: "send", to: "owner", subject: "s", body: "b", box: "mapl" }]] as const) {
      const r = await call(claim, name, args, { "x-boxbook-agent-key": key });
      assert.doesNotMatch(r.text, /maple/i, name);
      if (name !== "boxbook_mail") assert.equal(r.isError, true, name);
    }
  });
  test("another agent's key, an unknown or revoked one, or another workspace's is refused", async () => {
    const claim = oauth(`${BASE}/mailman-login/acme-keyed`);
    const other = await agentKey("agt_l2", "alex", "acme-second");
    const revoked = await agentKey("agt_l3", "alex", "acme-gone", true);
    const foreign = await agentKey("agt_l4", "sam", "acme-keyed");
    for (const key of [other, newAgentKey(), foreign, "nonsense"]) {
      const c = await who(claim, { "x-boxbook-agent-key": key });
      assert.ok(c instanceof Response);
      assert.equal(c.status, 403);
    }
    const c = await who(oauth(`${BASE}/mailman-login/acme-gone`), { "x-boxbook-agent-key": revoked });
    assert.ok(c instanceof Response);
    assert.equal(c.status, 403);
  });
  test("an expired agent's key is refused, and its sign-in can register the address again", async () => {
    const claim = oauth(`${BASE}/mailman-login/acme-lapsed`);
    const key = await agentKey("agt_lapsed", "alex", "acme-lapsed");
    await t.env.DB.prepare("UPDATE agents SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = 'agt_lapsed'").run();
    const c = await who(claim, { "x-boxbook-agent-key": key });
    assert.ok(c instanceof Response);
    assert.equal(c.status, 403);
    const made = await call(claim, "boxbook_mail", { action: "register", slug: "acme-lapsed", name: "Acme again", kind: "claude-code" });
    assert.equal(made.isError, false, made.text);
    const fresh = made.text.match(/\bbba_[A-Za-z0-9_-]+/)![0];
    assert.match((await call(claim, "boxbook_mail", { action: "me" }, { "x-boxbook-agent-key": fresh })).text, /\[acme-lapsed\] Acme again/);
    assert.ok((await who(claim, { "x-boxbook-agent-key": key })) instanceof Response, "the old key stays dead");
  });
  test("the key header means nothing on a sign-in that isn't a mailman's", async () => {
    const key = await agentKey("agt_l5", "alex", "acme-plain");
    const c = await who(oauth("https://claude.ai/api/mcp/auth_callback"), { "x-boxbook-agent-key": key });
    assert.ok(!(c instanceof Response));
    assert.equal(c.user, ALEX);
    assert.equal(c.agent, undefined);
  });
  test("/settings and the export refuse it, with or without a key", async () => {
    const key = await agentKey("agt_l6", "alex", "acme-settings");
    const claim = oauth(`${BASE}/mailman-login/acme-settings`);
    for (const headers of [{}, { "x-boxbook-agent-key": key }] as Array<Record<string, string>>) {
      for (const path of ["/settings", "/settings/export"]) {
        const res = await worker.fetch(await req(path, claim, headers, undefined, "GET"), t.env);
        assert.equal(res.status, 403, path);
      }
    }
  });
});

describe("sign-in page", () => {
  const get = async (path: string, method = "GET", signedIn = true) =>
    worker.fetch(new Request(`${BASE}${path}`, { method, headers: signedIn ? { "Cf-Access-Jwt-Assertion": await t.jwt(ALEX) } : {} }), t.env);
  test("names the agent, renders no code, loads nothing from elsewhere", async () => {
    const res = await get("/mailman-login/acme-website?code=abcSECRET%3Adef&state=xyz.8976");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.equal(res.headers.get("referrer-policy"), "no-referrer");
    const csp = res.headers.get("content-security-policy") ?? "";
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-[A-Za-z0-9_-]{16,}'/);
    assert.match(csp, /connect-src http:\/\/127\.0\.0\.1:\*/);
    const body = await res.text();
    assert.match(body, /acme-website/);
    assert.doesNotMatch(body, /abcSECRET/);
    assert.deepEqual((body.match(/https?:\/\/[^"'\s<]+/g) ?? []).filter((u) => !u.startsWith("http://127.0.0.1")), []);
    assert.match(body, /Copy this and paste it to your agent/);
    assert.match(body, /Signed in\. Go back to your agent\./);
  });
  test("two loads get different nonces", async () => {
    const nonce = async () => /nonce-([A-Za-z0-9_-]+)/.exec((await get("/mailman-login/acme-website")).headers.get("content-security-policy") ?? "")?.[1];
    assert.notEqual(await nonce(), await nonce());
  });
  test("a bad address is 404, another method 405, no Access sign-in 403", async () => {
    for (const path of ["/mailman-login/Owner!", "/mailman-login/owner", "/mailman-login/a", "/mailman-login/acme/x", "/mailman-login/"]) assert.equal((await get(path)).status, 404, path);
    assert.equal((await get("/mailman-login/acme-website", "POST")).status, 405);
    assert.equal((await get("/mailman-login/acme-website", "GET", false)).status, 403);
  });
  test("opening the page creates no workspace", async () => {
    const count = async () => (await t.env.DB.prepare("SELECT COUNT(*) AS n FROM workspaces").first<{ n: number }>())!.n;
    const before = await count();
    const res = await worker.fetch(new Request(`${BASE}/mailman-login/acme-website`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt("newcomer@example.com") } }), t.env);
    assert.equal(res.status, 200);
    assert.equal(await count(), before);
  });
});

describe("headless callers: service token + workspace API token", () => {
  test("the API token picks its workspace", async () => {
    const hermes = await apiToken("alex", "Hermes");
    const res = await send("/mcp", null, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "boxbook_log", arguments: { box: "Alex box", body: "from hermes" } } }, { authorization: `Bearer ${hermes}` });
    assert.equal(res.status, 200);
    await res.text();
    const row = await t.env.DB.prepare("SELECT workspace, actor FROM events WHERE entity = 'note' ORDER BY id DESC").first<{ workspace: string; actor: string }>();
    assert.deepEqual({ ...row }, { workspace: "alex", actor: "token:Hermes" });
    assert.ok((await t.env.DB.prepare("SELECT last_used_at FROM api_tokens WHERE id = 'tok_Hermes'").first<{ last_used_at: string }>())?.last_used_at);
  });

  test("revoked, expired or unknown tokens are refused, and a service token alone opens nothing", async () => {
    const revoked = await apiToken("alex", "Revoked");
    await t.env.DB.prepare("UPDATE api_tokens SET revoked_at = '2026-01-01T00:00:00Z' WHERE id = 'tok_Revoked'").run();
    assert.equal(await status("/mcp", null, { authorization: `Bearer ${revoked}` }), 401);
    assert.equal(await status("/mcp", null, { authorization: `Bearer ${await apiToken("alex", "Expired", "2020-01-01T00:00:00Z")}` }), 401);
    assert.equal(await status("/mcp", null, { authorization: "Bearer bbk_not-a-real-token" }), 401);
    assert.equal(await status("/mcp", null), 403);
  });

  test("the overview warns about a token that expires within 14 days", async () => {
    await apiToken("alex", "Soon", new Date(Date.now() + 10 * 86_400_000).toISOString());
    assert.match(await tool(ALEX, "boxbook_overview"), /Warning: API token "Soon" expires .+ \(in 10 days\)/);
  });
});

describe("migration 0008: members become workspace_emails", () => {
  test("emails are normalized, and one in two workspaces keeps the one it owns", async () => {
    const m = await accessEnv("emails-migration", {}, "0007");
    try {
      const db = m.env.DB;
      await db.batch([
        db.prepare("INSERT INTO workspaces (slug, name) VALUES ('alpha', 'Alpha'), ('zeta', 'Zeta')"),
        db.prepare(
          "INSERT INTO members (workspace, email, role) VALUES ('main', ' Owner@Example.com', 'owner'), ('alpha', 'both@example.com', 'viewer'), ('zeta', 'BOTH@example.com', 'owner')",
        ),
      ]);
      await migrate(db, undefined, "0008");
      const rows = (await db.prepare("SELECT email, workspace FROM workspace_emails ORDER BY email").all<{ email: string; workspace: string }>()).results;
      assert.deepEqual(rows.map((r) => ({ ...r })), [
        { email: "both@example.com", workspace: "zeta" },
        { email: "owner@example.com", workspace: "main" },
      ]);
      await assert.rejects(db.prepare("SELECT * FROM members").all(), /no such table/);
    } finally {
      await m.dispose();
    }
  });
});

describe("first sign-in: a new email gets its own Boxbook", () => {
  const NEW = "jane.doe@example.com";

  test("the first request creates the workspace, its email, and a starter overview", async () => {
    const o = await tool(NEW, "boxbook_overview");
    assert.match(o, /^You're in Jane Doe's Boxbook \(workspace jane-doe, owner jane\.doe@example\.com\), signed in as jane\.doe@example\.com\./);
    assert.match(o, /## New Boxbook: set it up with the owner first/);
    assert.match(o, /Who they are/);
    assert.match(o, /http:\/\/localhost\/settings\. Never ask for a bot token/);
    assert.match(o, /^Messages page [^\n]*http:\/\/localhost\/messages\b[^\n]*Add Bookmark[^\n]*Add to Home Screen/m);
    assert.match(o, /^6\. Their Messages page/m);
    const ws = await t.env.DB.prepare("SELECT slug, name, owner_email, timezone FROM workspaces WHERE slug = 'jane-doe'").first();
    assert.deepEqual({ ...ws }, { slug: "jane-doe", name: "Jane Doe", owner_email: NEW, timezone: "America/New_York" });
    const email = await t.env.DB.prepare("SELECT workspace, verified_at FROM workspace_emails WHERE email = ?1").bind(NEW).first<{ workspace: string; verified_at: string }>();
    assert.equal(email?.workspace, "jane-doe");
    assert.ok(email?.verified_at);
  });

  test("the setup guide names the signed-in email and says to link other emails before using them", async () => {
    const o = await tool(NEW, "boxbook_overview");
    assert.match(o, /0\. First tell the owner: they are signed in as jane\.doe@example\.com, and this Boxbook belongs to that email\./);
    assert.match(o, /link it first at http:\/\/localhost\/settings \(Link another email\)/);
    assert.match(o, /a new email that signs in without being linked gets its own, separate Boxbook/);
    assert.ok(o.indexOf("0. First tell the owner") < o.indexOf("1. Who they are"), "before the setup questions");
    const { setupGuide } = await import("../src/onboarding");
    assert.doesNotMatch(setupGuide("http://localhost"), /signed in as|^0\./m, "a token caller has no email to name");
  });

  test("the setup guide stays until the starter overview is replaced", async () => {
    assert.match(await tool(NEW, "boxbook_overview"), /New Boxbook/);
    await tool(NEW, "boxbook_update_overview", { replace: "# Jane\nI run a bakery." });
    const o = await tool(NEW, "boxbook_overview");
    assert.doesNotMatch(o, /New Boxbook/);
    assert.match(o, /I run a bakery/);
    assert.doesNotMatch(await tool(ALEX, "boxbook_overview"), /New Boxbook/, "an existing workspace never shows it");
  });

  test("slugs are made unique, and a new workspace sees nothing of the others", async () => {
    const o = await tool("sam@other.example", "boxbook_overview");
    assert.match(o, /workspace sam-2,/);
    assert.doesNotMatch(await tool("sam@other.example", "boxbook_search", { query: "box" }), /sam-box|alex-box/);
  });

  test("concurrent first requests create exactly one workspace", async () => {
    const who = "rush@example.com";
    const texts = await Promise.all(Array.from({ length: 8 }, () => tool(who, "boxbook_overview")));
    for (const text of texts) assert.match(text, /workspace rush,/);
    const n = await t.env.DB.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE owner_email = ?1").bind(who).first<{ n: number }>();
    assert.equal(n?.n, 1);
    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE slug LIKE 'rush-%'").first<{ n: number }>())?.n, 0);
  });

  test("slugs and names from email local parts", () => {
    assert.equal(slugFromEmail("jane.doe+work@example.com"), "jane-doe");
    assert.equal(slugFromEmail("a@example.com"), "abook");
    assert.equal(slugFromEmail("mcp@example.com"), "mcp-book");
    assert.equal(slugFromEmail(`${"x".repeat(60)}@example.com`).length, 34);
    assert.equal(nameFromEmail("jane.doe+work@example.com"), "Jane Doe");
    assert.equal(nameFromEmail("bob@example.com"), "Bob");
  });
});

describe("requests per minute", () => {
  test("past MAX_REQUESTS_PER_MINUTE a workspace gets 429 with Retry-After; others are unaffected", async () => {
    const tight = { ...t.env, MAX_REQUESTS_PER_MINUTE: "3" };
    // Requests are counted per clock minute: start with enough of this one left for all four.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 5_000) await new Promise((r) => setTimeout(r, left + 50));
    const codes: number[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await send("/mcp", "busy@example.com", init, {}, tight);
      codes.push(res.status);
      if (i === 3) {
        assert.ok(Number(res.headers.get("retry-after")) > 0);
        assert.match(await res.text(), /allows 3 requests a minute \(MAX_REQUESTS_PER_MINUTE\)/);
      } else await res.text();
    }
    assert.deepEqual(codes, [200, 200, 200, 429]);
    const other = await send("/mcp", "calm@example.com", init, {}, tight);
    assert.equal(other.status, 200);
    await other.text();
  });
});

describe("sender harness end-to-end over /mcp", () => {
  const OWNER = "harness@example.com";
  const CLI_A = "a1b2c3d4-0000-4000-8000-000000000001";
  const CLI_B = "9f8e7d6c-0000-4000-8000-000000000002";

  const callOAuth = async (email: string | null, claim: { client_id: string; client_redirect_uri: string } | undefined, body: unknown, headers: Record<string, string> = {}) => {
    const res = await worker.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": await t.jwt(email, claim), "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(body),
      }),
      t.env,
    );
    const raw = await res.text();
    assert.equal(res.status, 200, raw);
    const json = raw.startsWith("{") ? JSON.parse(raw) : JSON.parse(raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
    return (json.result.content as Array<{ text: string }>).map((c) => c.text).join("\n");
  };

  test("initialize remembers clientInfo across stateless calls, stamps mail/done(result)/agent/token/mailman/bearer, updates on live nickname, and keeps peek intact", async () => {
    const antigravityClaim = { client_id: CLI_A, client_redirect_uri: "http://127.0.0.1:9123/cb" };
    const claudeClaim = { client_id: CLI_B, client_redirect_uri: "https://claude.ai/api/mcp/auth_callback" };

    // 1. initialize with Antigravity clientInfo, then stateless boxbook_log + boxbook_mail send without clientInfo.
    await worker.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": await t.jwt(OWNER, antigravityClaim), "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "Antigravity/1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "antigravity", title: "Antigravity" } } }),
      }),
      t.env,
    ).then((r) => r.text());

    await callOAuth(OWNER, antigravityClaim, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "boxbook_save_box", arguments: { title: "Harness Box" } } });
    const history = await callOAuth(OWNER, antigravityClaim, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "boxbook_history", arguments: {} } });
    assert.match(history, /· Antigravity \(harness@example\.com\) · app a1b2c3d4 · create box \[harness-box\]/);

    // Register an agent + create an API token.
    const ws = (await t.env.DB.prepare("SELECT workspace FROM workspace_emails WHERE email = ?1").bind(OWNER).first<{ workspace: string }>())!.workspace;
    const reg = await callOAuth(OWNER, antigravityClaim, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "register", slug: "review-bot", name: "Review Bot", kind: "claude-code" } } });
    const botKey = reg.match(/\bbba_[A-Za-z0-9_-]+/)![0];
    const runnerTok = await apiToken(ws, "BotRunner");

    // 2. Owner sends mail from Antigravity OAuth app -> agent opens and sees `via app a1b2c3d4 (says Antigravity)`. peek is unchanged!
    const sent1 = await callOAuth(OWNER, antigravityClaim, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "send", to: "review-bot", subject: "Spec check", body: "Look at PR 15." } } });
    const msg1 = sent1.match(/^Sent (msg_[a-z0-9]+)/)![1];
    const peekText = await callOAuth(null, undefined, { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "peek" } } }, { authorization: `Bearer ${botKey}` });
    assert.match(peekText, new RegExp(`^1 unread\\n${msg1} · from owner:harness@example\\.com · [^·]+ · thread ${msg1}$`));

    const opened1 = await callOAuth(null, undefined, { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "open" } } }, { authorization: `Bearer ${botKey}` });
    assert.match(opened1, new RegExp(`^${msg1} · from owner:harness@example\\.com \\(owner\\) · via app a1b2c3d4 \\(says Antigravity\\) · `));

    // 3. Nicknaming a1b2c3d4 live-updates how `open(all: true)` renders existing mail, and updates history format with product.
    await new Store(t.env.DB, ws, { user: OWNER, now: () => new Date() }).batch([
      new Store(t.env.DB, ws, { user: OWNER, now: () => new Date() }).setOAuthAppLabel(CLI_A, "Desktop Antigravity"),
    ]);
    const reopened1 = await callOAuth(null, undefined, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "open", all: true } } }, { authorization: `Bearer ${botKey}` });
    assert.match(reopened1, new RegExp(`^${msg1} · from owner:harness@example\\.com \\(owner\\) · via Desktop Antigravity \\(app a1b2c3d4, says Antigravity\\) · `));

    // 4. Shared claude.ai OAuth registration keeps oauth_apps hints fill-once across alternating initialize calls while keeping per-request x-anthropic-client distinct across Claude Code vs Cowork in mail & history.
    await worker.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": await t.jwt(OWNER, claudeClaim), "content-type": "application/json", accept: "application/json, text/event-stream", "x-anthropic-client": "ClaudeCode", "user-agent": "ClaudeCode/1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 81, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", title: "Claude Code" } } }),
      }),
      t.env,
    ).then((r) => r.text());
    await worker.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": await t.jwt(OWNER, claudeClaim), "content-type": "application/json", accept: "application/json, text/event-stream", "x-anthropic-client": "Cowork", "user-agent": "Cowork/2.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 82, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "cowork", title: "Cowork" } } }),
      }),
      t.env,
    ).then((r) => r.text());
    const claudeApp = await new Store(t.env.DB, ws, { user: OWNER, now: () => new Date() }).oauthApp(CLI_B);
    assert.equal(claudeApp?.client_name, "claude-code");
    assert.equal(claudeApp?.client_title, "Claude Code");
    assert.equal(claudeApp?.product, "ClaudeCode");
    assert.equal(claudeApp?.user_agent, "ClaudeCode/1.0");

    const sentCC = await callOAuth(OWNER, claudeClaim, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "send", to: "review-bot", subject: "CC", body: "From Claude Code." } } }, { "x-anthropic-client": "ClaudeCode" });
    const msgCC = sentCC.match(/^Sent (msg_[a-z0-9]+)/)![1];
    const sentCW = await callOAuth(OWNER, claudeClaim, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "send", to: "review-bot", subject: "CW", body: "From Cowork." } } }, { "x-anthropic-client": "Cowork" });
    const msgCW = sentCW.match(/^Sent (msg_[a-z0-9]+)/)![1];
    await new Store(t.env.DB, ws, { user: OWNER, now: () => new Date() }).batch([
      new Store(t.env.DB, ws, { user: OWNER, now: () => new Date() }).setOAuthAppLabel(CLI_B, "Alex's Claude"),
    ]);
    await callOAuth(OWNER, claudeClaim, { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "boxbook_task", arguments: { title: "CW nick check" } } }, { "x-anthropic-client": "Cowork" });
    const histCW = await callOAuth(OWNER, claudeClaim, { jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "boxbook_history", arguments: {} } }, { "x-anthropic-client": "Cowork" });
    assert.match(histCW, /· Cowork, Alex's Claude \(harness@example\.com\) · app 9f8e7d6c · create task "CW nick check"/);

    const openCCW = await callOAuth(null, undefined, { jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "open" } } }, { authorization: `Bearer ${botKey}` });
    assert.match(openCCW, new RegExp(`${msgCC} · from owner:harness@example\\.com \\(owner\\) · via Alex's Claude \\(app 9f8e7d6c, says Claude Code\\) · `));
    assert.match(openCCW, new RegExp(`${msgCW} · from owner:harness@example\\.com \\(owner\\) · via Alex's Claude \\(app 9f8e7d6c, says Cowork\\) · `));

    // 5. Bare bba_ bearer done(result) stamps `via agent key`; bbk_ token stamps `via token:BotRunner`; keyed mailman login stamps `via Boxbook mailman (app ...)` + `app` in events.data without creating oauth_apps row.
    await callOAuth(null, undefined, { jsonrpc: "2.0", id: 14, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "done", message: msg1, result: "Looks good." } } }, { authorization: `Bearer ${botKey}` });
    await callOAuth(null, undefined, { jsonrpc: "2.0", id: 15, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "send", to: "owner", subject: "From runner", body: "Hello", agent_key: botKey } } }, { authorization: `Bearer ${runnerTok}` });
    const mailmanClaim = { client_id: "c0ffee12-0000-4000-8000-000000000003", client_redirect_uri: `${BASE}/mailman-login/review-bot` };
    await callOAuth(OWNER, mailmanClaim, { jsonrpc: "2.0", id: 16, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "send", to: "owner", subject: "From mailman", body: "Hello mailman" } } }, { "x-boxbook-agent-key": botKey });

    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_apps WHERE workspace = ?1 AND oauth_client_id = ?2").bind(ws, mailmanClaim.client_id).first<{ n: number }>())!.n, 0);
    const mailmanEv = await t.env.DB.prepare("SELECT client, data FROM events WHERE workspace = ?1 AND action = 'send' ORDER BY id DESC LIMIT 1").bind(ws).first<{ client: string; data: string }>();
    assert.equal(mailmanEv!.client, "Review Bot [review-bot] (Claude Code)");
    assert.equal(JSON.parse(mailmanEv!.data).app, "c0ffee12");

    const ownerOpen = await callOAuth(OWNER, antigravityClaim, { jsonrpc: "2.0", id: 17, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "open" } } });
    assert.match(ownerOpen, /· from review-bot \(Claude Code\) · via agent key · .*Looks good\./s);
    assert.match(ownerOpen, /· from review-bot \(Claude Code\) · via token:BotRunner · /);
    assert.match(ownerOpen, /· from review-bot \(Claude Code\) · via Boxbook mailman \(app c0ffee12\) · /);

    // 6. Non-OAuth Access session stamps `Access sign-in` (with optional declared clientInfo), never `(NULL, NULL, NULL)` or bare `via (says ...)`.
    const sentAccessPlain = await callOAuth(OWNER, undefined, { jsonrpc: "2.0", id: 18, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "send", to: "review-bot", subject: "Browser access", body: "Plain browser" } } });
    const msgAccessPlain = sentAccessPlain.match(/^Sent (msg_[a-z0-9]+)/)![1];
    const sentAccessDeclared = await callOAuth(OWNER, undefined, { jsonrpc: "2.0", id: 19, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "send", to: "review-bot", subject: "Browser access declared", body: "Declared browser" }, _meta: { "io.modelcontextprotocol/clientInfo": { name: "claude", title: "Claude" } } } });
    const msgAccessDeclared = sentAccessDeclared.match(/^Sent (msg_[a-z0-9]+)/)![1];

    const rowPlain = await t.env.DB.prepare("SELECT from_client, from_declared, from_app FROM mail WHERE message_id = ?1").bind(msgAccessPlain).first<{ from_client: string | null; from_declared: string | null; from_app: string | null }>();
    assert.deepEqual({ ...rowPlain }, { from_client: "Access sign-in", from_declared: null, from_app: null });
    const rowDeclared = await t.env.DB.prepare("SELECT from_client, from_declared, from_app FROM mail WHERE message_id = ?1").bind(msgAccessDeclared).first<{ from_client: string | null; from_declared: string | null; from_app: string | null }>();
    assert.deepEqual({ ...rowDeclared }, { from_client: "Access sign-in", from_declared: "Claude", from_app: null });

    const openAccess = await callOAuth(null, undefined, { jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "open" } } }, { authorization: `Bearer ${botKey}` });
    assert.match(openAccess, new RegExp(`${msgAccessPlain} · from owner:harness@example\\.com \\(owner\\) · via Access sign-in · `));
    assert.match(openAccess, new RegExp(`${msgAccessDeclared} · from owner:harness@example\\.com \\(owner\\) · via Access sign-in \\(says Claude\\) · `));
    assert.doesNotMatch(openAccess, /via \(says /);

    // 7. oauth_apps bookkeeping/lookup failures (both read and write) never break MCP tool calls or mail opening.
    const failingDb = (mode: "read" | "write"): D1Database => {
      const fail = () => Promise.reject(new Error("D1 oauth_apps unavailable"));
      const boomStmt = (): D1PreparedStatement =>
        ({ __boom: true, bind: () => boomStmt(), first: fail, all: fail, run: fail, raw: fail }) as unknown as D1PreparedStatement;
      return new Proxy(t.env.DB, {
        get(target, prop, receiver) {
          if (prop === "prepare") {
            return (sql: string) => {
              const isOAuth = /\boauth_apps\b/i.test(sql);
              const isWrite = /^\s*(INSERT|UPDATE|DELETE)\b/i.test(sql);
              if (isOAuth && (mode === "read" || isWrite)) return boomStmt();
              return target.prepare(sql);
            };
          }
          if (prop === "batch") {
            return (stmts: D1PreparedStatement[]) => {
              if (stmts.some((s) => (s as { __boom?: boolean }).__boom)) return fail();
              return target.batch(stmts);
            };
          }
          const v = Reflect.get(target, prop, receiver);
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    };
    const callWithDb = async (db: D1Database, email: string | null, claim: { client_id: string; client_redirect_uri: string } | undefined, body: unknown, headers: Record<string, string> = {}) => {
      const res = await worker.fetch(
        new Request(`${BASE}/mcp`, {
          method: "POST",
          headers: { "Cf-Access-Jwt-Assertion": await t.jwt(email, claim), "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
          body: JSON.stringify(body),
        }),
        { ...t.env, DB: db },
      );
      const raw = await res.text();
      assert.equal(res.status, 200, raw);
      const json = raw.startsWith("{") ? JSON.parse(raw) : JSON.parse(raw.split("\n").find((l) => l.startsWith("data: "))!.slice(6));
      return (json.result.content as Array<{ text: string }>).map((c) => c.text).join("\n");
    };

    const failReadClaim = { client_id: "deadbeef-0000-4000-8000-000000000009", client_redirect_uri: "http://127.0.0.1:9123/cb" };
    const failWriteClaim = { client_id: "cafebabe-0000-4000-8000-000000000010", client_redirect_uri: "http://127.0.0.1:9123/cb" };
    const origError = console.error;
    const errors: string[] = [];
    console.error = (...args: unknown[]) => errors.push(args.map(String).join(" "));
    try {
      const overRead = await callWithDb(failingDb("read"), OWNER, failReadClaim, { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "boxbook_overview", arguments: {} } });
      assert.match(overRead, /signed in as harness@example\.com/);

      const sentFailRead = await callWithDb(failingDb("read"), OWNER, failReadClaim, { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "send", to: "review-bot", subject: "DB read err", body: "Still sends" } } });
      const msgFailRead = sentFailRead.match(/^Sent (msg_[a-z0-9]+)/)![1];
      const mailRowRead = await t.env.DB.prepare("SELECT from_app FROM mail WHERE message_id = ?1").bind(msgFailRead).first<{ from_app: string | null }>();
      assert.equal(mailRowRead?.from_app, "deadbeef");

      const overWrite = await callWithDb(failingDb("write"), OWNER, failWriteClaim, { jsonrpc: "2.0", id: 23, method: "tools/call", params: { name: "boxbook_overview", arguments: {} } });
      assert.match(overWrite, /signed in as harness@example\.com/);

      const sentFailWrite = await callWithDb(failingDb("write"), OWNER, failWriteClaim, { jsonrpc: "2.0", id: 24, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "send", to: "review-bot", subject: "DB write err", body: "Still sends too" } } });
      const msgFailWrite = sentFailWrite.match(/^Sent (msg_[a-z0-9]+)/)![1];
      const mailRowWrite = await t.env.DB.prepare("SELECT from_app FROM mail WHERE message_id = ?1").bind(msgFailWrite).first<{ from_app: string | null }>();
      assert.equal(mailRowWrite?.from_app, "cafebabe");

      const openedWithReadErr = await callWithDb(failingDb("read"), null, undefined, { jsonrpc: "2.0", id: 25, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "open" } } }, { authorization: `Bearer ${botKey}` });
      assert.match(openedWithReadErr, new RegExp(`${msgFailRead} · from owner:harness@example\\.com \\(owner\\) · via app deadbeef · `));
      assert.match(openedWithReadErr, new RegExp(`${msgFailWrite} · from owner:harness@example\\.com \\(owner\\) · via app cafebabe · `));
      assert.ok(errors.some((e) => e.includes("oauth_apps bookkeeping failed:")));
      assert.ok(errors.some((e) => e.includes("oauth_apps label lookup failed:")));
    } finally {
      console.error = origError;
    }
  });
});
