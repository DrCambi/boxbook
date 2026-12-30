import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { Session } from "../scripts/codex-session";
import assert from "node:assert/strict";
import { test } from "node:test";
import { CodexUnavailable, deliver, enabled, snapshot, tick, UncertainDelivery, type Delivery, type Pin } from "../src/codex-mailman";

const card = "[example-dev] Dev · Codex · approved · wake codex";
const peek = (id: number) => `msg_${id} · from owner:alex@example.com · now · thread msg_1`;
const mail = snapshot("2 unread\n" + peek(2) + "\n" + peek(1));
const pin = (): Pin => ({ binding: "test", thread: "t", seen: [] });
function fake() {
  const sent: string[] = [];
  const states: Pin[] = [];
  const io: Delivery = {
    poll: async () => mail,
    ready: async () => true,
    send: async (text, accepted, beforeStart) => { beforeStart(); sent.push(text); accepted("turn"); return true; },
    completed: async () => true,
    save: (s) => states.push(structuredClone(s)),
  };
  return { io, sent, states };
}

test("only a matching mailbox with explicit Codex wake can deliver", () => {
  assert.ok(enabled("example-dev", card, {}));
  for (const text of ["", "bad", card.replace("dev", "other"), card + " · wake off", card + " · wake claude-code", card + " · wake unknown"]) {
    assert.equal(enabled("example-dev", text, { MAILMAN_WAKE: "codex" }), false);
  }
  assert.equal(enabled("example-dev", card, { WAKER_DISABLE: "codex" }), false);
  assert.equal(enabled("example-dev", card, { MAILMAN_WAKE: "off" }), false);
  assert.throws(() => snapshot("1 unread\ninvalid"));
});

test("a changed count at either poll defers to the normal cycle without dispatching", async () => {
  const { io, sent, states } = fake();
  const p = pin();
  for (const first of [true, false]) {
    let count = 0;
    const poll = async () => ++count === 1 && !first ? mail : snapshot("2 unread\n" + peek(1));
    assert.equal(await tick("example-dev", p, { ...io, poll }), "changed");
  }
  assert.equal(sent.length, 0);
  assert.equal(states.length, 0);
  assert.equal(await tick("example-dev", p, io), "delivered");
});

test("status and unpin work before setup and explain interrupted pins and notices", () => {
  const dir = mkdtempSync(join(tmpdir(), "boxbook-status-"));
  const run = (command: string, root = dir) => spawnSync(process.execPath, ["--import", "tsx", "scripts/mailman-codex.ts", command, "example-dev"], {
    env: { ...process.env, BOXBOOK_CONFIG_DIR: root }, encoding: "utf8",
  });
  try {
    for (const command of ["status", "unpin"]) {
      const r = run(command, join(dir, "absent"));
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stdout, /No pin/);
    }
    const file = join(dir, "codex-example-dev.state.json");
    const state = { binding: "a".repeat(64), thread: threadId, seen: [] };
    writeFileSync(file, JSON.stringify({ ...state, pending: { ids: [] } }));
    assert.match(run("status").stdout, /pending pin handshake.*No turn ID.*unpin example-dev/);
    assert.match(run("pin").stderr, /pending pin handshake/);
    writeFileSync(file, JSON.stringify({ ...state, pending: { ids: ["msg_a"], turn: "turn" } }));
    assert.match(run("status").stdout, /pending mail notification.*Restart watch.*unread mail again/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("batch, persist acceptance before completion and stay quiet after restart", async () => {
  const { io, sent, states } = fake();
  const p = pin();
  assert.equal(await tick("example-dev", p, io, true), "would notify");
  assert.equal(states.length, 0);
  assert.equal(await tick("example-dev", p, io), "delivered");
  assert.deepEqual(states[0].pending?.ids, ["msg_2", "msg_1"]);
  assert.equal(states[1].pending?.turn, "turn");
  assert.equal(await tick("example-dev", states[2], io), "idle");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /2 unread/);
  assert.doesNotMatch(JSON.stringify({ sent, states }), /alex|owner|@/);
});

test("queue invokes Codex only for fresh mail and never replays an uncertain enqueue", async () => {
  const { io, states } = fake();
  const calls: string[] = [];
  const q = { target: threadId, poll: io.poll, save: io.save, queue: (text: string) => { calls.push(text); } };
  const p = pin();
  assert.equal(await tick("example-dev", p, q, true), "would notify");
  assert.equal(await tick("example-dev", p, { ...q, poll: async () => null }), "disabled");
  let first = true;
  assert.equal(await tick("example-dev", p, { ...q, poll: async () => {
    if (!first) return snapshot("0 unread");
    first = false;
    return mail;
  } }), "idle");
  assert.equal(calls.length, 0);
  assert.equal(await tick("example-dev", p, q), "queued");
  assert.equal(states.at(-1)?.lastQueuedTo, threadId);
  assert.equal(await tick("example-dev", states.at(-1)!, q), "idle");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /2 unread/);
  assert.doesNotMatch(calls[0], /owner|msg_|@/);
  const uncertain = pin();
  await assert.rejects(tick("example-dev", uncertain, { ...q, queue: () => { throw new UncertainDelivery(); } }));
  assert.equal(states.at(-1)?.pending?.queueTarget, threadId);
  await assert.rejects(tick("example-dev", states.at(-1)!, q), UncertainDelivery);
  assert.equal(calls.length, 1);
});

test("opt-in queue instructions scope replies to fresh IDs and current permissions", async () => {
  const { io } = fake();
  const p = pin();
  p.seen = ["msg_1"];
  const calls: string[] = [];
  const q = { target: threadId, handleMail: true, poll: io.poll, save: io.save, queue: (text: string) => { calls.push(text); } };
  assert.equal(await tick("example-dev", p, q), "queued");
  assert.equal(await tick("example-dev", p, q), "idle");
  assert.equal(calls.length, 1);
  assert.match(calls[0], /Read and respond.*msg_2/);
  assert.match(calls[0], /current instructions and permissions/);
  assert.match(calls[0], /original Boxbook thread.*done with result/);
  assert.doesNotMatch(calls[0], /msg_1|@|take no action|Notification only|from owner/);
});

test("busy targets, retractions and disabled wake never start a turn", async () => {
  const { io, sent } = fake();
  assert.equal(await tick("example-dev", pin(), { ...io, ready: async () => false }), "busy");
  for (const latest of [null, snapshot("0 unread")]) {
    let first = true;
    await tick("example-dev", pin(), { ...io, poll: async () => { if (!first) return latest; first = false; return mail; } });
  }
  assert.equal(sent.length, 0);
});

test("an uncertain turn must reconcile with history before dispatch can resume", async () => {
  const { io, states, sent } = fake();
  await tick("example-dev", pin(), io);
  await assert.rejects(tick("example-dev", states[0], io), UncertainDelivery);
  await assert.rejects(tick("example-dev", states[1], { ...io, completed: async () => false }), UncertainDelivery);
  assert.equal(await tick("example-dev", states[1], io), "reconciled");
  assert.equal(await tick("example-dev", states[1], io), "idle");
  assert.equal(sent.length, 1);
});

test("more than 50 unread retain previously announced IDs as the window moves", async () => {
  const { io, sent } = fake();
  const p = pin();
  const page = (n: number) => snapshot(n + " unread\n" + Array.from({ length: 50 }, (_, i) => peek(n - i)).join("\n"));
  for (const n of [50, 51, 50]) await tick("example-dev", p, { ...io, poll: async () => page(n) });
  assert.equal(sent.length, 2);
  assert.equal(p.seen.length, 51);
});

// Drive the production JSONL transport with a disposable child. No Codex installation or account needed.
const threadId = "f9441e12-05bc-4bd1-8a31-4f9df11659e1";
function fakeSession(mode: string) {
  const child = spawn(process.execPath, ["-e", `
    const thread = { id: "${threadId}", cwd: "project", path: null, status: { type: "idle" }, turns: [] };
    const send = msg => console.log(JSON.stringify(msg));
    let resumed = false;
    require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
      const { method, id, params } = JSON.parse(line);
      if (method === "initialized") return;
      if (method === "thread/read") {
        if (process.argv[1] === "wrong") thread.cwd = "another";
        if (process.argv[1] === "archived") thread.path = "/archived_sessions/x";
        if (process.argv[1] === "busy") thread.status.type = "active";
      }
      const mode = process.argv[1];
      if (method === "thread/resume") resumed = true;
      if (method === "thread/read" && resumed && mode === "late-busy") {
        // The last read returns a stale idle snapshot after this newer status event.
        send({ method: "thread/status/changed", params: { threadId: thread.id, status: { type: "active" } } });
      }
      if (method === "turn/start") {
        if (mode === "reject") return send({ id, error: { code: -32602, message: "refused" } });
        if (mode === "drop") return process.exit(0);
        if (mode === "early") {
          send({ method: "turn/completed", params: { threadId: thread.id, turn: { id: "ours", status: "completed" } } });
          send({ id, result: { turn: { id: "ours", status: "inProgress" } } });
          // End the stream so a broken reader fails promptly instead of waiting 90 seconds.
          process.stdin.destroy();
          return;
        }
        send({ id, result: { turn: { id: "ours", status: "inProgress" } } });
        for (const tid of ["someone-else", "ours"]) {
          const status = tid === "ours" ? "completed" : "failed";
          send({ method: "turn/completed", params: { threadId: thread.id, turn: { id: tid, status } } });
        }
      } else send({ id, result: { thread } });
    });
  `, mode], { stdio: ["pipe", "pipe", "ignore"] });
  return new Session("project", child);
}

test("App Server resumes only the dedicated idle project and correlates turn IDs", async () => {
  for (const mode of ["wrong", "archived", "busy", "idle"]) {
    const c = fakeSession(mode);
    try {
      if (mode === "wrong" || mode === "archived") await assert.rejects(c.resume(threadId), /Wrong or archived/);
      else if (mode === "busy") assert.equal(await c.resume(threadId), false);
      else {
        assert.equal(await c.resume(threadId), true);
        let accepted = "";
        assert.equal(await c.send("notice", (id) => { accepted = id; }), true);
        assert.equal(accepted, "ours");
      }
    } finally { c.close(); }
  }
});

test("a busy update after resume defers the batch without leaving pending state", async () => {
  const c = fakeSession("late-busy");
  const p = pin();
  const { io, states } = fake();
  try {
    assert.equal(await c.resume(threadId), true);
    const status = await tick("example-dev", p, { ...io, send: c.send.bind(c) });
    assert.equal(status, "busy");
    assert.equal(states.length, 0);
    assert.equal(p.pending, undefined);
    assert.equal(await tick("example-dev", p, io), "delivered");
  } finally { c.close(); }
});

test("completion before the turn/start reply is correlated and persisted", async () => {
  const c = fakeSession("early");
  const { io, states } = fake();
  try {
    assert.equal(await c.resume(threadId), true);
    assert.equal(await tick("example-dev", pin(), { ...io, send: c.send.bind(c) }), "delivered");
    assert.equal(states[1].pending?.turn, "ours");
    assert.equal(states.at(-1)?.pending, undefined);
    assert.deepEqual(states.at(-1)?.seen, ["msg_2", "msg_1"]);
  } finally { c.close(); }
});

test("an unavailable executable rejects initialization immediately", async () => {
  const child = spawn(join(tmpdir(), "boxbook-missing-" + crypto.randomUUID()), [], { stdio: ["pipe", "pipe", "ignore"] });
  const c = new Session("project", child);
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, 1500); });
    await assert.rejects(Promise.race([c.start(), deadline]), /ENOENT|launch/);
  } finally { clearTimeout(timer); c.close(); }
});

test("explicit rejection allows a retry but a lost reply preserves uncertainty", async () => {
  for (const mode of ["reject", "drop"]) {
    const c = fakeSession(mode);
    const { io, states } = fake();
    const p = pin();
    try {
      assert.equal(await c.resume(threadId), true);
      await assert.rejects(tick("example-dev", p, { ...io, send: c.send.bind(c) }));
      const saved = states.at(-1)!;
      assert.deepEqual(saved.seen, []);
      if (mode === "reject") {
        assert.equal(saved.pending, undefined);
        assert.equal(p.pending, undefined);
        assert.equal(await tick("example-dev", saved, io), "delivered");
      } else {
        assert.deepEqual(saved.pending, { ids: ["msg_2", "msg_1"] });
        await assert.rejects(tick("example-dev", saved, io), UncertainDelivery);
      }
    } finally { c.close(); }
  }
});

test("a rejected handshake removes the provisional pin", async () => {
  const c = fakeSession("reject");
  const { io, states } = fake();
  try {
    const initial = { ...pin(), thread: await c.start() };
    let removed = false;
    await assert.rejects(deliver(initial, [], "ACK", { ...io, send: c.send.bind(c) }, () => {
      removed = true;
    }), /rejected turn/);
    assert.deepEqual(states[0].pending, { ids: [] });
    assert.equal(removed, true);
  } finally { c.close(); }
});

test("a queue that never launched can retry after restart without losing mail", async () => {
  const { io, states } = fake();
  const p = pin();
  const q = { target: threadId, poll: io.poll, save: io.save, queue: () => { throw new CodexUnavailable("ENOENT"); } };
  await assert.rejects(tick("example-dev", p, q), CodexUnavailable);
  assert.deepEqual(states.at(-1), pin());
  let calls = 0;
  const restored = { ...q, queue: () => { calls++; } };
  assert.equal(await tick("example-dev", states.at(-1)!, restored), "queued");
  assert.equal(await tick("example-dev", states.at(-1)!, restored), "idle");
  assert.equal(calls, 1);
});

test("only a complete unread list can retire a pending queue for this chat", async () => {
  const { io, states } = fake();
  const p = pin();
  p.pending = { ids: ["msg_1", "msg_2"], queueTarget: threadId };
  const q = { target: threadId, poll: io.poll, save: io.save, queue: () => assert.fail("unexpected enqueue") };
  const partial = snapshot("51 unread\n" + Array.from({ length: 50 }, (_, i) => peek(3 + i)).join("\n"));
  const other = snapshot("1 unread\n" + peek(4));
  for (const result of [null, "changed" as const, partial, snapshot("1 unread\n" + peek(2))]) {
    await assert.rejects(tick("example-dev", p, { ...q, poll: async () => result }), UncertainDelivery);
  }
  const clear = { ...q, poll: async () => other };
  await assert.rejects(tick("example-dev", p, { ...clear, target: "other" }), UncertainDelivery);
  assert.equal(await tick("example-dev", p, clear, true), "pending");
  assert.equal(states.length, 0);
  assert.equal(await tick("example-dev", p, clear), "reconciled");
  assert.deepEqual(states.at(-1), pin());
  let calls = 0;
  assert.equal(await tick("example-dev", p, { ...clear, queue: () => { calls++; } }), "queued");
  assert.equal(calls, 1);
});
