/**
 * /messages (src/messages.ts): the owner's mailbox as a page. Requests go through the Worker's fetch handler
 * with Access-shaped sign-ins, on a real local D1.
 * Run: npx tsx --test test/messages.test.ts
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index";
import { randomKey } from "../src/secrets";
import { renderWorkspace } from "../src/export";
import { csrfToken } from "../src/settings";
import { Store } from "../src/store";
import { hashToken, newAgentKey } from "../src/tokens";
import { BASE, accessEnv } from "./helpers";

const ALICE = "alice@example.com";
const SAM = "sam@example.com";
const APP = { client_id: "1a2b3c4d-0000-4000-8000-000000000001", client_redirect_uri: "https://messages.ai/api/mcp/auth_callback" };
let t: Awaited<ReturnType<typeof accessEnv>>;
let ws: string;
const keys: Record<string, string> = {};
const waiting: Promise<unknown>[] = [];
const exec = { waitUntil: (p: Promise<unknown>) => void waiting.push(p), passThroughOnException() {} } as unknown as ExecutionContext;

const get = async (path: string, email = ALICE, headers: Record<string, string> = {}) => {
  const res = await worker.fetch(new Request(`${BASE}${path}`, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt(email), ...headers }, redirect: "manual" }), t.env, exec);
  return { status: res.status, headers: res.headers, html: await res.text() };
};
const hidden = (html: string, name: string) => html.match(new RegExp(`name="${name}"[^>]* value="([^"]+)"`))?.[1] ?? "";
const post = async (path: string, fields: Record<string, string | string[]>, o: { email?: string; origin?: string; headers?: Record<string, string> } = {}) => {
  const res = await worker.fetch(new Request(`${BASE}${path}`, {
    method: "POST", redirect: "manual",
    headers: { "Cf-Access-Jwt-Assertion": await t.jwt(o.email ?? ALICE), origin: o.origin ?? BASE, "content-type": "application/x-www-form-urlencoded", ...o.headers },
    body: new URLSearchParams(Object.entries(fields).flatMap(([k, v]) => [v].flat().map((x) => [k, x]))).toString(),
  }), t.env, exec);
  return { status: res.status, location: res.headers.get("location") ?? "", html: await res.text() };
};
/** Fill in the form of the page at `path` and send it, as a browser does. */
const write = async (path: string, fields: Record<string, string | string[]>, email = ALICE) => {
  const { html } = await get(path, email);
  return post(path, { ...formOf(html), ...fields, ...(fields.to ? { to: [fields.to].flat().map((x) => pick(html, x)) } : {}) }, { email });
};
const formOf = (html: string): Record<string, string> => Object.fromEntries([...html.matchAll(/<input type="hidden" name="(\w+)" value="([^"]*)"/g)].map((m) => [m[1], m[2]]));
/** The value of `slug` in the page's list of agents; an address that isn't in it is sent as is. */
const pick = (html: string, slug: string) => html.match(new RegExp(`type="checkbox" name="to" value="(${slug}@[^"]+)"`))?.[1] ?? slug;
/** The mail tool as an agent (`slug`), or as the signed-in person through a connected app. */
const mcp = async (args: Record<string, unknown>, slug?: string, tool = "boxbook_mail", refused = false) => {
  const res = await worker.fetch(new Request(`${BASE}/mcp`, {
    method: "POST",
    headers: { "Cf-Access-Jwt-Assertion": await t.jwt(ALICE, APP), "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: { ...args, ...(slug ? { agent_key: keys[slug] } : {}) } } }),
  }), t.env);
  const text = await res.text();
  assert.equal(/"isError":true/.test(text), refused, text);
  return { text, id: text.match(/Sent (msg_[a-z0-9]+)/)?.[1] ?? "", thread: text.match(/thread (msg_[a-z0-9]+)/)?.[1] ?? "" };
};
const rows = async () => (await t.env.DB.prepare("SELECT * FROM mail WHERE workspace = ?1 ORDER BY rowid").bind(ws).all<Record<string, string | null>>()).results;

before(async () => {
  t = await accessEnv("messages", { SECRETS_KEY: randomKey() });
  await get("/messages"); // signs both people up
  await get("/messages", SAM);
  ws = (await t.env.DB.prepare("SELECT workspace FROM workspace_emails WHERE email = ?1").bind(ALICE).first<{ workspace: string }>())!.workspace;
  for (const slug of ["helper", "builder"]) {
    keys[slug] = newAgentKey();
    await t.env.DB.prepare("INSERT INTO agents (id, workspace, slug, name, kind, key_hash, approved_at) VALUES (?1, ?2, ?3, ?4, 'bot', ?5, '2026-12-01T00:00:00Z')").bind(`agt_${slug}`, ws, slug, `The <b>${slug}</b>`, await hashToken(keys[slug])).run();
  }
});
after(async () => t?.dispose());
beforeEach(async () => void (await t.env.DB.batch(["mail", "events", "meta"].map((x) => t.env.DB.prepare(`DELETE FROM ${x}`)))));

describe("reading", () => {
  test("mail checks and online activity are independent in the list, chat and picker", async () => {
    const { thread } = await mcp({ action: "send", to: "owner", subject: "Hello", body: "Hi" }, "helper");
    const old = "2024-01-02T01:15:00.000Z"; // Jan 1, 8:15 PM in the workspace
    await t.env.DB.prepare("UPDATE agents SET last_seen_at = ?2, last_checked_at = ?2 WHERE workspace = ?1 AND slug = 'helper'").bind(ws, old).run();
    for (const path of ["/messages", "/messages/new", `/messages/${thread}`]) {
      const { html } = await get(path);
      assert.ok(html.includes("Offline · Mail checked Jan 1, 8:15 PM"), path);
    }
    const { html } = await get(`/messages/${thread}`);
    assert.ok(html.includes("Last mail check · Jan 1, 2024, 8:15 PM EST"));
    assert.ok(!(await get("/messages/new", SAM)).html.includes("Mail checked Jan 1"));
    await mcp({ action: "me" }, "helper");
    assert.ok((await get("/messages")).html.includes("Online · Mail checked Jan 1, 8:15 PM"));
    await mcp({ action: "peek" }, "helper");
    assert.ok((await get(`/messages/${thread}`)).html.includes("Online · Mail checked just now"));
  });

  test("group activity lists each mailbox, including never checked and revoked, without checking mail", async () => {
    const { thread } = await mcp({ action: "send", to: ["owner", "builder"], subject: "Group", body: "Hello" }, "helper");
    await t.env.DB.prepare("UPDATE agents SET last_checked_at = NULL, last_seen_at = '2024-01-01T00:00:00Z' WHERE workspace = ?1 AND slug = 'builder'").bind(ws).run();
    const path = `/messages/${thread}`;
    const { html } = await get(path);
    assert.ok(html.includes("1 of 2 online"));
    assert.ok(html.includes("Last mail check · Never"));
    assert.ok((await get("/messages/new")).html.includes("Offline · Mail never checked"));
    assert.equal((await rows()).find((r) => r.to_agent === "builder")?.read_at, null);
    await t.env.DB.prepare("UPDATE agents SET revoked_at = ?2 WHERE workspace = ?1 AND slug = 'helper'").bind(ws, new Date().toISOString()).run();
    try {
      const changed = (await get(path)).html;
      assert.ok(changed.includes("0 of 2 online"));
      assert.ok(changed.includes("helper (revoked)"));
    } finally {
      await t.env.DB.prepare("UPDATE agents SET revoked_at = NULL WHERE workspace = ?1 AND slug = 'helper'").bind(ws).run();
    }
  });

  test("lists the owner's conversations, newest and unread first, and none that agents have among themselves", async () => {
    await mcp({ action: "send", to: "builder", subject: "Between agents", body: "Private to them" }, "helper");
    const a = await mcp({ action: "send", to: "owner", subject: "Roof quote", body: "It came in" }, "helper");
    const { html, status, headers } = await get("/messages");
    assert.equal(status, 200);
    assert.match(html, new RegExp(`href="/messages/${a.thread}[^"]*"`));
    assert.match(html, /Roof quote/);
    assert.match(html, /class="badge"[^>]*>1</);
    assert.match(html, /helper[\s\S]*It came in/, "who it is with, and the last message");
    assert.doesNotMatch(html, /Between agents|Private to them/);
    assert.match(headers.get("content-security-policy")!, /default-src 'none'.*script-src 'nonce-[^']+'/);
    assert.equal(headers.get("cache-control"), "no-store");
    assert.doesNotMatch((await get("/messages", SAM)).html, /Roof quote/, "another person's Boxbook");
  });

  test("the list previews the message the chat ends with, also when two came in the same instant", async () => {
    const { thread, id } = await mcp({ action: "send", to: "owner", subject: "Plan", body: "Earlier one" }, "helper");
    await mcp({ action: "send", reply_to: id, to: "owner", body: "Later one" }, "helper");
    for (const [row, body] of [["mail_zzz", "Later one"], ["mail_aaa", "Earlier one"]]) {
      await t.env.DB.prepare("UPDATE mail SET created_at = '2026-12-29T10:00:00.000Z', id = ?1 WHERE thread_id = ?2 AND body = ?3").bind(row, thread, body).run();
    }
    assert.match((await get(`/messages/${thread}`)).html, /Earlier one[\s\S]*Later one/);
    const { html } = await get("/messages");
    assert.match(html, /Later one/);
    assert.doesNotMatch(html, /Earlier one/);
  });

  test("opening a conversation shows it as text and marks the owner's copies read, nobody else's", async () => {
    const { thread } = await mcp({ action: "send", to: ["owner", "builder"], subject: "<img src=x>", body: "<script>alert(1)</script>\nline two" }, "helper");
    const { html } = await get(`/messages/${thread}`);
    assert.match(html, /&#60;script&#62;alert\(1\)&#60;\/script&#62;\nline two/);
    assert.doesNotMatch(html, /<script>alert|<img src=x|<b>helper/);
    const read = Object.fromEntries((await rows()).map((r) => [r.to_agent, !!r.read_at]));
    assert.deepEqual(read, { owner: true, builder: false });
    assert.doesNotMatch((await get("/messages")).html, /class="badge"[^>]*>1</);
  });

  test("a conversation the owner isn't on, someone else's, a retracted one or a made-up one is not found", async () => {
    const between = await mcp({ action: "send", to: "builder", subject: "Between agents", body: "x" }, "helper");
    const mine = await mcp({ action: "send", to: "owner", subject: "Mine", body: "x" }, "helper");
    assert.equal((await get(`/messages/${between.thread}`)).status, 404);
    assert.equal((await get(`/messages/${mine.thread}`, SAM)).status, 404);
    assert.equal((await get("/messages/msg_000000000000")).status, 404);
    assert.equal((await write("/messages/new", { text: "x", to: "helper" })).status, 303);
    assert.equal((await post(`/messages/${between.thread}`, { csrf: hidden((await get("/messages/new")).html, "csrf"), text: "let me in" })).status, 404);
    await t.env.DB.prepare("UPDATE mail SET archived_at = 'x' WHERE thread_id = ?1").bind(mine.thread).run();
    assert.equal((await get(`/messages/${mine.thread}`)).status, 404);
  });
});

describe("all chats", () => {
  const ALL = "?show=all";

  test("the list has a switch: only the owner's chats, or every agent's too", async () => {
    const between = await mcp({ action: "send", to: "builder", subject: "Between agents", body: "Which roof?" }, "helper");
    const mine = await mcp({ action: "send", to: "owner", subject: "Roof quote", body: "It came in" }, "helper");
    const own = (await get("/messages")).html;
    assert.match(own, /<a href="\/messages" aria-current="page">Mine<\/a><a href="\/messages\?show=all">All<\/a>/);
    assert.doesNotMatch(own, /Between agents/);
    const { html } = await get(`/messages${ALL}`);
    assert.match(html, /<a href="\/messages">Mine<\/a><a href="\/messages\?show=all" aria-current="page">All<\/a>/);
    assert.match(html, new RegExp(`href="/messages/${between.thread}\\?show=all"[\\s\\S]*builder, helper[\\s\\S]*helper: Which roof\\?`));
    assert.match(html, new RegExp(`href="/messages/${mine.thread}\\?show=all"`));
    assert.equal(html.match(/class="badge"/g)?.length, 1, "only the owner's own unread mail counts as new");
    assert.doesNotMatch((await get(`/messages${ALL}`, SAM)).html, /Between agents|Roof quote/, "another person's Boxbook");
  });

  test("a chat between agents is there to read, and nothing in it changes", async () => {
    const { thread } = await mcp({ action: "send", to: "builder", subject: "Between agents", body: "<script>alert(1)</script>" }, "helper");
    const { html, status } = await get(`/messages/${thread}${ALL}`);
    assert.equal(status, 200);
    assert.match(html, /&#60;script&#62;alert\(1\)/);
    assert.match(html, /You're not in this chat, so you can only read it\./);
    assert.match(html, /class="tap back" href="\/messages\?show=all"/);
    assert.doesNotMatch(html, /<form|<textarea|name="to"/);
    assert.deepEqual((await rows()).map((r) => r.read_at), [null], "the agent still gets it as new");
    const csrf = hidden((await get("/messages/new")).html, "csrf");
    for (const field of ["text", "name"]) assert.equal((await post(`/messages/${thread}${ALL}`, { csrf, [field]: "x" })).status, 404);
    assert.equal((await rows()).length, 1);
    assert.equal((await get(`/messages/${thread}${ALL}`, SAM)).status, 404);
    await t.env.DB.prepare("UPDATE mail SET archived_at = 'x'").run();
    assert.equal((await get(`/messages/${thread}${ALL}`)).status, 404, "retracted");
  });

  test("in a group, an answer one agent gave another shows only in the All view", async () => {
    const { thread, id } = await mcp({ action: "send", to: ["owner", "builder"], subject: "Roof", body: "Price?" }, "helper");
    await mcp({ action: "done", message: id, result: "About 900" }, "builder");
    assert.doesNotMatch((await get(`/messages/${thread}`)).html, /About 900/);
    const { html } = await get(`/messages/${thread}${ALL}`);
    assert.match(html, /builder to helper[\s\S]*About 900/);
    assert.match(html, /<textarea/, "the owner is in this one, and can write");
    const mine = await write(`/messages/${thread}`, { text: "And the gutters?" });
    assert.equal(mine.status, 303);
    const asked = (await rows()).find((r) => r.body === "And the gutters?" && r.to_agent === "builder")!;
    await mcp({ action: "done", message: asked.message_id, result: "About 300" }, "builder");
    await t.env.DB.prepare("DELETE FROM mail WHERE message_id = ?1").bind(asked.message_id).run(); // so the two answers follow each other
    assert.match((await get(`/messages/${thread}${ALL}`)).html, /builder to helper · [^<]*<[\s\S]*About 900[\s\S]*class="from">builder · [^<]*<[\s\S]*About 300/, "an answer to someone else gets its own heading");
    const sent = await write(`/messages/${thread}${ALL}`, { text: "Thanks" });
    assert.equal(sent.location, `/messages/${thread}${ALL}`);
  });
});

describe("groups", () => {
  test("several agents picked for a new chat share one conversation", async () => {
    const res = await write("/messages/new", { to: ["helper", "builder"], text: "Hello both" });
    assert.equal(res.status, 303);
    const sent = await rows();
    assert.deepEqual(sent.map((r) => r.to_agent), ["builder", "helper"]);
    assert.equal(new Set(sent.map((r) => r.message_id)).size, 1);
    assert.match((await get("/messages")).html, /builder, helper[\s\S]*You: Hello both/);
  });

  test("adding an agent to a chat sends the message to everyone, the new one included", async () => {
    const { thread } = await mcp({ action: "send", to: "owner", subject: "Plan", body: "Go?" }, "helper");
    const { html } = await get(`/messages/${thread}`);
    assert.match(html, /can read the whole conversation/);
    assert.equal(pick(html, "helper"), "helper", "already in it");
    const f = formOf(html);
    assert.equal((await post(`/messages/${thread}`, { ...f, to: pick(html, "builder"), text: "Meet builder" })).status, 303);
    assert.deepEqual((await rows()).filter((r) => r.body === "Meet builder").map((r) => [r.to_agent, r.thread_id]), [["builder", thread], ["helper", thread]]);
  });

  test("a link can't tick someone to join a chat, only for a new one", async () => {
    const { thread } = await mcp({ action: "send", to: "owner", subject: "Plan", body: "Go?" }, "helper");
    const { html } = await get(`/messages/${thread}?to=builder`);
    assert.doesNotMatch(html, / checked>|<details open/);
    assert.match((await get("/messages/new?to=builder")).html, /value="builder@[^"]+" form="write" checked>/);
  });

  test("a message that can't go out keeps everyone who was ticked", async () => {
    const res = await write("/messages/new", { to: ["helper", "builder"], text: " " });
    assert.equal(res.status, 400);
    assert.equal(res.html.match(/ checked>/g)?.length, 2);
  });
});

describe("writing", () => {
  test("a new message goes to the agent as the owner, with its first line as the subject, and wakes bots in the background", async () => {
    waiting.length = 0;
    const res = await write("/messages/new", { to: "helper", text: "  What's on today?\r\nAnd tomorrow?  " });
    assert.equal(res.status, 303);
    const [row, ...rest] = await rows();
    assert.equal(rest.length, 0);
    assert.deepEqual([row.to_agent, row.from_agent, row.subject, row.body, row.from_client], ["helper", `owner:${ALICE}`, "What's on today?", "What's on today?\nAnd tomorrow?", "Boxbook website"]);
    assert.match(res.location, new RegExp(`/messages/${row.thread_id}`));
    assert.equal(waiting.length, 1);
    const seen = await mcp({ action: "open" }, "helper");
    assert.match(seen.text, /via Boxbook website/);
    assert.match((await get(res.location.replace(BASE, "").replace(/#.*/, ""))).html, /class="msg mine last"><div class="text">What&#39;s on today\?[^<]*<\/div><\/div><details class="state"><summary>Read<\/summary><p>helper read</);
  });

  test("the subject is one line, whichever line break the text has", async () => {
    await write("/messages/new", { to: "helper", text: "First\rSecond" });
    assert.deepEqual((await rows()).map((r) => [r.subject, r.body]), [["First", "First\nSecond"]]);
  });

  test("a browser is told not to bring back an old form's hidden fields", async () => {
    const { thread } = await mcp({ action: "send", to: "owner", subject: "Plan", body: "Go?" }, "helper");
    for (const path of ["/messages/new", `/messages/${thread}`]) {
      const fields = (await get(path)).html.match(/<input type="hidden"[^>]*>/g)!;
      assert.ok(fields.length >= 2 && fields.every((f) => f.includes('autocomplete="off"')), path);
    }
  });

  test("a reply reaches everyone on the conversation and shows up in it", async () => {
    const { thread } = await mcp({ action: "send", to: ["owner", "builder"], subject: "Plan", body: "Go?" }, "helper");
    assert.match((await get(`/messages/${thread}`)).html, /<h1 class="one">Plan<\/h1><div class="muted small one" id="people">builder, helper</);
    assert.equal((await write(`/messages/${thread}`, { text: "Go." })).status, 303);
    const sent = (await rows()).filter((r) => r.from_agent === `owner:${ALICE}`);
    assert.deepEqual(sent.map((r) => [r.to_agent, r.thread_id, r.subject]), [["builder", thread, "Plan"], ["helper", thread, "Plan"]]);
    // An answer that closes the request lands in the same conversation.
    await mcp({ action: "done", message: sent[0].message_id, result: "Built it." }, "builder");
    assert.match((await get(`/messages/${thread}`)).html, /Built it\./);
  });

  test("the same form sent twice goes out once", async () => {
    const { html } = await get("/messages/new");
    const form = { ...formOf(html), to: pick(html, "helper"), text: "Once" };
    const [a, b] = [await post("/messages/new", form), await post("/messages/new", form)];
    assert.deepEqual([a.status, b.status, a.location], [303, 303, b.location]);
    assert.equal((await rows()).length, 1);
    // A browser may keep a form's hidden fields after a reload: other text is another message, never dropped.
    assert.equal((await post("/messages/new", { ...form, text: "Twice" })).status, 303);
    assert.deepEqual((await rows()).map((r) => r.body), ["Once", "Twice"]);
  });

  test("the same form sent twice at the same moment goes out once, and wakes bots once", async () => {
    const { html } = await get("/messages/new");
    const form = { ...formOf(html), to: pick(html, "helper"), text: "At once" };
    waiting.length = 0;
    const all = await Promise.all([1, 2, 3].map(() => post("/messages/new", form)));
    assert.deepEqual(all.map((r) => r.status), [303, 303, 303]);
    assert.equal(new Set(all.map((r) => r.location)).size, 1);
    assert.equal((await rows()).length, 1);
    assert.equal(waiting.length, 1);
  });

  test("a reply never reaches someone the page didn't show: it asks again, with the text kept", async () => {
    const first = await mcp({ action: "send", to: "owner", subject: "Plan", body: "Go?" }, "helper");
    const path = `/messages/${first.thread}`;
    const old = formOf((await get(path)).html);
    await mcp({ action: "send", reply_to: first.id, to: "builder", body: "Adding builder" }, "helper");
    const refused = await post(path, { ...old, text: "Only for helper" });
    assert.equal(refused.status, 400);
    assert.match(refused.html, /Who gets this has changed/);
    assert.match(refused.html, /Your reply goes to builder, helper\./);
    assert.match(refused.html, />\n?Only for helper<\/textarea>/);
    assert.equal((await rows()).filter((r) => r.from_agent === `owner:${ALICE}`).length, 0);
    // Pressing Reply again, with the new list on the page, is the owner's yes.
    assert.equal((await post(path, { ...formOf(refused.html), text: "Only for helper" })).status, 303);
    assert.deepEqual((await rows()).filter((r) => r.from_agent === `owner:${ALICE}`).map((r) => r.to_agent), ["builder", "helper"]);
  });

  test("a reply never brings back someone who has left the chat since the page loaded", async () => {
    const { thread } = await mcp({ action: "send", to: ["owner", "builder"], subject: "Plan", body: "Go?" }, "helper");
    const path = `/messages/${thread}`;
    const old = formOf((await get(path)).html);
    // What undoing the send does to the copy nobody has opened.
    await t.env.DB.prepare("UPDATE mail SET archived_at = 'x' WHERE thread_id = ?1 AND to_agent = 'builder'").bind(thread).run();
    const refused = await post(path, { ...old, text: "Just us" });
    assert.equal(refused.status, 400);
    assert.match(refused.html, /Who gets this has changed/);
    assert.match(refused.html, /Your reply goes to helper\./);
    assert.match(refused.html, />\n?Just us<\/textarea>/);
    assert.doesNotMatch(refused.html, / checked>/, "builder isn't ticked for you");
    assert.equal((await post(path, { ...formOf(refused.html), text: "Just us" })).status, 303);
    assert.deepEqual((await rows()).filter((r) => r.body === "Just us").map((r) => r.to_agent), ["helper"]);
  });

  test("an address someone else has taken since the page loaded isn't the one that was picked", async () => {
    const { html } = await get("/messages/new");
    const { thread } = await mcp({ action: "send", to: "owner", subject: "Plan", body: "Go?" }, "helper");
    const reply = formOf((await get(`/messages/${thread}`)).html);
    const was = (await t.env.DB.prepare("SELECT created_at c FROM agents WHERE workspace = ?1 AND slug = 'helper'").bind(ws).first<{ c: string }>())!.c;
    const since = (at: string) => t.env.DB.prepare("UPDATE agents SET created_at = ?2 WHERE workspace = ?1 AND slug = 'helper'").bind(ws, at).run();
    await since("2026-12-27T00:00:00.000Z");
    assert.equal((await post("/messages/new", { ...formOf(html), to: pick(html, "helper"), text: "x" })).status, 400);
    assert.equal((await post(`/messages/${thread}`, { ...reply, text: "x" })).status, 400);
    await since(was);
    assert.equal((await rows()).length, 1);
  });

  test("a reply nobody can get any more says so and keeps the text", async () => {
    const { thread } = await mcp({ action: "send", to: "owner", subject: "Plan", body: "Go?" }, "helper");
    const form = formOf((await get(`/messages/${thread}`)).html);
    const revoke = (at: string | null) => t.env.DB.prepare("UPDATE agents SET revoked_at = ?2 WHERE workspace = ?1 AND slug = 'helper'").bind(ws, at).run();
    await revoke("2026-12-28T00:00:00.000Z");
    const res = await post(`/messages/${thread}`, { ...form, text: "Keep this" });
    await revoke(null);
    assert.equal(res.status, 400);
    assert.match(res.html, /class="err"/);
    assert.match(res.html, />\n?Keep this<\/textarea>/);
    assert.doesNotMatch(res.html, /aria-label="Send"/);
  });

  test("who a reply goes to is in the part of the page that keeps itself up to date", async () => {
    const { thread } = await mcp({ action: "send", to: "owner", subject: "Plan", body: "Go?" }, "helper");
    assert.match((await get(`/messages/${thread}`)).html, /<div id="live">.*Your reply goes to helper\.<\/p><\/details><\/div>\n/s);
  });

  test("a message that can't go out says why and keeps the text", async () => {
    for (const [fields, why] of [[{ to: "nobody", text: "Keep <me>" }, /No address/], [{ to: "", text: "Keep <me>" }, /Pick who/], [{ to: "helper", text: "  " }, /Write a message/], [{ to: "helper", text: `Keep <me>${"x".repeat(20_000)}` }, /too long/]] as const) {
      const res = await write("/messages/new", fields);
      assert.equal(res.status, 400);
      assert.match(res.html, why);
      if (fields.text.trim()) assert.match(res.html, /<textarea[^>]*>\n?Keep &#60;me&#62;/);
    }
    assert.equal((await rows()).length, 0);
  });
});

describe("who may use it", () => {
  test("only a person's own browser sign-in: not an API token, an agent key, a connected app or a service token", async () => {
    const token = "bbk_test";
    await t.env.DB.prepare("INSERT OR REPLACE INTO api_tokens (id, workspace, label, token_hash) VALUES ('tok_m', ?1, 'm', ?2)").bind(ws, await hashToken(token)).run();
    const as: Array<[string, Record<string, string>]> = [
      ["API token", { authorization: `Bearer ${token}` }],
      ["agent key", { authorization: `Bearer ${keys.helper}` }],
      ["connected app", { "Cf-Access-Jwt-Assertion": await t.jwt(ALICE, APP) }],
      ["mailman sign-in", { "Cf-Access-Jwt-Assertion": await t.jwt(ALICE, { client_id: "c", client_redirect_uri: `${BASE}/mailman-login/helper` }) }],
      ["mailman sign-in with its key", { "Cf-Access-Jwt-Assertion": await t.jwt(ALICE, { client_id: "c", client_redirect_uri: `${BASE}/mailman-login/helper` }), "x-boxbook-agent-key": keys.helper }],
      ["service token", { "Cf-Access-Jwt-Assertion": await t.jwt(null) }],
    ];
    const csrf = hidden((await get("/messages/new")).html, "csrf");
    for (const [who, headers] of as) {
      for (const path of ["/messages", "/messages/new"]) assert.equal((await get(path, ALICE, headers)).status, 403, who);
      assert.equal((await post("/messages/new", { csrf, to: "helper", text: "x" }, { headers })).status, 403, who);
    }
    assert.equal((await rows()).length, 0);
  });

  test("a browser sign-in is enough in every agent mode, as it is at /settings", async () => {
    for (const mode of ["signed", "strict", "light"]) {
      await t.env.DB.prepare("UPDATE workspaces SET agent_mode = ?2 WHERE slug = ?1").bind(ws, mode).run();
      assert.equal((await write("/messages/new", { to: "helper", text: mode })).status, 303, mode);
    }
  });

  test("a post from another site, or without this person's form token, is refused", async () => {
    const csrf = hidden((await get("/messages/new")).html, "csrf");
    const sams = hidden((await get("/messages/new", SAM)).html, "csrf");
    const form = { to: "helper", text: "x" };
    assert.equal((await post("/messages/new", { ...form, csrf }, { origin: "https://evil.example.com" })).status, 403);
    assert.equal((await post("/messages/new", form)).status, 403);
    assert.equal((await post("/messages/new", { ...form, csrf: sams })).status, 403);
    assert.equal((await rows()).length, 0);
  });
});

describe("naming a chat", () => {
  test("a name shows in the chat and the list, and an empty one takes it away", async () => {
    const { thread } = await mcp({ action: "send", to: ["owner", "builder"], subject: "Plan", body: "Go?" }, "helper");
    const path = `/messages/${thread}`;
    const name = async (n: string) => post(path, { csrf: hidden((await get(path)).html, "csrf"), name: n });
    assert.equal((await name(`  <b>Roof</b>\r\ncrew ${"x".repeat(80)}`)).status, 303);
    const shown = `&#60;b&#62;Roof&#60;/b&#62; crew ${"x".repeat(60 - "<b>Roof</b> crew ".length)}`;
    assert.ok((await get(path)).html.includes(`<h1 class="one">${shown}</h1>`));
    assert.ok((await get("/messages")).html.includes(`<span class="who one">${shown}</span>`));
    assert.equal((await rows()).length, 2, "naming sends nothing");
    assert.ok(!(await get("/messages", SAM)).html.includes("Roof"));
    assert.equal((await name(" ")).status, 303);
    assert.match((await get(path)).html, /<h1 class="one">Plan<\/h1>/);
  });

  test("history says what a name was and became, undo points to the chat, and the export has the name", async () => {
    const { thread } = await mcp({ action: "send", to: ["owner", "builder"], subject: "Plan", body: "Go?" }, "helper");
    const path = `/messages/${thread}`;
    for (const name of ["Roof crew", "Roof and gutters"]) assert.equal((await post(path, { csrf: hidden((await get(path)).html, "csrf"), name })).status, 303);
    const seen = (await mcp({}, undefined, "boxbook_history")).text;
    assert.match(seen, /chat name \u2205 \u2192 \\"Roof crew\\"/);
    const event = seen.match(/#(\d+) [^#]*chat name \\"Roof crew\\" \u2192 \\"Roof and gutters\\"/)?.[1];
    assert.ok(event, seen);
    assert.match((await mcp({ undo: Number(event) }, undefined, "boxbook_history", true)).text, new RegExp(`named on the Messages page. Change it there: ${BASE}${path}`));
    const store = new Store(t.env.DB, ws, { user: ALICE, client: "test", now: () => new Date() });
    const files = renderWorkspace(await store.exportRows(), await store.chatNames());
    assert.match(files.find((f) => f.path === `mail/${thread}.md`)!.content, /^name: "Roof and gutters"$/m);
    assert.deepEqual(JSON.parse(files.find((f) => f.path === "data.json")!.content).chat_names, { [thread]: "Roof and gutters" });
  });

  test("only the person, with the form's token, and only a chat they are in", async () => {
    const { thread } = await mcp({ action: "send", to: "owner", subject: "Plan", body: "Go?" }, "helper");
    const between = await mcp({ action: "send", to: "builder", subject: "Between", body: "x" }, "helper");
    const csrf = hidden((await get(`/messages/${thread}`)).html, "csrf");
    assert.equal((await post(`/messages/${thread}`, { name: "x" })).status, 403);
    assert.equal((await post(`/messages/${thread}`, { csrf, name: "x" }, { headers: { "Cf-Access-Jwt-Assertion": await t.jwt(ALICE, APP) } })).status, 403);
    assert.equal((await post(`/messages/${thread}`, { csrf: await csrfToken(t.env.SECRETS_KEY!, SAM), name: "x" }, { email: SAM })).status, 404);
    assert.equal((await post(`/messages/${between.thread}`, { csrf, name: "x" })).status, 404);
    assert.equal(await t.env.DB.prepare("SELECT value FROM meta WHERE key LIKE 'chat_name:%'").first(), null);
  });
});

test("the front page leads to the messages, and settings links there", async () => {
  const res = await get("/");
  assert.deepEqual([res.status, res.headers.get("location")], [302, `${BASE}/messages`]);
  assert.match((await get("/settings")).html, /href="\/messages"/);
  assert.match((await get("/settings")).html, /href="\/messages\/new\?to=helper"/);
  assert.match((await get("/messages/new?to=helper")).html, /name="to" value="helper@[^"]+" form="write" checked>/);
});
