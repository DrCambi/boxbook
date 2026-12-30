/**
 * /settings: Access identity picks the workspace; CSRF on every form; credentials encrypted and shown
 * only by their last 4; test message; timezone and digest; linking and unlinking emails.
 * Run: npm test
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index";
import { csrfToken, handleSettings } from "../src/settings";
import { identify } from "../src/identity";
import { Store } from "../src/store";
import { loadChannels, randomKey } from "../src/secrets";
import { hashToken, newAgentKey, newApiToken, verifyOwnerKey } from "../src/tokens";
import { BASE, accessEnv } from "./helpers";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const KEY = randomKey();
let t: Awaited<ReturnType<typeof accessEnv>>;

async function get(path: string, email: string | null) {
  const headers: Record<string, string> = email ? { "Cf-Access-Jwt-Assertion": await t.jwt(email) } : {};
  return worker.fetch(new Request(`${BASE}${path}`, { headers }), t.env);
}
/** The form token from the person's settings page. */
async function csrfOf(email: string) {
  return (await (await get("/settings", email)).text()).match(/name="csrf" value="([^"]+)"/)![1];
}
async function post(path: string, email: string, fields: Record<string, string>, opts: { csrf?: string | null; origin?: string | null } = {}) {
  const csrf = opts.csrf === undefined ? await csrfOf(email) : opts.csrf;
  const headers: Record<string, string> = { "Cf-Access-Jwt-Assertion": await t.jwt(email), "content-type": "application/x-www-form-urlencoded" };
  if (opts.origin !== null) headers.origin = opts.origin ?? BASE;
  const body = new URLSearchParams({ ...(csrf ? { csrf } : {}), ...fields }).toString();
  const res = await worker.fetch(new Request(`${BASE}${path}`, { method: "POST", headers, body }), t.env);
  return { status: res.status, html: await res.text() };
}
const workspaceOf = async (email: string) =>
  (await t.env.DB.prepare("SELECT workspace FROM workspace_emails WHERE email = ?1").bind(email).first<{ workspace: string }>())?.workspace;

before(async () => {
  t = await accessEnv("settings", { SECRETS_KEY: KEY });
});
after(async () => t?.dispose());

describe("agent keys", () => {
  test("cannot open settings, export or delete, even with a service token", async () => {
    const key = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at) VALUES ('agt_s', 'main', 'acme-settings', 'Acme', 'bot', ?1, '2026-10-01T00:00:00Z')").bind(await hashToken(key)).run();
    for (const path of ["/settings", "/settings/export", "/settings/delete"]) {
      const res = await worker.fetch(new Request(`${BASE}${path}`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt(null), authorization: `Bearer ${key}` } }), t.env);
      assert.equal(res.status, 403, path);
      assert.match(await res.text(), /not API tokens or agent keys/);
    }
  });
});

describe("connected apps", () => {
  test("an app signed in as the person can't open, change, export or delete: only a browser's own sign-in can", async () => {
    await get("/settings", "app-owner@example.com");
    const slug = await workspaceOf("app-owner@example.com");
    const mode = async () => (await t.env.DB.prepare("SELECT agent_mode m FROM workspaces WHERE slug = ?1").bind(slug).first<{ m: string }>())!.m;
    const was = await mode();
    const app = await t.jwt("app-owner@example.com", { client_id: "1a2b3c4d-0000-4000-8000-000000000001", client_redirect_uri: "https://claude.ai/api/mcp/auth_callback" });
    for (const path of ["/settings", "/settings/export"]) {
      const res = await worker.fetch(new Request(`${BASE}${path}`, { headers: { "Cf-Access-Jwt-Assertion": app } }), t.env);
      assert.equal(res.status, 403, path);
      assert.match(await res.text(), /signed in with a browser/);
    }
    // Even with a form token of that person's.
    const csrf = await csrfOf("app-owner@example.com");
    for (const [path, fields] of [["/settings/agents", { agent_mode: was === "strict" ? "light" : "strict" }], ["/settings/delete", { confirm: "x" }]] as const) {
      const res = await worker.fetch(new Request(`${BASE}${path}`, { method: "POST", headers: { "Cf-Access-Jwt-Assertion": app, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...fields }).toString() }), t.env);
      assert.equal(res.status, 403, path);
    }
    assert.equal(await mode(), was);
  });
});

describe("the page", () => {
  test("shows the signed-in person's own Boxbook, and needs Access", async () => {
    const res = await get("/settings", "alice@example.com");
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Alice's Boxbook · workspace <code>alice<\/code> · signed in as alice@example\.com/);
    assert.match(html, /Connect your AI client to <code>http:\/\/localhost\/mcp<\/code>/);
    assert.equal(res.headers.get("x-frame-options"), "DENY");
    assert.equal((await get("/settings", null)).status, 403);
  });

  test("has a sign-out link that says it signs out everywhere (Cloudflare Access's logout address)", async () => {
    const html = await (await get("/settings", "alice@example.com")).text();
    assert.match(html, /signed in as alice@example\.com · <a href="\/cdn-cgi\/access\/logout" title="[^"]*AI clients will need to sign in again">Sign out everywhere<\/a>/);
  });

  test("links to the source code (AGPL section 13), SOURCE_URL when set", async () => {
    const html = await (await get("/settings", "alice@example.com")).text();
    assert.match(html, /AGPL-3\.0.*<a href="https:\/\/github\.com\/[^"]+">source code<\/a>/);
    assert.doesNotMatch(html, /ANTIGRAVITY-MAILMAN\.md/);
    const caller = await identify(new Request(`${BASE}/settings`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt("alice@example.com") } }), t.env);
    assert.ok(!(caller instanceof Response));
    const fork = await handleSettings(new Request(`${BASE}/settings`), { ...t.env, SOURCE_URL: "https://git.example.com/me/boxbook/" }, caller);
    const forkHtml = await fork.text();
    assert.match(forkHtml, /<a href="https:\/\/git\.example\.com\/me\/boxbook">source code<\/a>/);
    assert.doesNotMatch(forkHtml, /ANTIGRAVITY-MAILMAN\.md/);
  });

  test("API tokens can't use it", async () => {
    const token = newApiToken();
    await t.env.DB.prepare("INSERT INTO api_tokens (id, workspace, label, token_hash) VALUES ('tok_x', 'alice', 'X', ?1)").bind(await hashToken(token)).run();
    const res = await worker.fetch(new Request(`${BASE}/settings`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt(null), authorization: `Bearer ${token}` } }), t.env);
    assert.equal(res.status, 403);
  });

  test("names are escaped", async () => {
    await post("/settings/digest", "alice@example.com", { name: "<b>Alice</b>", timezone: "America/New_York", digest_hour: "7", digest_enabled: "on" });
    const html = await (await get("/settings", "alice@example.com")).text();
    assert.match(html, /&#60;b&#62;Alice&#60;\/b&#62;'s Boxbook/);
    await post("/settings/digest", "alice@example.com", { name: "Alice", timezone: "America/New_York", digest_hour: "7", digest_enabled: "on" });
  });
});

describe("CSRF", () => {
  test("every form needs our origin and a fresh token for the signed-in email", async () => {
    const fields = { name: "Alice", timezone: "America/Chicago", digest_hour: "6", digest_enabled: "on" };
    assert.equal((await post("/settings/digest", "alice@example.com", fields, { csrf: null })).status, 403, "no token");
    assert.equal((await post("/settings/digest", "alice@example.com", fields, { origin: "https://evil.example" })).status, 403, "other origin");
    assert.equal((await post("/settings/digest", "alice@example.com", fields, { origin: null })).status, 403, "no origin or referer");
    assert.equal((await post("/settings/digest", "alice@example.com", fields, { csrf: await csrfOf("mallory@example.com") })).status, 403, "someone else's token");
    const old = await csrfToken(KEY, "alice@example.com", Date.now() - 5 * 3_600_000);
    assert.equal((await post("/settings/digest", "alice@example.com", fields, { csrf: old })).status, 403, "expired token");
    assert.equal((await post("/settings/digest", "alice@example.com", fields)).status, 200);
    const ws = await t.env.DB.prepare("SELECT timezone, digest_hour, digest_enabled FROM workspaces WHERE slug = 'alice'").first();
    assert.deepEqual({ ...ws }, { timezone: "America/Chicago", digest_hour: 6, digest_enabled: 1 });
  });
});

describe("reminder channels", () => {
  test("Telegram is saved encrypted and shown only by its last 4; empty fields keep what's saved", async () => {
    const r = await post("/settings/notifications", "alice@example.com", { telegram_bot_token: "123456:SECRETSECRETzz99", telegram_chat_id: "55501234" });
    assert.equal(r.status, 200);
    assert.match(r.html, /Saved telegram bot token, telegram chat id/);
    assert.match(r.html, /placeholder="saved, ends in zz99"/);
    assert.match(r.html, /placeholder="saved, ends in 1234"/);
    assert.doesNotMatch(r.html, /SECRETSECRET/);
    const raw = (await t.env.DB.prepare("SELECT value FROM workspace_secrets WHERE workspace = 'alice' AND name = 'telegram_bot_token'").first<{ value: string }>())!.value;
    assert.match(raw, /^v1:/);
    assert.doesNotMatch(raw, /SECRET/);
    await post("/settings/notifications", "alice@example.com", { telegram_chat_id: "55509999" });
    const ch = await loadChannels(new Store(t.env.DB, "alice", { user: "t", now: () => new Date() }), KEY);
    assert.deepEqual(ch, { telegram_bot_token: "123456:SECRETSECRETzz99", telegram_chat_id: "55509999" });
    assert.match((await post("/settings/notifications", "alice@example.com", {})).html, /Nothing to save/);
  });

  test("send test message: through the workspace's own channel, errors without the token", async () => {
    const caller = await identify(new Request(`${BASE}/settings`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt("alice@example.com") } }), t.env);
    assert.ok(!(caller instanceof Response));
    const request = async () => {
      const csrf = await csrfOf("alice@example.com");
      return new Request(`${BASE}/settings/test`, { method: "POST", headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf }).toString() });
    };
    const sent: Array<{ url: string; body: { chat_id: string; text: string } }> = [];
    const ok = await handleSettings(await request(), t.env, caller, async (url, init) => (sent.push({ url: String(url), body: JSON.parse(String(init?.body)) }), new Response("{}")));
    assert.match(await ok.text(), /Test message sent/);
    assert.match(sent[0].url, /api\.telegram\.org\/bot123456:SECRETSECRETzz99\/sendMessage/);
    assert.equal(sent[0].body.chat_id, "55509999");
    const bad = await handleSettings(await request(), t.env, caller, async () => new Response("Unauthorized", { status: 401 }));
    const html = await bad.text();
    assert.match(html, /The test message failed on Telegram \(telegram 401/);
    assert.doesNotMatch(html, /SECRETSECRET/);
  });

  test("Remove Telegram clears it", async () => {
    const r = await post("/settings/notifications", "alice@example.com", { clear: "telegram" });
    assert.match(r.html, /Telegram removed/);
    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM workspace_secrets WHERE workspace = 'alice'").first<{ n: number }>())?.n, 0);
  });

  test("Discord webhook is validated, saved encrypted, tested, scrubbed on error, and removed", async () => {
    const badUrl = await post("/settings/notifications", "alice@example.com", { discord_webhook_url: "https://evil.example/api/webhooks/123/abc" });
    assert.equal(badUrl.status, 400);
    assert.match(badUrl.html, /doesn&#39;t look like a Discord webhook URL/);

    const webhook = "https://discord.com/api/webhooks/123456789012345678/SECRETWEBHOOKTOKENwxyz";
    const r = await post("/settings/notifications", "alice@example.com", { discord_webhook_url: webhook });
    assert.equal(r.status, 200);
    assert.match(r.html, /Saved discord webhook url/);
    assert.match(r.html, /placeholder="saved, ends in wxyz"/);
    assert.match(r.html, /Active: discord\./);
    assert.doesNotMatch(r.html, /SECRETWEBHOOKTOKEN/);

    const caller = await identify(new Request(`${BASE}/settings`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt("alice@example.com") } }), t.env);
    assert.ok(!(caller instanceof Response));
    const req = async () =>
      new Request(`${BASE}/settings/test`, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf: await csrfOf("alice@example.com") }).toString(),
      });
    const sent: Array<{ url: string; body: { content: string } }> = [];
    const ok = await handleSettings(await req(), t.env, caller, async (url, init) => (sent.push({ url: String(url), body: JSON.parse(String(init?.body)) }), new Response(null, { status: 204 })));
    assert.match(await ok.text(), /Test message sent/);
    assert.equal(sent[0].url, webhook);
    assert.match(sent[0].body.content, /Test from Alice's Boxbook settings/);

    const fail = await handleSettings(await req(), t.env, caller, async () => new Response(`bad webhook ${webhook}`, { status: 401 }));
    const failHtml = await fail.text();
    assert.match(failHtml, /The test message failed on Discord \(discord 401/);
    assert.doesNotMatch(failHtml, /SECRETWEBHOOKTOKEN/);

    const rm = await post("/settings/notifications", "alice@example.com", { clear: "discord" });
    assert.match(rm.html, /Discord removed/);
    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM workspace_secrets WHERE workspace = 'alice'").first<{ n: number }>())?.n, 0);
  });

  test("test-message feedback names failed channels when another channel succeeds", async () => {
    const webhook = "https://discord.com/api/webhooks/123456789012345678/SECRETWEBHOOKTOKEN";
    await post("/settings/notifications", "alice@example.com", {
      discord_webhook_url: webhook,
      telegram_bot_token: "123456:SECRETTELEGRAMTOKEN",
      telegram_chat_id: "55501001",
    });
    const caller = await identify(new Request(`${BASE}/settings`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt("alice@example.com") } }), t.env);
    assert.ok(!(caller instanceof Response));
    const req = async () =>
      new Request(`${BASE}/settings/test`, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf: await csrfOf("alice@example.com") }).toString(),
      });
    const response = await handleSettings(await req(), t.env, caller, async (url) =>
      new URL(String(url)).hostname === "discord.com" ? new Response("unavailable", { status: 500 }) : new Response('{"ok":true}'),
    );
    const html = await response.text();
    assert.match(html, /The test message was delivered, but failed on Discord/);
    assert.doesNotMatch(html, /SECRETWEBHOOKTOKEN|SECRETTELEGRAMTOKEN/);

    await post("/settings/notifications", "alice@example.com", { clear: "discord" });
    await post("/settings/notifications", "alice@example.com", { clear: "telegram" });
  });

  test("Twilio SMS is validated, saved encrypted, tested, scrubbed on error, and removed", async () => {
    const badSid = await post("/settings/notifications", "alice@example.com", { twilio_account_sid: "not-a-sid" });
    assert.equal(badSid.status, 400);
    assert.match(badSid.html, /doesn&#39;t look like a Twilio Account SID/);

    const sid = `AC${"0".repeat(32)}`;
    const token = "TWILIOSECRETTOKEN9876";
    const r = await post("/settings/notifications", "alice@example.com", {
      twilio_account_sid: sid,
      twilio_auth_token: token,
      twilio_from: "+15550100100",
      twilio_to: "+15550100199",
    });
    assert.equal(r.status, 200);
    assert.match(r.html, /Active: sms\./);
    assert.match(r.html, /placeholder="saved, ends in 9876"/);
    assert.doesNotMatch(r.html, /TWILIOSECRETTOKEN/);

    const caller = await identify(new Request(`${BASE}/settings`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt("alice@example.com") } }), t.env);
    assert.ok(!(caller instanceof Response));
    const req = async () =>
      new Request(`${BASE}/settings/test`, {
        method: "POST",
        headers: { origin: BASE, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ csrf: await csrfOf("alice@example.com") }).toString(),
      });
    const sent: Array<{ url: string; auth: string; params: URLSearchParams }> = [];
    const ok = await handleSettings(await req(), t.env, caller, async (url, init) => {
      const headers = new Headers(init?.headers);
      sent.push({ url: String(url), auth: headers.get("authorization") ?? "", params: new URLSearchParams(String(init?.body)) });
      return new Response('{"sid":"SM123"}', { status: 201 });
    });
    assert.match(await ok.text(), /Test message sent/);
    assert.equal(sent[0].url, `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`);
    assert.equal(sent[0].auth, `Basic ${btoa(`${sid}:${token}`)}`);
    assert.equal(sent[0].params.get("From"), "+15550100100");
    assert.equal(sent[0].params.get("To"), "+15550100199");
    assert.match(sent[0].params.get("Body") ?? "", /Test from Alice's Boxbook settings/);

    const fail = await handleSettings(await req(), t.env, caller, async () => new Response(`denied ${token}`, { status: 401 }));
    const failHtml = await fail.text();
    assert.match(failHtml, /The test message failed on SMS \(twilio 401/);
    assert.doesNotMatch(failHtml, /TWILIOSECRETTOKEN/);

    const rm = await post("/settings/notifications", "alice@example.com", { clear: "twilio" });
    assert.match(rm.html, /SMS reminders removed/);
    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM workspace_secrets WHERE workspace = 'alice'").first<{ n: number }>())?.n, 0);
  });

  test("an unknown or inherited-name clear value is ignored, not a crash", async () => {
    for (const clear of ["constructor", "toString", "__proto__", "nope"]) {
      const r = await post("/settings/notifications", "alice@example.com", { clear });
      assert.equal(r.status, 400, clear);
      assert.match(r.html, /Nothing to save/);
    }
  });

  test("Twilio phone numbers must be in +country format before they're saved", async () => {
    for (const name of ["twilio_from", "twilio_to"]) {
      const r = await post("/settings/notifications", "alice@example.com", { [name]: "555 010 0199" });
      assert.equal(r.status, 400, name);
      assert.match(r.html, /with the country code, like \+15550100199/);
    }
    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM workspace_secrets WHERE workspace = 'alice'").first<{ n: number }>())?.n, 0);
  });

  test("timezone and digest hour are validated", async () => {
    assert.match((await post("/settings/digest", "alice@example.com", { name: "Alice", timezone: "Mars/Olympus", digest_hour: "7" })).html, /isn&#39;t a timezone/);
    assert.match((await post("/settings/digest", "alice@example.com", { name: "Alice", timezone: "UTC", digest_hour: "25" })).html, /0-23/);
    await post("/settings/digest", "alice@example.com", { name: "Alice", timezone: "America/New_York", digest_hour: "7" });
    assert.equal((await t.env.DB.prepare("SELECT digest_enabled FROM workspaces WHERE slug = 'alice'").first<{ digest_enabled: number }>())?.digest_enabled, 0, "unchecked = off");
  });
});

describe("linking emails", () => {
  const codeIn = (html: string) => html.match(/Link code: <strong class="code">([A-Z0-9-]+)<\/strong>/)![1];

  test("a code from one Boxbook links another email to it; the new email's empty Boxbook goes away", async () => {
    const code = codeIn((await post("/settings/link-code", "alice@example.com", {})).html);
    assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    await get("/settings", "alice.work@example.com"); // first sign-in: gets its own empty Boxbook
    assert.equal(await workspaceOf("alice.work@example.com"), "alice-work");
    const r = await post("/settings/link", "alice.work@example.com", { code: code.toLowerCase().replace("-", " ") });
    assert.match(r.html, /alice\.work@example\.com now signs in to Alice&#39;s Boxbook/);
    assert.equal(await workspaceOf("alice.work@example.com"), "alice");
    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE slug = 'alice-work'").first<{ n: number }>())?.n, 0);
    assert.match(await (await get("/settings", "alice.work@example.com")).text(), /Alice's Boxbook · workspace <code>alice<\/code>/);
  });

  test("codes work once, expire, and a wrong one fails", async () => {
    const code = codeIn((await post("/settings/link-code", "alice@example.com", {})).html);
    await get("/settings", "x1@example.com");
    await get("/settings", "x2@example.com");
    assert.match((await post("/settings/link", "x1@example.com", { code })).html, /now signs in to Alice&#39;s/);
    assert.match((await post("/settings/link", "x2@example.com", { code })).html, /wrong, used or expired/);
    const late = codeIn((await post("/settings/link-code", "alice@example.com", {})).html);
    await t.env.DB.prepare("UPDATE link_codes SET expires_at = '2020-01-01T00:00:00Z' WHERE used_at IS NULL").run();
    assert.match((await post("/settings/link", "x2@example.com", { code: late })).html, /wrong, used or expired/);
    assert.match((await post("/settings/link", "x2@example.com", { code: "ZZZZ-ZZZZ" })).html, /wrong, used or expired/);
    assert.equal(await workspaceOf("x2@example.com"), "x2");
  });

  test("an email whose own Boxbook has data isn't moved", async () => {
    const res = await worker.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": await t.jwt("busy@example.com"), "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boxbook_save_box", arguments: { title: "My stuff" } } }),
      }),
      t.env,
    );
    await res.text();
    const code = codeIn((await post("/settings/link-code", "alice@example.com", {})).html);
    assert.match((await post("/settings/link", "busy@example.com", { code })).html, /already has its own Boxbook with data \(busy\)/);
    assert.equal(await workspaceOf("busy@example.com"), "busy");
  });

  test("an email whose own Boxbook holds saved settings, or is protected, isn't moved", async () => {
    await get("/settings", "keys@example.com");
    assert.equal(await workspaceOf("keys@example.com"), "keys");
    await t.env.DB.prepare("INSERT INTO workspace_secrets (workspace, name, value, updated_at) VALUES ('keys', 'telegram_bot_token', 'x', '2026-10-03T00:00:00Z')").run();
    let code = codeIn((await post("/settings/link-code", "alice@example.com", {})).html);
    assert.match((await post("/settings/link", "keys@example.com", { code })).html, /already has its own Boxbook with data \(keys\)/);
    assert.equal(await workspaceOf("keys@example.com"), "keys");

    await get("/settings", "guarded@example.com");
    t.env.PROTECTED_WORKSPACES = "guarded";
    try {
      code = codeIn((await post("/settings/link-code", "alice@example.com", {})).html);
      assert.match((await post("/settings/link", "guarded@example.com", { code })).html, /only email on guarded, which is protected/);
    } finally {
      t.env.PROTECTED_WORKSPACES = undefined;
    }
    assert.equal(await workspaceOf("guarded@example.com"), "guarded");
  });

  test("an email whose own Boxbook holds only an agent or mail isn't moved", async () => {
    await get("/settings", "agentonly@example.com");
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash) VALUES ('agt_only', 'agentonly', 'only-bot', 'Only bot', 'bot', 'h-only')").run();
    let code = codeIn((await post("/settings/link-code", "alice@example.com", {})).html);
    assert.match((await post("/settings/link", "agentonly@example.com", { code })).html, /already has its own Boxbook with data \(agentonly\)/);
    assert.equal(await workspaceOf("agentonly@example.com"), "agentonly");

    await get("/settings", "mailonly@example.com");
    await t.env.DB.prepare("INSERT INTO mail (id, workspace, thread_id, message_id, to_agent, from_agent, subject, body, created_at) VALUES ('mail_only', 'mailonly', 'msg_only', 'msg_only', 'owner', 'gone-bot', 'Hi', 'x', '2026-10-01T00:00:00Z')").run();
    code = codeIn((await post("/settings/link-code", "alice@example.com", {})).html);
    assert.match((await post("/settings/link", "mailonly@example.com", { code })).html, /already has its own Boxbook with data \(mailonly\)/);
    assert.equal(await workspaceOf("mailonly@example.com"), "mailonly");

    // A revoked agent alone doesn't count: that Boxbook is empty and goes away.
    await get("/settings", "revokedonly@example.com");
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, revoked_at) VALUES ('agt_rev', 'revokedonly', 'rev-bot', 'Rev bot', 'bot', 'h-rev', '2026-10-01T00:00:00Z')").run();
    code = codeIn((await post("/settings/link-code", "alice@example.com", {})).html);
    assert.match((await post("/settings/link", "revokedonly@example.com", { code })).html, /now signs in to Alice&#39;s/);
    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM agents WHERE workspace = 'revokedonly'").first<{ n: number }>())?.n, 0);
    await post("/settings/unlink", "alice@example.com", { email: "revokedonly@example.com" });
  });

  test("unlink keeps at least one email", async () => {
    const r = await post("/settings/unlink", "alice@example.com", { email: "x1@example.com" });
    assert.match(r.html, /x1@example\.com no longer signs in here/);
    await post("/settings/unlink", "alice@example.com", { email: "alice.work@example.com" });
    assert.match((await post("/settings/unlink", "alice@example.com", { email: "alice@example.com" })).html, /keeps at least one email/);
    assert.equal(await workspaceOf("alice@example.com"), "alice");
  });
});

/** Call a tool at /mcp as `email`. */
async function mcpTool(email: string, name: string, args: Record<string, unknown>) {
  const res = await worker.fetch(
    new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": await t.jwt(email), "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    }),
    t.env,
  );
  return res.text();
}

describe("export my data", () => {
  test("a zip of this workspace only: markdown plus data.json, readable by unzip", async () => {
    await mcpTool("alice@example.com", "boxbook_save_box", { title: "Alice Export Box" });
    await mcpTool("eve@example.com", "boxbook_save_box", { title: "Eve Secret Box" });
    const res = await get("/settings/export", "alice@example.com");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/zip");
    assert.match(res.headers.get("content-disposition") ?? "", /attachment; filename="boxbook-alice-\d{4}-\d{2}-\d{2}\.zip"/);
    const dir = mkdtempSync(join(tmpdir(), "boxbook-export-"));
    const file = join(dir, "export.zip");
    writeFileSync(file, new Uint8Array(await res.arrayBuffer()));
    assert.match(execFileSync("unzip", ["-t", file], { encoding: "utf8" }), /No errors detected/);
    const list = execFileSync("unzip", ["-l", file], { encoding: "utf8" });
    for (const f of ["boxbook-alice/OVERVIEW.md", "boxbook-alice/data.json", "boxbook-alice/tasks.md", "boxbook-alice/boxes/alice-export-box.md"]) assert.match(list, new RegExp(f.replace(/[.]/g, "\\.")));
    const data = execFileSync("unzip", ["-p", file, "boxbook-alice/data.json"], { encoding: "utf8" });
    assert.match(data, /Alice Export Box/);
    assert.doesNotMatch(data, /Eve Secret Box/);
    assert.doesNotMatch(data, /"workspace": "eve"/);
  });
});

describe("delete my workspace", () => {
  const counts = async (ws: string) => {
    const out: Record<string, number> = {};
    for (const tbl of ["boxes", "notes", "docs", "events", "workspace_emails", "workspace_secrets", "workspaces"]) {
      const col = tbl === "workspaces" ? "slug" : "workspace";
      out[tbl] = (await t.env.DB.prepare(`SELECT COUNT(*) AS n FROM ${tbl} WHERE ${col} = ?1`).bind(ws).first<{ n: number }>())!.n;
    }
    return out;
  };

  test("two steps: type the workspace name, then confirm with the counts shown", async () => {
    await mcpTool("doomed@example.com", "boxbook_save_box", { title: "Doomed box" });
    await mcpTool("doomed@example.com", "boxbook_log", { box: "Doomed box", body: "a note" });
    await post("/settings/notifications", "doomed@example.com", { telegram_chat_id: "1" });
    const alice = await counts("alice");
    assert.match(await (await get("/settings/delete", "doomed@example.com")).text(), /Type the workspace name, <code>doomed<\/code>/);
    const wrong = await post("/settings/delete", "doomed@example.com", { slug: "alice" });
    assert.equal(wrong.status, 400);
    assert.match(wrong.html, /Type the workspace name exactly: doomed/);
    const step2 = await post("/settings/delete", "doomed@example.com", { slug: "doomed" });
    assert.match(step2.html, /This deletes 1 boxes, 0 contacts, 1 notes, 0 tasks/);
    assert.equal((await counts("doomed")).boxes, 1, "nothing deleted before the confirm");
    const done = await post("/settings/delete", "doomed@example.com", { slug: "doomed", confirm: "yes" });
    assert.match(done.html, /Doomed's Boxbook \(doomed\) and everything in it are gone/);
    assert.deepEqual(await counts("doomed"), { boxes: 0, notes: 0, docs: 0, events: 0, workspace_emails: 0, workspace_secrets: 0, workspaces: 0 });
    assert.deepEqual(await counts("alice"), alice, "other workspaces untouched");
    assert.match(await (await get("/settings", "doomed@example.com")).text(), /workspace <code>doomed<\/code>/, "signing in again starts fresh");
    assert.equal((await counts("doomed")).boxes, 0);
  });

  test("protected workspaces can't be deleted unless forced", async () => {
    const protect = { ...t.env, PROTECTED_WORKSPACES: "alice, other" };
    const csrf = await csrfOf("alice@example.com");
    const del = (env: typeof protect, fields: Record<string, string>) =>
      t.jwt("alice@example.com").then((jwt) =>
        worker.fetch(
          new Request(`${BASE}/settings/delete`, {
            method: "POST",
            headers: { "Cf-Access-Jwt-Assertion": jwt, origin: BASE, "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ csrf, ...fields }).toString(),
          }),
          env,
        ),
      );
    const page = await worker.fetch(new Request(`${BASE}/settings/delete`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt("alice@example.com") } }), protect);
    assert.equal(page.status, 403);
    assert.match(await page.text(), /is protected and can&#39;t be deleted here|is protected and can't be deleted here/);
    const refused = await del(protect, { slug: "alice", confirm: "yes" });
    assert.equal(refused.status, 403);
    await refused.text();
    assert.equal((await counts("alice")).workspaces, 1);
    const forced = await del({ ...protect, FORCE_DELETE_PROTECTED: "true" }, { slug: "alice" });
    assert.match(await forced.text(), /Delete Alice's Boxbook for good\?/, "forced: the normal two steps apply");
  });
});

describe("agents section", () => {
  const OWNER = "carol@example.com";
  const pending = async (slug: string, approved: string | null = null) => {
    const key = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at) VALUES (?1, ?2, ?3, ?4, 'bot', ?5, ?6)")
      .bind(`agt_${slug}`, await workspaceOf(OWNER), slug, `Bot ${slug}`, await hashToken(key), approved).run();
    return key;
  };
  const row = (slug: string) => t.env.DB.prepare("SELECT approved_at, revoked_at, key_hash, role, role_confirmed_at, expires_at FROM agents WHERE slug = ?1").bind(slug).first<{ approved_at: string | null; revoked_at: string | null; key_hash: string; role: string; role_confirmed_at: string | null; expires_at: string | null }>();
  const store = async () => new Store(t.env.DB, (await workspaceOf(OWNER))!, { user: OWNER, now: () => new Date() });
  const lastSettings = async (entity = "workspace") => (await t.env.DB.prepare("SELECT data FROM events WHERE entity = ?1 ORDER BY id DESC").bind(entity).first<{ data: string }>())?.data;

  before(async () => {
    await get("/settings", OWNER); // provisions the workspace
  });

  test("lists agents with Approve, Revoke and Reset; the page offers the mode and the owner key", async () => {
    await pending("cs-wait");
    const html = await (await get("/settings", OWNER)).text();
    assert.match(html, /<h2>Agents<\/h2>/);
    assert.match(html, /<select name="agent_mode">/);
    assert.match(html, /Bot cs-wait/);
    assert.match(html, /action="\/settings\/agents\/approve"/);
    assert.match(html, /action="\/settings\/agents\/revoke"/);
    assert.match(html, /action="\/settings\/agents\/reset"/);
    assert.match(html, /<h3>Owner key<\/h3>[\s\S]*placeholder="not set"/);
  });

  test("approve, revoke and reset key", async () => {
    const old = await pending("cs-one");
    let r = await post("/settings/agents/approve", OWNER, { slug: "cs-one" });
    assert.equal(r.status, 200);
    assert.ok((await row("cs-one"))?.approved_at);
    assert.match(await lastSettings("agent") ?? "", /"settings":"approved"/); // the marker that keeps it out of boxbook_history undo
    r = await post("/settings/agents/reset", OWNER, { slug: "cs-one" });
    const fresh = r.html.match(/New key for \[cs-one\] \(shown once\): (bba_[A-Za-z0-9_-]+)/)![1];
    const s = await store();
    assert.equal((await s.agentByKeyHash(await hashToken(fresh)))?.slug, "cs-one");
    assert.equal(await s.agentByKeyHash(await hashToken(old)), null);
    assert.doesNotMatch(await (await get("/settings", OWNER)).text(), /bba_/); // shown once
    r = await post("/settings/agents/revoke", OWNER, { slug: "cs-one" });
    assert.ok((await row("cs-one"))?.revoked_at);
    assert.match(await lastSettings("agent") ?? "", /"settings":"revoked"/);
    assert.equal(await s.agentByKeyHash(await hashToken(fresh)), null);
    assert.match((await post("/settings/agents/approve", OWNER, { slug: "nobody" })).html, /No agent \[nobody\]/);
    // A revoked agent stays on the page; approve and revoke say what to do, Reset key brings it back.
    assert.match(await (await get("/settings", OWNER)).text(), /\[cs-one\] Bot cs-one<br><span class="muted">[^<]*revoked/);
    assert.match((await post("/settings/agents/approve", OWNER, { slug: "cs-one" })).html, /\[cs-one\] is revoked\. Reset key gives it a new key and brings it back\./);
    assert.match((await post("/settings/agents/revoke", OWNER, { slug: "cs-one" })).html, /\[cs-one\] is revoked\./);
    const approvedAt = (await row("cs-one"))?.approved_at;
    r = await post("/settings/agents/reset", OWNER, { slug: "cs-one" });
    const back = r.html.match(/New key for \[cs-one\] \(shown once\): (bba_[A-Za-z0-9_-]+)/)![1];
    assert.equal((await row("cs-one"))?.revoked_at, null);
    assert.equal((await row("cs-one"))?.approved_at, approvedAt);
    assert.equal((await s.agentByKeyHash(await hashToken(back)))?.slug, "cs-one");
    assert.match(await mcpTool(OWNER, "boxbook_mail", { action: "me", agent_key: back }), /\[cs-one\] Bot cs-one/);
    assert.match(await lastSettings("agent") ?? "", /"settings":"key reset"/);
  });

  test("each agent shows its card; the owner mailbox's unread count", async () => {
    const ws = await workspaceOf(OWNER);
    await t.env.DB.prepare(
      "INSERT INTO agents (id, workspace, slug, name, kind, purpose, place, status, key_hash, created_by, created_at, approved_at, last_checked_at) VALUES ('agt_full', ?1, 'acme-site', 'Acme site', 'claude-code', 'Acme Storage website', '~/projects/acme', 'on the pricing page', 'h-full', 'carol@example.com', '2026-10-01T13:00:00.000Z', '2026-10-01T13:00:00.000Z', '2026-10-02T14:30:00.000Z')",
    ).bind(ws).run();
    let html = await (await get("/settings", OWNER)).text();
    assert.match(html, /\[acme-site\] Acme site<br><span class="muted">Claude Code · Acme Storage website · ~\/projects\/acme · approved<br>Status: on the pricing page<br>Last checked Fri, Oct 2, 10:30 AM · registered Thu, Oct 1, 9:00 AM by carol@example\.com<\/span>/);
    assert.match(html, /\[cs-wait\] Bot cs-wait<br><span class="muted">bot · waiting for approval<br>Last checked never · registered /);
    assert.match(html, /Your messages: <a href="\/messages">0 unread<\/a>/);
    for (const [id, read] of [["mail_o1", null], ["mail_o2", null], ["mail_o3", "2026-10-02T00:00:00Z"]]) {
      await t.env.DB.prepare("INSERT INTO mail (id, workspace, thread_id, message_id, to_agent, from_agent, subject, body, created_at, read_at) VALUES (?1, ?2, ?1, ?1, 'owner', 'acme-site', 'Hi', 'x', '2026-10-01T00:00:00Z', ?3)").bind(id, ws, read).run();
    }
    html = await (await get("/settings", OWNER)).text();
    assert.match(html, /Your messages: <a href="\/messages">2 unread<\/a>/);
  });

  test("another workspace's agent can't be touched", async () => {
    await get("/settings", "dan@example.com");
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash) VALUES ('agt_dan', ?1, 'dan-bot', 'Dan bot', 'bot', 'h')").bind(await workspaceOf("dan@example.com")).run();
    const r = await post("/settings/agents/approve", OWNER, { slug: "dan-bot" });
    assert.match(r.html, /No agent \[dan-bot\]/);
    assert.equal((await row("dan-bot"))?.approved_at, null);
  });

  test("changing the mode approves no one, and is audited", async () => {
    await pending("cs-two");
    assert.equal((await row("cs-two"))?.approved_at, null);
    let r = await post("/settings/agents", OWNER, { agent_mode: "signed" });
    assert.match(r.html, /Agent mode: signed\.<\/p>/);
    assert.doesNotMatch(r.html, /were approved/);
    assert.equal((await row("cs-two"))?.approved_at, null);
    assert.match(r.html, /Bot cs-two/);
    assert.match(r.html, /action="\/settings\/agents\/approve"/); // still under the Approve button
    assert.match(await lastSettings() ?? "", /agent_mode signed/);
    assert.equal((await getMode()), "signed");
    // Saving signed again, or moving to strict, leaves the next one waiting too.
    await pending("cs-three");
    r = await post("/settings/agents", OWNER, { agent_mode: "signed" });
    assert.match(r.html, /Agent mode: signed\.<\/p>/);
    assert.equal((await row("cs-three"))?.approved_at, null);
    await post("/settings/agents", OWNER, { agent_mode: "strict" });
    assert.equal((await getMode()), "strict");
    assert.equal((await row("cs-three"))?.approved_at, null);
    await post("/settings/agents", OWNER, { agent_mode: "standard" });
    assert.equal((await getMode()), "standard");
    await post("/settings/agents", OWNER, { agent_mode: "light" });
    assert.equal((await getMode()), "light");
    assert.match((await post("/settings/agents", OWNER, { agent_mode: "wild" })).html, /light, standard, signed or strict/);
  });
  const getMode = async () => (await t.env.DB.prepare("SELECT agent_mode FROM workspaces WHERE slug = ?1").bind(await workspaceOf(OWNER)).first<{ agent_mode: string }>())?.agent_mode;

  test("owner key: set, shown as set, cleared; only the hash is stored", async () => {
    const hashOf = async () => (await t.env.DB.prepare("SELECT owner_key_hash FROM workspaces WHERE slug = ?1").bind(await workspaceOf(OWNER)).first<{ owner_key_hash: string | null }>())?.owner_key_hash;
    await post("/settings/owner-key", OWNER, { owner_key: "  pass phrase one  " });
    assert.match(await hashOf() ?? "", /^pbkdf2-sha256\$/);
    assert.deepEqual(await verifyOwnerKey("pass phrase one", (await hashOf())!), { ok: true, legacy: false });
    assert.match(await lastSettings() ?? "", /owner key set/);
    const html = await (await get("/settings", OWNER)).text();
    assert.match(html, /placeholder="set"/);
    assert.doesNotMatch(html, /pass phrase one/);
    await post("/settings/owner-key", OWNER, { clear: "1" });
    assert.equal(await hashOf(), null);
    assert.match(await lastSettings() ?? "", /owner key cleared/);
    assert.match((await post("/settings/owner-key", OWNER, { owner_key: "" })).html, /Type the owner key/);
    assert.match((await post("/settings/owner-key", OWNER, { owner_key: "  short 9c  " })).html, /The owner key needs at least 10 characters\./);
    assert.equal(await hashOf(), null);
    // Saving or clearing the key ends a lock from wrong tries.
    const slug = await workspaceOf(OWNER);
    const misses = async () => (await t.env.DB.prepare("SELECT COUNT(*) AS n FROM meta WHERE workspace = ?1 AND key LIKE 'owner_key_%'").bind(slug).first<{ n: number }>())!.n;
    const miss = () => t.env.DB.prepare("INSERT INTO meta (workspace, key, value) VALUES (?1, 'owner_key_fails', '7'), (?1, 'owner_key_last_fail', '2026-10-01T13:00:00.000Z')").bind(slug).run();
    await miss();
    await post("/settings/owner-key", OWNER, { owner_key: "pass phrase two" });
    assert.equal(await misses(), 0);
    await miss();
    await post("/settings/owner-key", OWNER, { clear: "1" });
    assert.equal(await misses(), 0);
  });

  test("the owner sets or confirms an agent's role; an unknown role is refused", async () => {
    await pending("cs-role");
    await t.env.DB.prepare("UPDATE agents SET role = 'reviewer' WHERE slug = 'cs-role'").run();
    let html = await (await get("/settings", OWNER)).text();
    assert.match(html, /Role: reviewer \(unconfirmed\)/);
    assert.match(html, /action="\/settings\/agents\/role"[\s\S]*?<option value="reviewer" selected>reviewer<\/option>[\s\S]*?<button>Confirm role<\/button>/);
    // Confirm what the agent chose.
    let r = await post("/settings/agents/role", OWNER, { slug: "cs-role", role: "reviewer" });
    assert.match(r.html, /\[cs-role\] is confirmed as reviewer\./);
    assert.ok((await row("cs-role"))?.role_confirmed_at);
    assert.match(await lastSettings("agent") ?? "", /"settings":"role reviewer"/);
    html = await (await get("/settings", OWNER)).text();
    assert.match(html, /Role: reviewer</);
    assert.match(html, /<button>Set role<\/button>/);
    // Set another: confirmed at once.
    r = await post("/settings/agents/role", OWNER, { slug: "cs-role", role: "manager" });
    assert.deepEqual([(await row("cs-role"))?.role, !!(await row("cs-role"))?.role_confirmed_at], ["manager", true]);
    // None clears both.
    r = await post("/settings/agents/role", OWNER, { slug: "cs-role", role: "" });
    assert.match(r.html, /\[cs-role\] has no role now\./);
    assert.deepEqual([(await row("cs-role"))?.role, (await row("cs-role"))?.role_confirmed_at], ["", null]);
    assert.match((await post("/settings/agents/role", OWNER, { slug: "cs-role", role: "boss" })).html, /The role is manager, orchestrator, reviewer, implementer or none\./);
    assert.equal((await post("/settings/agents/role", OWNER, { slug: "cs-role", role: "manager" }, { csrf: null })).status, 403);
  });

  test("a temporary agent shows its expiry; Make permanent keeps it, and Reset key brings an expired one back for good", async () => {
    await pending("cs-temp");
    await pending("cs-lapsed");
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    const past = new Date(Date.now() - 3_600_000).toISOString();
    await t.env.DB.prepare("UPDATE agents SET expires_at = ?1 WHERE slug = 'cs-temp'").bind(soon).run();
    await t.env.DB.prepare("UPDATE agents SET expires_at = ?1 WHERE slug = 'cs-lapsed'").bind(past).run();
    const html = await (await get("/settings", OWNER)).text();
    assert.match(html, /\[cs-temp\] Bot cs-temp<br><span class="muted">[^<]*temporary, expires /);
    assert.match(html, /\[cs-lapsed\] Bot cs-lapsed<br><span class="muted">[^<]*expired /);
    assert.match(html, /action="\/settings\/agents\/keep"/);
    assert.equal((await row("cs-lapsed"))?.revoked_at, past, "the page closes an agent whose time has passed");
    // An expired agent can't be made permanent in place; Reset key is the way back.
    assert.match((await post("/settings/agents/keep", OWNER, { slug: "cs-lapsed" })).html, /\[cs-lapsed\] has expired\. Reset key gives it a new key and brings it back\./);
    const r = await post("/settings/agents/reset", OWNER, { slug: "cs-lapsed" });
    assert.match(r.html, /\[cs-lapsed\] is live again and no longer expires\. New key/);
    assert.deepEqual([(await row("cs-lapsed"))?.revoked_at, (await row("cs-lapsed"))?.expires_at], [null, null]);
    assert.match((await post("/settings/agents/keep", OWNER, { slug: "cs-temp" })).html, /\[cs-temp\] is now a permanent agent/);
    assert.equal((await row("cs-temp"))?.expires_at, null);
    assert.match(await lastSettings("agent") ?? "", /"settings":"made permanent"/);
    assert.equal((await post("/settings/agents/keep", OWNER, { slug: "cs-temp" }, { csrf: null })).status, 403);
    // A reset on a temporary agent that is still running keeps its time.
    await t.env.DB.prepare("UPDATE agents SET expires_at = ?1 WHERE slug = 'cs-temp'").bind(soon).run();
    await post("/settings/agents/reset", OWNER, { slug: "cs-temp" });
    assert.equal((await row("cs-temp"))?.expires_at, soon);
  });

  test("a temporary agent revoked by the owner still says revoked once its time has passed", async () => {
    await pending("cs-cut");
    const past = new Date(Date.now() - 3_600_000).toISOString();
    const earlier = new Date(Date.now() - 7_200_000).toISOString();
    await t.env.DB.prepare("UPDATE agents SET expires_at = ?1, revoked_at = ?2 WHERE slug = 'cs-cut'").bind(past, earlier).run();
    assert.match(await (await get("/settings", OWNER)).text(), /\[cs-cut\] Bot cs-cut<br><span class="muted">[^<]* · revoked/);
    assert.match((await post("/settings/agents/keep", OWNER, { slug: "cs-cut" })).html, /\[cs-cut\] is revoked\./);
    // Bringing it back can't leave it with a time that already passed.
    assert.match((await post("/settings/agents/reset", OWNER, { slug: "cs-cut" })).html, /\[cs-cut\] is live again and no longer expires\. New key/);
    assert.deepEqual([(await row("cs-cut"))?.revoked_at, (await row("cs-cut"))?.expires_at], [null, null]);
  });

  test("the new routes need the form token and our origin", async () => {
    await pending("cs-csrf");
    for (const path of ["/settings/agents", "/settings/agents/approve", "/settings/agents/revoke", "/settings/agents/reset", "/settings/agents/wake", "/settings/agents/codex", "/settings/agents/keep", "/settings/agents/role", "/settings/owner-key"]) {
      assert.equal((await post(path, OWNER, { slug: "cs-csrf", agent_mode: "signed", wake: "off", owner_key: "x", role: "reviewer" }, { csrf: null })).status, 403, path);
      assert.equal((await post(path, OWNER, { slug: "cs-csrf", agent_mode: "signed", wake: "off", owner_key: "x", role: "reviewer" }, { origin: "https://evil.example" })).status, 403, path);
    }
    assert.equal((await row("cs-csrf"))?.approved_at, null);
    assert.equal(await getMode(), "light");
  });

  test("converting an existing other agent to Codex preserves identity and requires a separate wake opt-in", async () => {
    const key = newAgentKey();
    const ws = await workspaceOf(OWNER);
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at, role) VALUES ('agt_codex', ?1, 'cs-codex', 'Dev', 'other', ?2, '2026-10-01T13:00:00.000Z', 'implementer')")
      .bind(ws, await hashToken(key)).run();
    const slug = "cs-codex";
    const r = await post("/settings/agents/codex", OWNER, { slug });
    assert.match(r.html, /now uses Codex/);
    assert.match(await lastSettings("agent") ?? "", /"settings":"convert to codex"/);
    const me = () => mcpTool(OWNER, "boxbook_mail", { action: "me", agent_key: key });
    assert.match(await me(), /cs-codex.*implementer.*Codex.*approved.*wake off/);
    await post("/settings/agents/wake", OWNER, { slug, wake: "on" });
    assert.match(await me(), /wake codex/);
    assert.match((await post("/settings/agents/codex", OWNER, { slug })).html, /Only agents registered as other/);
    assert.match(await me(), /wake codex/);
  });

  test("per-mailbox wake on/off toggle follows the agent's kind and is audited as a settings change", async () => {
    const ws = await workspaceOf(OWNER);
    const key = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at, wake_runner) VALUES ('agt_wake', ?1, 'cs-wake', 'Gemini site', 'antigravity', ?2, '2026-10-01T13:00:00.000Z', 'antigravity')")
      .bind(ws, await hashToken(key)).run();
    const html = await (await get("/settings", OWNER)).text();
    assert.match(html, /\[cs-wake\] Gemini site[\s\S]*Wake: on \(Antigravity \(Gemini\)\)/);
    assert.match(html, /action="\/settings\/agents\/wake"[^>]*>[^<]*<input[^>]*><input type="hidden" name="slug" value="cs-wake"><input type="hidden" name="since" value="[^"]+"><input type="hidden" name="wake" value="off"><button>Turn wake off<\/button>/);

    // Owner turns wake off, then back on; runner follows kind ('antigravity').
    let r = await post("/settings/agents/wake", OWNER, { slug: "cs-wake", wake: "off" });
    assert.equal(r.status, 200);
    assert.match(r.html, /\[cs-wake\] wake turned off\./);
    assert.match(r.html, /Wake: off/);
    assert.match(await mcpTool(OWNER, "boxbook_mail", { action: "me", agent_key: key }), / · wake off"\}/);
    assert.match(await lastSettings("agent") ?? "", /"settings":"wake off"/);

    r = await post("/settings/agents/wake", OWNER, { slug: "cs-wake", wake: "on" });
    assert.equal(r.status, 200);
    assert.match(r.html, /\[cs-wake\] wake turned on \(Antigravity \(Gemini\)\)\./);
    assert.match(await mcpTool(OWNER, "boxbook_mail", { action: "me", agent_key: key }), / · wake antigravity"\}/);
    assert.match(await lastSettings("agent") ?? "", /"settings":"wake on"/);

    // Invalid value or revoked agent are rejected.
    r = await post("/settings/agents/wake", OWNER, { slug: "cs-wake", wake: "bogus" });
    assert.equal(r.status, 400);
    assert.match(r.html, /Wake must be on or off/);
    await post("/settings/agents/revoke", OWNER, { slug: "cs-wake" });
    r = await post("/settings/agents/wake", OWNER, { slug: "cs-wake", wake: "off" });
    assert.equal(r.status, 400);
    assert.match(r.html, /is revoked/);
  });
});

describe("connected apps", () => {
  const APP_OWNER = "apps@example.com";
  const CLIENT_A = "a1b2c3d4-1111-4000-8000-000000000001";
  const CLIENT_B = "9f8e7d6c-2222-4000-8000-000000000002";

  const mcpCall = async (email: string, claim: { client_id: string; client_redirect_uri: string }, body: unknown, headers: Record<string, string> = {}) =>
    worker.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": await t.jwt(email, claim), "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(body),
      }),
      t.env,
    );

  test("lists seen apps, saves/clears nicknames, enforces validation & CSRF, isolates workspaces, and forgets rows", async () => {
    await (await mcpCall(APP_OWNER, { client_id: CLIENT_A, client_redirect_uri: "http://127.0.0.1:9123/cb" }, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "antigravity", title: "Antigravity" } } }, { "user-agent": "Antigravity/1.2" })).text();
    await (await mcpCall(APP_OWNER, { client_id: CLIENT_B, client_redirect_uri: "https://claude.ai/api/mcp/auth_callback" }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "boxbook_overview", arguments: {} } }, { "x-anthropic-client": "ClaudeCode" })).text();

    let html = await (await get("/settings", APP_OWNER)).text();
    assert.match(html, /<h2>Connected apps<\/h2>/);
    assert.match(html, /Forgetting an app clears only Boxbook&#39;s nickname and hints \(if it connects again, its next call adds a fresh unnamed row\)/);
    assert.match(html, /<code>app a1b2c3d4<\/code>[\s\S]*client: Antigravity · redirect: 127\.0\.0\.1:9123 · UA: Antigravity\/1\.2/);
    assert.match(html, /<code>app 9f8e7d6c<\/code>[\s\S]*product: ClaudeCode · redirect: claude\.ai/);

    // Save nickname + audit only short 8-char app_id.
    const saved = await post("/settings/apps/label", APP_OWNER, { oauth_client_id: CLIENT_A, label: "Desktop Antigravity" });
    assert.equal(saved.status, 200);
    assert.match(saved.html, /Saved nickname for app a1b2c3d4\./);
    assert.match(saved.html, /<code>app a1b2c3d4<\/code> · <strong>Desktop Antigravity<\/strong>/);
    const ev = await t.env.DB.prepare("SELECT data FROM events WHERE workspace = ?1 AND action = 'update' ORDER BY id DESC LIMIT 1").bind(await workspaceOf(APP_OWNER)).first<{ data: string }>();
    assert.match(ev!.data, /app a1b2c3d4 label Desktop Antigravity/);
    assert.doesNotMatch(ev!.data, new RegExp(CLIENT_A));

    // Validation rejections: parentheses, newlines, >60 chars, unknown/cross-workspace client id.
    for (const bad of ["Bad (app 9f8e7d6c)", "Bad （app 9f8e7d6c）", "Bad ﹙app 9f8e7d6c﹚", "line1\nline2", "x".repeat(61)]) {
      const r = await post("/settings/apps/label", APP_OWNER, { oauth_client_id: CLIENT_A, label: bad });
      assert.equal(r.status, 400, bad);
    }
    assert.equal((await post("/settings/apps/label", APP_OWNER, { oauth_client_id: "other-ws-id", label: "Nope" })).status, 400);

    // Other workspace cannot nickname or forget APP_OWNER's app.
    await get("/settings", "alice@example.com");
    assert.match((await post("/settings/apps/label", "alice@example.com", { oauth_client_id: CLIENT_A, label: "Steal" })).html, /Unknown app/);
    assert.match((await post("/settings/apps/forget", "alice@example.com", { oauth_client_id: CLIENT_A })).html, /Unknown app/);

    // CSRF and origin checks on both routes.
    for (const path of ["/settings/apps/label", "/settings/apps/forget"]) {
      assert.equal((await post(path, APP_OWNER, { oauth_client_id: CLIENT_A, label: "x" }, { csrf: null })).status, 403, path);
      assert.equal((await post(path, APP_OWNER, { oauth_client_id: CLIENT_A, label: "x" }, { origin: "https://evil.example" })).status, 403, path);
    }

    // Clear nickname, then forget row.
    const cleared = await post("/settings/apps/label", APP_OWNER, { oauth_client_id: CLIENT_A, label: "   " });
    assert.match(cleared.html, /Cleared nickname for app a1b2c3d4\./);
    const forgot = await post("/settings/apps/forget", APP_OWNER, { oauth_client_id: CLIENT_B });
    assert.match(forgot.html, /Forgot app 9f8e7d6c\./);
    assert.doesNotMatch(forgot.html, /<code>app 9f8e7d6c<\/code>/);
  });

  test("/settings/link still replaces a fresh workspace that has an oauth_apps row; delete removes oauth_apps cleanly", async () => {
    const freshEmail = "fresh.oauth@example.com";
    await (await mcpCall(freshEmail, { client_id: CLIENT_A, client_redirect_uri: "http://127.0.0.1:9123/cb" }, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "antigravity", title: "Antigravity" } } })).text();
    const freshWs = (await workspaceOf(freshEmail))!;
    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_apps WHERE workspace = ?1").bind(freshWs).first<{ n: number }>())!.n, 1);

    const code = (await post("/settings/link-code", APP_OWNER, {})).html.match(/Link code: <strong class="code">([A-Z0-9-]+)<\/strong>/)![1];
    const linked = await post("/settings/link", freshEmail, { code });
    assert.match(linked.html, /fresh\.oauth@example\.com now signs in to Apps&#39;s Boxbook/);
    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_apps WHERE workspace = ?1").bind(freshWs).first<{ n: number }>())!.n, 0);

    // Deleting APP_OWNER workspace removes its oauth_apps rows without foreign-key error.
    const del = await post("/settings/delete", APP_OWNER, { slug: (await workspaceOf(APP_OWNER))!, confirm: "yes" });
    assert.match(del.html, /Deleted/);
    assert.equal((await t.env.DB.prepare("SELECT COUNT(*) AS n FROM oauth_apps WHERE oauth_client_id = ?1").bind(CLIENT_A).first<{ n: number }>())!.n, 0);
  });
});
