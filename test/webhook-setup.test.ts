/**
 * A bot sets up its own webhook (src/webhook-setup.ts): it asks for a lock, locks its key in its own shell, sends the
 * locked copy with boxbook_mail, and the owner approves it at /messages. Real local D1, the real openssl command.
 * Run: npx tsx --test test/webhook-setup.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { constants, publicEncrypt } from "node:crypto";
import { runCron } from "../src/cron";
import { identify } from "../src/identity";
import worker from "../src/index";
import { handleMessages } from "../src/messages";
import { randomKey } from "../src/secrets";
import { handleSettings } from "../src/settings";
import { Store } from "../src/store";
import { hashToken, newAgentKey } from "../src/tokens";
import { setupWebhook } from "../src/webhook-setup";
import { BASE, accessEnv } from "./helpers";

const ALICE = "alice@example.com";
const SAM = "sam@example.com";
const HOOKS = "https://api2.cursor.sh/automations/webhook";
const [A, B] = [`${HOOKS}/path-token-aaaa`, `${HOOKS}/path-token-bbbb`];
let t: Awaited<ReturnType<typeof accessEnv>>;
let ws: string;
let key: string;

let calls: Array<{ url: string; auth: string | null }> = [];
/** Every bot's endpoint: it answers `status`. */
const bot = (status = 200) => (async (url: string, init: RequestInit) => {
  calls.push({ url, auth: new Headers(init.headers).get("authorization") });
  return new Response("", { status });
}) as unknown as typeof fetch;

/** The mail tool, as the bot with its key, or with whatever `agent_key` says ("" for none). */
const mail = async (args: Record<string, unknown>, agent_key = key) => {
  const res = await worker.fetch(new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Cf-Access-Jwt-Assertion": await t.jwt(ALICE), "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boxbook_mail", arguments: { ...args, ...(agent_key ? { agent_key } : {}) } } }),
  }), t.env);
  const raw = await res.text();
  const { result } = JSON.parse(raw.match(/^data: (.*)$/m)?.[1] ?? raw) as { result: { isError?: boolean; content: Array<{ text: string }> } };
  return { text: result.content[0].text, refused: !!result.isError };
};
const ask = async (k = key) => {
  const { text, refused } = await mail({ action: "webhook" }, k);
  assert.ok(!refused, text);
  return text;
};
const lock = (asked: string, url: string, secret: string) =>
  Buffer.from(publicEncrypt({ key: asked.match(/-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/)![0], padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(`${url}\n${secret}`))).toString("base64");
const submit = (url: string, sealed: string, k = key) => mail({ action: "webhook", webhook_url: url, sealed_credential: sealed }, k);
/** Ask, lock and submit; returns the locked copy. */
const request = async (url = A, secret = "routine-key-a") => {
  const sealed = lock(await ask(), url, secret);
  const { text, refused } = await submit(url, sealed);
  assert.ok(!refused, text);
  return sealed;
};

/** /messages as a browser, with `send` standing in for the network. */
const page = async (fields?: Record<string, string>, o: { email?: string; send?: typeof fetch } = {}) => {
  const headers = { "Cf-Access-Jwt-Assertion": await t.jwt(o.email ?? ALICE), origin: BASE };
  const caller = await identify(new Request(`${BASE}/messages`, { headers }), t.env);
  assert.ok(!(caller instanceof Response));
  const init = fields ? { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() } : { headers };
  const res = await handleMessages(new Request(`${BASE}/messages`, init), t.env, caller, undefined, o.send ?? bot());
  return { status: res.status, html: await res.text() };
};
/** The card's form fields, as the page shows them now; null without a card. */
const card = async () => {
  const { html } = await page();
  const form = html.match(/<div class="ask"[\s\S]*?<\/div>/)?.[0];
  return form ? { form, csrf: html.match(/name="csrf" value="([^"]+)"/)![1], request: form.match(/name="approve" value="([^"]+)"/)![1] } : null;
};
const answer = (c: { csrf: string; request: string }, what: "approve" | "decline", send = bot()) => page({ csrf: c.csrf, [what]: c.request }, { send });

const sql = (s: string) => t.env.DB.prepare(s).run();
const active = () => t.env.DB.prepare("SELECT * FROM agent_webhooks").first<Record<string, string>>();
const pending = () => t.env.DB.prepare("SELECT * FROM webhook_requests").first<Record<string, string | null>>();
const events = async () => (await t.env.DB.prepare("SELECT data FROM events WHERE entity = 'agent' ORDER BY id").all<{ data: string }>()).results.map((r) => r.data).join("\n");
const store = () => new Store(t.env.DB, ws, { user: "system", now: () => new Date() });

before(async () => {
  t = await accessEnv("webhook-setup", { SECRETS_KEY: randomKey() });
  await page();
  await page(undefined, { email: SAM });
  ws = (await t.env.DB.prepare("SELECT workspace FROM workspace_emails WHERE email = ?1").bind(ALICE).first<{ workspace: string }>())!.workspace;
});
after(async () => t?.dispose());
beforeEach(async () => {
  calls = [];
  key = newAgentKey();
  for (const x of ["webhook_requests", "agent_webhooks", "agents", "mail", "events", "meta"]) await sql(`DELETE FROM ${x}`);
  await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at, created_at) VALUES ('agt_helper', ?1, 'helper', 'Helper', 'bot', ?2, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')").bind(ws, await hashToken(key)).run();
});

describe("setting it up", () => {
  test("the bot runs the command it was given, the owner approves once, and mail wakes it from then on", async () => {
    const asked = await ask();
    const script = asked.match(/```sh\n([\s\S]+?)\n```/)![1];
    const sealed = execFileSync("bash", ["-c", script], { env: { ...process.env, WEBHOOK_URL: A, WEBHOOK_KEY: "routine-key-a" } }).toString();
    const { text, refused } = await submit(A, sealed);
    assert.ok(!refused, text);
    assert.match(text, /\/messages/, "it says where the owner approves");
    assert.doesNotMatch(JSON.stringify(await pending()), /path-token|routine-key/, "sealed while it waits");
    assert.equal((await pending())!.setup, null, "the lock is thrown away once used");

    const c = (await card())!;
    assert.match(c.form, /helper/);
    assert.match(c.form, /aaaa/, "the end of the address");
    assert.doesNotMatch(c.form, /path-token|routine-key/);
    assert.equal(await active(), null, "nothing is on before the owner says so");

    const { status, html } = await answer(c, "approve");
    assert.equal(status, 200);
    assert.match(html, /helper[^<]*webhook is on/i);
    assert.deepEqual(calls, [{ url: A, auth: "Bearer routine-key-a" }], "one test wake");
    assert.equal(await card(), null);
    const said = await events();
    assert.match(said, /webhook requested[\s\S]*webhook approved/);
    assert.doesNotMatch(said, /path-token|routine-key|aaaa/);

    await mail({ action: "send", to: "helper", subject: "Hi", body: "Hello" }, "");
    await runCron(t.env, new Date(), bot());
    assert.equal(calls.length, 2);
  });

  test("declining keeps what was on, wakes nobody, and says so in history", async () => {
    await request();
    await answer((await card())!, "approve");
    calls = [];
    await request(B, "routine-key-b");
    const c = (await card())!;
    assert.match(c.form, /replac/i, "the card says it replaces the one that is on");
    const before = await active();
    await mail({ action: "send", to: "helper", subject: "Hi", body: "Hello" }, "");
    await runCron(t.env, new Date(), bot());
    assert.deepEqual(calls.map((x) => x.url), [A], "a waiting request changes nothing about the one that is on");
    calls = [];
    assert.match((await answer(c, "decline")).html, /declined/i);
    assert.equal((await active())!.url, before!.url);
    assert.equal(calls.length, 0);
    assert.equal(await card(), null);
    assert.match(await events(), /webhook declined/);
  });

  test("a waiting request alone never wakes anyone", async () => {
    await request();
    await mail({ action: "send", to: "helper", subject: "Hi", body: "Hello" }, "");
    await runCron(t.env, new Date(), bot());
    assert.equal(calls.length, 0);
  });

  test("approving says so when wake is off for the bot", async () => {
    await request();
    await sql("UPDATE agents SET wake_runner = 'off'");
    assert.match((await answer((await card())!, "approve")).html, /wake is off/i);
  });

  test("a test wake that fails is said, and the webhook stays on", async () => {
    await request();
    const { html } = await answer((await card())!, "approve", bot(401));
    assert.match(html, /HTTP 401/);
    assert.ok(await active());
  });
});

describe("who and what is refused", () => {
  test("a person, another kind of agent, or one waiting for approval", async () => {
    assert.ok((await mail({ action: "webhook" }, "")).refused, "a signed-in person without an agent key");
    await sql("UPDATE agents SET approved_at = NULL");
    assert.match((await mail({ action: "webhook" })).text, /approve/i);
    await sql("UPDATE agents SET approved_at = '2026-12-01T00:00:00Z', kind = 'claude-code'");
    assert.match((await mail({ action: "webhook" })).text, /bot/);
    assert.equal(await pending(), null);
  });

  test("another address than the locked one, a bad address or key, and something that isn't locked", async () => {
    const asked = await ask();
    for (const [url, sealed] of [
      [B, lock(asked, A, "routine-key-a")],
      ["https://evil.example.com/x", lock(asked, "https://evil.example.com/x", "routine-key-a")],
      [A, lock(asked, A, "two words")],
      [A, lock(asked, A, "")],
      [A, "routine-key-a"],
      [A, Buffer.alloc(384, 7).toString("base64")],
    ]) {
      const { text, refused } = await submit(url, sealed);
      assert.ok(refused, text);
      assert.doesNotMatch(text, /routine-key|two words/);
    }
    assert.ok((await mail({ action: "webhook", webhook_url: A })).refused, "one without the other");
    assert.equal(await card(), null);
    assert.ok(!(await submit(A, lock(asked, A, "routine-key-a"))).refused, "a mistake doesn't use up the lock");
  });

  test("only so many locks an hour", async () => {
    await ask();
    await sql("UPDATE webhook_requests SET asks = 10");
    assert.match((await mail({ action: "webhook" })).text, /hour/);
    await sql("UPDATE webhook_requests SET hour = '2026-01-01T00'");
    await ask();
  });

  test("only the person themselves, with the page's form token, answers a card", async () => {
    await request();
    const c = (await card())!;
    assert.equal((await page({ csrf: "x", approve: c.request })).status, 403);
    const sams = (await page(undefined, { email: SAM })).html;
    assert.doesNotMatch(sams, /class="ask"/);
    const { csrfToken } = await import("../src/settings");
    const { status } = await page({ csrf: await csrfToken(t.env.SECRETS_KEY!, SAM), approve: c.request }, { email: SAM });
    assert.equal(status, 400);
    assert.equal((await page({ csrf: c.csrf, request: c.request })).status, 405);
    assert.equal(await active(), null);
    assert.equal(calls.length, 0);
    assert.ok(await card());
  });
});

describe("old copies and old cards", () => {
  test("the same copy again changes nothing while it waits, and is refused after the answer", async () => {
    const sealed = await request();
    const was = await pending();
    const again = await submit(A, sealed);
    assert.ok(!again.refused);
    assert.match(again.text, /already waiting/);
    assert.deepEqual(await pending(), was, "the deadline too");
    for (const what of ["decline", "approve"] as const) {
      const old = await request();
      await answer((await card())!, what);
      assert.ok((await submit(A, old)).refused, what);
      assert.equal(await card(), null, what);
    }
  });

  test("a lock is good for 15 minutes, a card for 7 days", async () => {
    const sealed = lock(await ask(), A, "routine-key-a");
    const until = Date.parse((await pending())!.setup_until!) - Date.now();
    assert.ok(until > 14 * 60_000 && until <= 15 * 60_000);
    await sql("UPDATE webhook_requests SET setup_until = '2026-12-01T00:00:00.000Z'");
    assert.ok((await submit(A, sealed)).refused);
    await request();
    const c = (await card())!;
    await t.env.DB.prepare("UPDATE webhook_requests SET submitted_at = ?1").bind(new Date(Date.now() - 7 * 86_400_000 - 1000).toISOString()).run();
    assert.equal(await card(), null);
    assert.equal((await answer(c, "approve")).status, 400);
    assert.equal(await active(), null);
    await sql("UPDATE webhook_requests SET setup_until = '2026-12-01T00:00:00.000Z', hour = '2026-12-01T00'");
    await runCron(t.env, new Date(), bot());
    assert.equal(await pending(), null, "the cron throws the sealed copy away");
  });

  test("approving a card that a newer request replaced does nothing, and the newer one still waits", async () => {
    await request();
    const old = (await card())!;
    await request(B, "routine-key-b");
    const { status, html } = await answer(old, "approve");
    assert.equal(status, 400);
    assert.match(html, /class="ask"/);
    assert.equal((await answer(old, "decline")).status, 400);
    assert.equal(await active(), null);
    assert.equal(calls.length, 0);
    assert.match((await card())!.form, /bbbb/);
  });

  test("two taps at once: one approval, one test wake", async () => {
    await request();
    const c = (await card())!;
    const both = await Promise.all([answer(c, "approve"), answer(c, "approve")]);
    assert.deepEqual(both.map((x) => x.status).sort(), [200, 400]);
    assert.equal(calls.length, 1);
    assert.equal((await events()).match(/webhook approved/g)!.length, 1);
  });

  test("two copies sent at once: one card", async () => {
    const asked = await ask();
    const both = await Promise.all([submit(A, lock(asked, A, "routine-key-a")), submit(B, lock(asked, B, "routine-key-b"))]);
    assert.equal((await events()).match(/webhook requested/g)!.length, 1);
    assert.ok(both.some((x) => !x.refused && !/already waiting/.test(x.text)));
  });
});

describe("the request ends with the key or the registration", () => {
  const ends: Record<string, () => Promise<unknown>> = {
    "a key reset": async () => store().batch([store().setAgentKey("agt_helper", await hashToken(newAgentKey()))]),
    "a revoke": () => sql("UPDATE agents SET revoked_at = '2026-12-02T00:00:00Z'"),
    "a new registration of the address": async () => {
      await sql("UPDATE agents SET expires_at = '2026-12-02T00:00:00Z'");
      await store().batch(store().reuseAgent({ id: "agt_helper", slug: "helper" }, { key_hash: await hashToken(newAgentKey()), created_by: null, created_at: "2026-12-03T00:00:00Z" }));
      await sql("UPDATE agents SET expires_at = NULL");
    },
  };
  for (const [name, end] of Object.entries(ends)) {
    test(name, async () => {
      await request();
      const c = (await card())!;
      await ask(); // and a lock still open
      await end();
      assert.equal(await pending(), null);
      assert.equal((await answer(c, "approve")).status, 400);
      assert.equal(await active(), null);
      assert.equal(calls.length, 0);
    });
  }

  test("an expiry no cleanup has closed yet, and an approval taken back", async () => {
    for (const set of ["expires_at = '2026-12-02T00:00:00Z'", "expires_at = NULL, approved_at = NULL"]) {
      await sql("UPDATE agents SET expires_at = NULL, approved_at = '2026-12-01T00:00:00Z'");
      await request();
      const c = (await card())!;
      await sql(`UPDATE agents SET ${set}`);
      assert.equal(await card(), null, set);
      assert.equal((await answer(c, "approve")).status, 400, set);
      assert.equal(await active(), null, set);
    }
  });
});

test("saving or removing a webhook at /settings settles it: a card from before can't undo that", async () => {
  const headers = { "Cf-Access-Jwt-Assertion": await t.jwt(ALICE), origin: BASE };
  const caller = await identify(new Request(`${BASE}/settings`, { headers }), t.env);
  assert.ok(!(caller instanceof Response));
  const settings = async (fields: Record<string, string>) => {
    const html = await (await handleSettings(new Request(`${BASE}/settings`, { headers }), t.env, caller)).text();
    const body = new URLSearchParams({ csrf: html.match(/name="csrf" value="([^"]+)"/)![1], slug: "helper", since: "2026-12-01T00:00:00Z", ...fields }).toString();
    return (await handleSettings(new Request(`${BASE}/settings/agents/webhook`, { method: "POST", headers: { ...headers, "content-type": "application/x-www-form-urlencoded" }, body }), t.env, caller, bot())).text();
  };
  await request();
  let old = (await card())!;
  assert.match(await settings({ do: "save", url: B, key: "by-hand" }), /Webhook saved for \[helper\]/);
  const saved = await active();
  assert.equal((await answer(old, "approve")).status, 400);
  assert.deepEqual(await active(), saved);
  await request();
  old = (await card())!;
  assert.match(await settings({ do: "remove" }), /Webhook removed/);
  assert.equal((await answer(old, "approve")).status, 400);
  assert.equal(await active(), null);
  assert.equal(calls.length, 0);
});

describe("two calls for a lock that cross", () => {
  const helper = async () => (await store().agent("helper"))!;
  /** A call for a lock that is held up just before it writes, while `meanwhile` runs. */
  const slow = async (meanwhile: () => Promise<unknown>) => {
    const s = store(), write = s.putWebhookLock.bind(s);
    s.putWebhookLock = async (...a) => { await meanwhile(); return write(...a); };
    return setupWebhook(s, t.env.SECRETS_KEY!, BASE, await helper());
  };

  test("a slow one never replaces the lock the next holder of the key or the address got", async () => {
    const reset = async () => { key = newAgentKey(); await store().batch([store().setAgentKey("agt_helper", await hashToken(key))]); };
    const reuse = async () => {
      key = newAgentKey();
      await sql("UPDATE agents SET expires_at = '2026-12-02T00:00:00Z'");
      await store().batch(store().reuseAgent({ id: "agt_helper", slug: "helper" }, { key_hash: await hashToken(key), created_by: null, created_at: "2026-12-03T00:00:00Z" }));
      await sql("UPDATE agents SET expires_at = NULL");
    };
    for (const next of [reset, reuse]) {
      let asked = "";
      await assert.rejects(slow(async () => { await next(); asked = await ask(); }), /Call boxbook_mail/);
      assert.ok(!(await submit(A, lock(asked, A, "routine-key-a"))).refused);
    }
    await assert.rejects(slow(() => sql("UPDATE agents SET revoked_at = '2026-12-04T00:00:00Z'")), /Call boxbook_mail/);
    assert.equal(await pending(), null);
  });

  test("a call from the hour before never turns the count back", async () => {
    await ask();
    await sql("UPDATE webhook_requests SET hour = '2999-01-01T00'");
    const was = await pending();
    assert.match((await mail({ action: "webhook" })).text, /Call boxbook_mail/);
    assert.deepEqual(await pending(), was);
  });

  test("the hourly limit holds", async () => {
    await ask();
    await sql("UPDATE webhook_requests SET asks = 9");
    await assert.rejects(slow(() => ask()), /Call boxbook_mail/);
    assert.equal((await pending())!.asks, 10);
    assert.match((await mail({ action: "webhook" })).text, /hour/);
  });
});

// Last: it takes the workspace's people with it.
test("requests stay out of the export, and go with the workspace", async () => {
  await request();
  assert.doesNotMatch(JSON.stringify(await store().exportRows()), /webhook_requests|v1:|path-token/);
  await store().batch(store().deleteEverything().slice(0, -1));
  assert.equal(await pending(), null);
});
