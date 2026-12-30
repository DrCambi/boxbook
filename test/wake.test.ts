/**
 * Waking bots by webhook (src/wake.ts): which mail is due, one wake at a time, what each answer means,
 * the caps, and the form at /settings. Real local D1; the bot's endpoint is a function.
 * Run: npx tsx --test test/wake.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { runCron } from "../src/cron";
import { identify } from "../src/identity";
import worker from "../src/index";
import { randomKey } from "../src/secrets";
import { handleSettings } from "../src/settings";
import { Store } from "../src/store";
import { hashToken, newAgentKey } from "../src/tokens";
import { NO_ANSWER, WAKES_PER_DAY, WAKE_TRIES, saveWebhook, validWebhook, wakeBots } from "../src/wake";
import { BASE, accessEnv } from "./helpers";

const KEY = randomKey();
const HOST = "api2.cursor.sh";
const HOOKS = `https://${HOST}/automations/webhook`;
const URL_ = `${HOOKS}/path-token-1`;
const BEARER = "routine-key-1";
let t: Awaited<ReturnType<typeof accessEnv>>;
let clock: Date;
const min = (n: number) => { clock = new Date(clock.getTime() + n * 60_000); };
const store = (ws = "main") => new Store(t.env.DB, ws, { user: "system", now: () => clock });

let calls: Array<{ url: string; init: RequestInit }> = [];
/** A bot's endpoint that answers with each of `answers` in turn (a status, or an error to throw), then 200. */
const bot = (...answers: Array<number | Error>) => (async (url: string, init: RequestInit) => {
  calls.push({ url, init });
  const a = answers.shift() ?? 200;
  if (a instanceof Error) throw a;
  return new Response("secret body", { status: a });
}) as unknown as typeof fetch;
const wake = (send = bot(), ws = "main") => wakeBots(store(ws), KEY, send);
/** How many requests `f` made. */
const made = async (f: () => Promise<unknown>) => { const n = calls.length; await f(); return calls.length - n; };

/** The registration a save is for, as the settings page shows it. */
const reg = async (slug: string, ws = "main") => (await store(ws).agent(slug))!;
let n = 0;
async function agent(slug: string, o: { ws?: string; kind?: string; hook?: boolean; set?: string } = {}) {
  const ws = o.ws ?? "main";
  await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at, created_at) VALUES (?1, ?2, ?3, ?3, ?4, ?5, ?6, ?6)")
    .bind(`agt_${ws}_${slug}`, ws, slug, o.kind ?? "bot", `hash_${ws}_${slug}`, clock.toISOString()).run();
  if (o.hook !== false) await saveWebhook(store(ws), KEY, await reg(slug, ws), URL_, BEARER);
  if (o.set) await t.env.DB.prepare(`UPDATE agents SET ${o.set} WHERE id = ?1`).bind(`agt_${ws}_${slug}`).run();
}
async function mail(to: string, o: { ws?: string; at?: string } = {}) {
  const id = `m${++n}`;
  await store(o.ws).batch(store(o.ws).insertMail([{
    id, thread_id: id, message_id: id, to_agent: to, from_agent: "sender", subject: "Private subject", body: "Private body", reply_to: null, box: null, created_at: o.at ?? clock.toISOString(),
    read_at: null, done_at: null, archived_at: null, working_at: null, failed_at: null, result_of: null, from_client: null, from_declared: null, from_app: null,
  }]));
  return id;
}
const hook = (slug: string, ws = "main") => t.env.DB.prepare("SELECT * FROM agent_webhooks WHERE agent_id = ?1").bind(`agt_${ws}_${slug}`).first<Record<string, string | number | null>>();

before(async () => { t = await accessEnv("wake", { SECRETS_KEY: KEY }); });
after(async () => t?.dispose());
beforeEach(async () => {
  clock = new Date("2026-12-28T15:00:00.000Z");
  calls = [];
  for (const table of ["agent_webhooks", "agents", "mail"]) await t.env.DB.prepare(`DELETE FROM ${table}`).run();
});

describe("a wake", () => {
  test("posts the key and nothing about the mail, once", async () => {
    await agent("helper");
    await mail("helper");
    assert.equal(await made(wake), 1);
    const { url, init } = calls[0];
    assert.equal(url, URL_);
    assert.equal(new Headers(init.headers).get("authorization"), `Bearer ${BEARER}`);
    assert.deepEqual(JSON.parse(String(init.body)), { event: "mail.received", to: "helper" });
    assert.equal(init.redirect, "manual");
    assert.ok(init.signal, "it has a timeout");
    min(5);
    assert.equal(await made(wake), 0, "still unread, but the bot was told");
  });

  test("mail that lands mid-request, with an equal or earlier timestamp, gets one later wake and the first gets none", async () => {
    for (const [i, answer] of [200, new Error("timed out")].entries()) {
      for (const [j, skew] of [0, -5000].entries()) {
        const slug = `race-${i}${j}`;
        await agent(slug);
        await mail(slug);
        const at = new Date(clock.getTime() + skew).toISOString();
        const slow = (async (url: string, init: RequestInit) => {
          await mail(slug, { at });
          assert.equal(await made(() => wakeBots(store(), KEY, bot())), 0, "its own try is inside the first one's minute");
          return bot(answer)(url, init);
        }) as unknown as typeof fetch;
        assert.equal(await made(() => wakeBots(store(), KEY, slow)), 1);
        min(1);
        assert.equal(await made(wake), 1, `${slug}: the second mail`);
        min(1);
        assert.equal(await made(wake), 0, `${slug}: nothing twice`);
      }
    }
  });

  test("two at once: one request", async () => {
    await agent("helper");
    await mail("helper");
    assert.equal(await made(() => Promise.all([wake(), wake()])), 1);
  });

  test("a group send wakes every bot on it; another workspace's bot of the same name is left alone", async () => {
    await t.env.DB.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('other', 'Other')").run();
    await agent("one"); await agent("two"); await agent("one", { ws: "other" });
    await mail("one"); await mail("two");
    await wake();
    assert.deepEqual(calls.map((c) => JSON.parse(String(c.init.body)).to).sort(), ["one", "two"]);
    assert.equal(await made(() => wake(bot(), "other")), 0);
  });

  test("a crash after sending is not sent again, and says so", async () => {
    await agent("helper");
    await mail("helper");
    await store().claimWakes("crashed"); // the request went out, and nothing came back to record it
    assert.equal((await hook("helper"))!.result, NO_ANSWER);
    min(10);
    assert.equal(await made(wake), 0);
  });
});

describe("what an answer means", () => {
  test("429 and 5xx: no run started, so it is tried again until it works", async () => {
    await agent("helper");
    await mail("helper");
    const flaky = bot(429, 503);
    for (const [answer, result] of [["429", "HTTP 429"], ["503", "HTTP 503"], ["200", "delivered"]]) {
      assert.equal(await made(() => wake(flaky)), 1, answer);
      assert.equal((await hook("helper"))!.result, result);
      min(5);
    }
    assert.equal(await made(wake), 0);
    assert.equal((await hook("helper"))!.fails, 0);
  });

  test("no answer, or a gateway's timeout: a run may have started, so it isn't resent; newer mail wakes again", async () => {
    for (const [i, answer] of [new Error(`connect ${URL_}`), 504, 524].entries()) {
      await agent(`quiet-${i}`);
      await mail(`quiet-${i}`);
      await wake(bot(answer));
      assert.equal((await hook(`quiet-${i}`))!.result, NO_ANSWER);
      min(5);
      assert.equal(await made(wake), 0);
      await mail(`quiet-${i}`);
      assert.equal(await made(wake), 1);
    }
  });

  test("a refused key, a redirect and a spent retry budget stop until newer mail", async () => {
    for (const status of [401, 302]) {
      await agent(`stop-${status}`);
      await mail(`stop-${status}`);
      await wake(bot(status));
      assert.equal((await hook(`stop-${status}`))!.result, `HTTP ${status}`);
      min(5);
      assert.equal(await made(wake), 0);
    }
    await agent("down");
    await mail("down");
    const down = bot(...Array<number>(WAKE_TRIES + 5).fill(503));
    const tries = await made(async () => { for (let i = 0; i < WAKE_TRIES + 5; i++, min(5)) await wake(down); });
    assert.equal(tries, WAKE_TRIES);
    await mail("down");
    assert.equal(await made(wake), 1);
    assert.equal((await hook("down"))!.result, "delivered");
  });

  test("an answer still counts when its body can't be thrown away", async () => {
    await agent("helper");
    await mail("helper");
    const stuck = (async () => new Response(new ReadableStream({ cancel() { throw new Error("stuck"); } }), { status: 503 })) as unknown as typeof fetch;
    await wake(stuck);
    assert.equal((await hook("helper"))!.result, "HTTP 503");
    min(5);
    assert.equal(await made(wake), 1);
  });

  test("newer mail gets its own tries, not what a failing one left over", async () => {
    const down = bot(...Array<number>(200).fill(503));
    for (const gone of ["read_at", "archived_at"]) {
      const slug = `budget-${gone.slice(0, 4)}`;
      await agent(slug);
      const a = await mail(slug);
      for (let i = 1; i < WAKE_TRIES; i++, min(5)) assert.equal(await made(() => wake(down)), 1);
      await t.env.DB.prepare(`UPDATE mail SET ${gone} = 'x' WHERE id = ?1`).bind(a).run();
      await mail(slug);
      const tries = await made(async () => { for (let i = 0; i < WAKE_TRIES + 3; i++, min(5)) await wake(down); });
      assert.equal(tries, WAKE_TRIES, gone);
    }
    // Mail that lands during the last try is told about too, and older mail left behind gets no second round.
    await agent("last");
    const older = await mail("last");
    const newer = await mail("last");
    for (let i = 1; i < WAKE_TRIES; i++, min(5)) await wake(down);
    await t.env.DB.prepare("UPDATE mail SET read_at = 'x' WHERE id = ?1").bind(newer).run();
    assert.ok(older);
    await wakeBots(store(), KEY, (async (u: string, i: RequestInit) => (await mail("last"), down(u, i))) as unknown as typeof fetch);
    min(5);
    assert.equal(await made(wake), 1);
    assert.equal((await hook("last"))!.result, "delivered");
  });

  test("saving a webhook again keeps the caps and what the bot was told, and drops a late answer to the old one", async () => {
    await agent("helper");
    await mail("helper");
    await wakeBots(store(), KEY, (async () => {
      await saveWebhook(store(), KEY, await reg("helper"), `${HOOKS}/new`, "new-key");
      return new Response("", { status: 401 });
    }) as unknown as typeof fetch);
    assert.equal((await hook("helper"))!.result, NO_ANSWER, "the 401 was the old key's");
    assert.equal((await hook("helper"))!.day_count, 1);
    min(5);
    assert.equal(await made(wake), 0, "the same mail doesn't start a second run");
    await mail("helper");
    assert.equal(await made(wake), 1);
    assert.equal(calls.at(-1)!.url, `${HOOKS}/new`);
    await mail("helper");
    await saveWebhook(store(), KEY, await reg("helper"), URL_, BEARER);
    assert.equal(await made(wake), 0, "still one a minute");
  });
});

describe("who and what is left alone", () => {
  test("an agent with wake off, waiting for approval, revoked, expired, or not a bot", async () => {
    for (const [i, set] of ["wake_runner = 'off'", "approved_at = NULL", "revoked_at = '2026-12-01T00:00:00.000Z'", "expires_at = '2026-12-28T15:00:00.000Z'", "kind = 'codex'"].entries()) {
      await agent(`no-${i}`, { set });
      await mail(`no-${i}`);
      assert.equal(await made(wake), 0, set);
    }
  });

  test("mail that was read or retracted, or a wake turned off, between two tries", async () => {
    for (const [i, sql] of ["UPDATE mail SET read_at = 'x'", "UPDATE mail SET archived_at = 'x'", "UPDATE agents SET wake_runner = 'off'"].entries()) {
      await agent(`late-${i}`);
      await mail(`late-${i}`);
      assert.equal(await made(() => wake(bot(503))), 1);
      await t.env.DB.prepare(sql).run();
      min(5);
      assert.equal(await made(wake), 0, sql);
    }
  });

  test("a loop: one wake a minute, and a daily cap that starts over the next day", async () => {
    await agent("chatty");
    await mail("chatty");
    await wake();
    await mail("chatty");
    assert.equal(await made(wake), 0, "within the minute");
    await t.env.DB.prepare("UPDATE agent_webhooks SET day_count = ?1").bind(WAKES_PER_DAY - 1).run();
    min(1);
    assert.equal(await made(wake), 1, "the last one today");
    await mail("chatty");
    min(5);
    assert.equal(await made(wake), 0, "over the cap");
    min(24 * 60);
    assert.equal(await made(wake), 1);
    assert.equal((await hook("chatty"))!.day_count, 1);
  });
});

describe("the end of a webhook", () => {
  test("revoking or expiring an agent ends it for good; a new holder of the address never gets it", async () => {
    await agent("gone", { set: "revoked_at = '2026-12-28T14:00:00.000Z'" });
    await t.env.DB.prepare("UPDATE agents SET revoked_at = NULL WHERE slug = 'gone'").run(); // back before any sweep, as undoing an undo does
    await mail("gone");
    assert.equal(await made(wake), 0);
    await agent("lapsed", { set: "expires_at = '2026-12-28T14:00:00.000Z'" });
    await agent("stays");
    await agent("reused", { set: "expires_at = '2026-12-28T14:00:00.000Z'" });
    await store().batch(store().reuseAgent({ id: "agt_main_reused", slug: "reused" }, { key_hash: "h2", created_by: null, created_at: clock.toISOString() }));
    assert.equal(await hook("reused"), null, "before any sweep");
    await store().expireAgents();
    assert.deepEqual([await hook("gone"), await hook("lapsed")], [null, null]);
    assert.ok(await hook("stays"));
  });

  test("a save meant for an agent that has since ended, or whose address someone else took, does nothing", async () => {
    await agent("temp", { hook: false, set: "expires_at = '2026-12-28T15:30:00.000Z'" });
    const before = await reg("temp");
    min(60);
    await assert.rejects(saveWebhook(store(), KEY, before, URL_, BEARER), Store.GUARD_FAILED);
    await store().batch(store().reuseAgent({ id: before.id, slug: "temp" }, { key_hash: "h3", created_by: null, created_at: clock.toISOString() }));
    await t.env.DB.prepare("UPDATE agents SET expires_at = NULL WHERE slug = 'temp'").run();
    await assert.rejects(saveWebhook(store(), KEY, before, URL_, BEARER), Store.GUARD_FAILED);
    assert.equal(await hook("temp"), null);
    await saveWebhook(store(), KEY, await reg("temp"), URL_, BEARER);
    assert.ok(await hook("temp"));
  });

  test("the cron asks the time for each workspace: a bot that expired while an earlier one was slow isn't woken", async () => {
    await t.env.DB.prepare("INSERT OR IGNORE INTO workspaces (slug, name) VALUES ('other', 'Other')").run();
    await agent("slow");
    await agent("brief", { ws: "other", set: "expires_at = '2026-12-28T15:00:30.000Z'" });
    await mail("slow"); await mail("brief", { ws: "other" });
    const real = Date.now;
    let ahead = 0;
    Date.now = () => real() + ahead;
    try {
      const slow = bot();
      assert.equal(await made(() => runCron(t.env, clock, (async (u: string, i: RequestInit) => ((ahead += 60_000), slow(u, i))) as unknown as typeof fetch)), 1);
    } finally {
      Date.now = real;
    }
    assert.deepEqual(calls.map((c) => JSON.parse(String(c.init.body)).to), ["slow"]);
  });

  test("the cron's own cleanup counts too: a bot that expired during it isn't woken", async () => {
    await agent("brief", { set: "expires_at = '2026-12-28T15:00:05.000Z'" });
    await mail("brief");
    const real = Date.now;
    let ahead = 0;
    Date.now = () => real() + ahead;
    const DB = { prepare: (sql: string) => (/DELETE FROM request_counts/.test(sql) && (ahead = 10_000), t.env.DB.prepare(sql)), batch: (b: D1PreparedStatement[]) => t.env.DB.batch(b) } as unknown as D1Database;
    try {
      assert.equal(await made(() => runCron({ ...t.env, DB }, clock, bot())), 0);
      assert.equal(ahead, 10_000, "the cleanup ran, and took its time");
    } finally {
      Date.now = real;
    }
  });

  test("the URL and key are sealed to their agent and field, and stay out of the export", async () => {
    await agent("helper"); await agent("second", { hook: false });
    const row = (await hook("helper"))!;
    assert.match(String(row.url), /^v1:/);
    assert.doesNotMatch(JSON.stringify(row), new RegExp(`${HOST}|path-token|${BEARER}`));
    // Moved to another agent, or swapped, they don't open: nothing is sent, and the owner is told why.
    for (const [url, key] of [[row.url, row.key], [row.key, row.url]]) {
      await t.env.DB.prepare("INSERT OR REPLACE INTO agent_webhooks (workspace, agent_id, url, key) VALUES ('main', 'agt_main_second', ?1, ?2)").bind(url, key).run();
      await mail("second");
      assert.equal(await made(wake), 0);
      assert.match(String((await hook("second"))!.result), /save it again/);
    }
    assert.doesNotMatch(JSON.stringify(await store().exportRows()), /agent_webhooks|v1:|path-token/);
    await store().batch(store().deleteEverything().slice(0, -1)); // all but the workspace itself, which the other tests need
    assert.equal(await hook("helper"), null);
  });
});

describe("through the Worker", () => {
  const OWNER = "alice@example.com";
  let ws: string;
  let send: string;
  const waiting: Promise<unknown>[] = [];
  const exec = { waitUntil: (p: Promise<unknown>) => void waiting.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const mcp = async (args: Record<string, unknown>, ctx?: ExecutionContext) => {
    const res = await worker.fetch(new Request(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": await t.jwt(OWNER), "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boxbook_mail", arguments: args } }),
    }), t.env, ctx);
    const text = await res.text();
    assert.ok(!/"isError":true/.test(text), text);
    return text;
  };
  /** Run `f` with the bot's endpoint standing in for the network, then everything it left running. */
  const online = async (f: () => Promise<unknown>) => {
    const real = globalThis.fetch;
    const fake = bot();
    globalThis.fetch = ((u: string | URL | Request, i?: RequestInit) => (String(u).includes(HOST) ? fake(String(u), i!) : real(u, i))) as typeof fetch;
    try {
      return await made(async () => { await f(); await Promise.all(waiting.splice(0)); });
    } finally {
      globalThis.fetch = real;
    }
  };
  const settings = async (path: string, fields: Record<string, string> = {}, sender = bot()) => {
    const headers = { "Cf-Access-Jwt-Assertion": await t.jwt(OWNER) };
    const caller = await identify(new Request(`${BASE}/settings`, { headers }), t.env);
    assert.ok(!(caller instanceof Response));
    const page = await (await handleSettings(new Request(`${BASE}/settings`, { headers }), t.env, caller)).text();
    if (path === "/settings") return page;
    const csrf = page.match(/name="csrf" value="([^"]+)"/)![1];
    if (fields.slug && !("since" in fields)) fields = { ...fields, since: page.match(new RegExp(`name="slug" value="${fields.slug}"><input type="hidden" name="since" value="([^"]*)"`))?.[1] ?? "" };
    return (await handleSettings(new Request(`${BASE}${path}`, { method: "POST", headers: { ...headers, origin: BASE, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, ...fields }).toString() }), t.env, caller, sender)).text();
  };
  const events = async () => JSON.stringify((await t.env.DB.prepare("SELECT data FROM events WHERE workspace = ?1").bind(ws).all()).results);

  beforeEach(async () => {
    clock = new Date();
    const caller = await identify(new Request(`${BASE}/settings`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt(OWNER) } }), t.env);
    assert.ok(!(caller instanceof Response));
    ws = caller.workspace.slug;
    await agent("helper", { ws, hook: false });
    send = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at) VALUES ('agt_sender', ?1, 'sender', 'Sender', 'other', ?2, '2026-12-01T00:00:00Z')").bind(ws, await hashToken(send)).run();
  });

  test("a send and a result wake the bot in the background; without a background the cron does", async () => {
    await saveWebhook(store(ws), KEY, await reg("helper", ws), URL_, BEARER);
    assert.equal(await online(() => mcp({ action: "send", agent_key: send, to: "helper", subject: "Hi", body: "Hello" }, exec)), 1);
    // The bot asks something back and gets a result.
    const helperKey = newAgentKey();
    await t.env.DB.prepare("UPDATE agents SET key_hash = ?1 WHERE id = ?2").bind(await hashToken(helperKey), `agt_${ws}_helper`).run();
    const id = (await mcp({ action: "send", agent_key: helperKey, to: "sender", subject: "Q", body: "?" })).match(/msg_[a-z0-9]+/)![0];
    await t.env.DB.prepare("UPDATE agent_webhooks SET tried_at = '2026-12-01T00:00:00.000Z'").run();
    assert.equal(await online(() => mcp({ action: "done", agent_key: send, message: id, result: "42" }, exec)), 1);
    await mcp({ action: "send", agent_key: send, to: "helper", subject: "Later", body: "Hello" });
    assert.equal(await made(() => runCron(t.env, new Date(Date.now() + 5 * 60_000), bot())), 1);
    assert.doesNotMatch(await events(), /path-token|routine-key/);
  });

  test("/settings saves, tests and removes a webhook without ever showing it", async () => {
    const at = "/settings/agents/webhook";
    assert.match(await settings(at, { slug: "helper", do: "save", url: "https://evil.example.com/x", key: BEARER }), /doesn&#39;t look like/);
    assert.match(await settings(at, { slug: "helper", do: "save", url: URL_, key: "" }), /both/);
    assert.match(await settings(at, { slug: "sender", do: "save", url: URL_, key: BEARER }), /Only a bot/);
    assert.match(await settings(at, { slug: "helper", do: "test" }), /no webhook/);
    let page = await settings(at, { slug: "helper", do: "save", url: URL_, key: BEARER });
    assert.match(page, /Webhook saved for \[helper\]/);
    // A page from before the address changed hands (or with no registration in it) can't touch the new holder.
    for (const [path, fields] of [[at, { do: "save", url: URL_, key: "other" }], [at, { do: "test" }], [at, { do: "remove" }], ["/settings/agents/reset", {}], ["/settings/agents/revoke", {}]] as const) {
      assert.equal(await made(async () => { page = await settings(path, { slug: "helper", since: "2026-01-01T00:00:00.000Z", ...fields }); }), 0);
      assert.match(page, /registered again since/, path);
    }
    assert.match(await settings(at, { slug: "helper", since: "", do: "remove" }), /registered again since/);
    await t.env.DB.prepare("UPDATE agents SET wake_runner = 'off' WHERE slug = 'helper'").run();
    assert.match(await settings(at, { slug: "helper", do: "save", url: URL_, key: BEARER }), /Webhook saved for \[helper\]\. Wake is off/);
    await t.env.DB.prepare("UPDATE agents SET wake_runner = 'claude-code' WHERE slug = 'helper'").run();
    assert.doesNotMatch(page, /path-token|routine-key/);
    // A test goes out at once and doesn't count as having told the bot about its mail.
    await mail("helper", { ws });
    assert.equal(await made(async () => { page = await settings(at, { slug: "helper", do: "test" }); }), 1);
    assert.match(page, /Test wake sent to \[helper\]/);
    assert.equal(await made(async () => { page = await settings(at, { slug: "helper", do: "test" }, bot(401)); }), 1);
    assert.match(page, /HTTP 401/);
    assert.equal(await made(() => wake(bot(), ws)), 1);
    assert.match(await settings("/settings"), /Last wake: delivered/);
    assert.match(await settings(at, { slug: "helper", do: "remove" }), /Webhook removed from \[helper\]/);
    assert.equal(await hook("helper", ws), null);
    assert.doesNotMatch(await events(), /path-token|routine-key/);
  });
});

test("a migration that rebuilds the mail table keeps its rowid order, which the wakes go by", () => {
  for (const f of readdirSync("migrations").filter((x) => x > "0021")) {
    const sql = readFileSync(`migrations/${f}`, "utf8");
    if (/DROP TABLE (IF EXISTS )?mail\b/i.test(sql)) assert.match(sql, /FROM mail\s+ORDER BY rowid/i, f);
  }
});

test("only a Grok Bot's webhook address is accepted, and nothing else on that host", () => {
  assert.ok(validWebhook(URL_));
  assert.ok(validWebhook(`${HOOKS}/0b1c2d3e-0000-4000-8000-000000000000`));
  const bad = ["", "x", HOOKS, `${HOOKS}/`, `https://${HOST}/`, `https://${HOST}/other/x`, `${HOOKS}/../../other`, `${HOOKS}/%2e%2e`, `${HOOKS}/a/b`, `${HOOKS}/a?b=c`, `${HOOKS}/a#b`, URL_.replace("https", "http"),
    URL_.replace(HOST, `${HOST}.evil.example.com`), URL_.replace(HOST, "api2xcursor.sh"), URL_.replace(HOST, `a:b@${HOST}`), URL_.replace(HOST, `${HOST}:8443`), URL_.replace(HOST, "127.0.0.1"), `https://evil.example.com/${URL_}`, `${URL_}\nx`];
  for (const url of bad) assert.ok(!validWebhook(url), url);
});
