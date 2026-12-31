import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { codexExecutable, queueNotice } from "../scripts/codex-cli";
import { describeHealth, failureReason, loadHealth, retryAfter, saveHealth } from "../scripts/codex-health";
import { codexUnit } from "../scripts/codex-service";
import { SignInEnded } from "../scripts/login-file";
import { NotRestricted } from "../scripts/mail-client";
import { CodexUnavailable, snapshot, tick, UncertainDelivery, type Pin } from "../src/codex-mailman";

const target = "5cd9190a-563f-469e-978d-98e85c27e801";

test("an update removes the executable from a running watcher's PATH, then a new package appears", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "boxbook update "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = join(dir, "codex.exe");
  const replacement = join(dir, "new codex.exe");
  let lookups = 0;
  const find = () => codexExecutable(dir, () => { lookups++; return replacement; });
  writeFileSync(old, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  assert.equal(find(), old);
  assert.equal(lookups, 0);
  unlinkSync(old);
  assert.throws(find, CodexUnavailable);
  // Removal between resolution and spawn must also be retryable.
  assert.throws(() => queueNotice(target, "test", old), CodexUnavailable);
  writeFileSync(replacement, '#!/bin/sh\n[ "$1 $2 $3 $4 $5 $6" = "queue --thread ' + target + ' --message test --resume" ]\n', { mode: 0o700 });
  queueNotice(target, "test", find());
  assert.equal(lookups, 2);
  assert.throws(() => queueNotice(target, "wrong", find()), UncertainDelivery);
});

test("a lost process after queue acceptance never replays the persisted attempt", async () => {
  const mail = snapshot("1 unread\nmsg_a · from owner · now · thread msg_a");
  const pin: Pin = { binding: "test", thread: target, seen: [] };
  const writes: Pin[] = [];
  let calls = 0;
  const io = {
    target, poll: async () => mail, save: (p: Pin) => writes.push(structuredClone(p)),
    queue: () => { calls++; },
  };
  assert.equal(await tick("example-dev", pin, io), "queued");
  // Crash before the final write, then restart with only the intent on disk.
  await assert.rejects(tick("example-dev", writes[0], io), UncertainDelivery);
  assert.equal(await tick("example-dev", writes[1], io), "idle");
  assert.equal(calls, 1);
});

test("backoff continues through long outages, stops for unsafe sign-ins and never retries unknown turns", () => {
  const outage = new CodexUnavailable();
  assert.deepEqual([1, 2, 3, 4, 5, 20].map(n => retryAfter(outage, n, undefined)), [60000, 120000, 240000, 300000, 300000, 300000]);
  const pending = { ids: ["msg_a"], queueTarget: target };
  for (const err of [new SignInEnded(), new NotRestricted("https://boxbook.example.com")]) {
    assert.equal(retryAfter(err, 1, pending, target), null);
    assert.equal(retryAfter(err, 1, undefined), null);
  }
  const uncertain = new UncertainDelivery();
  assert.equal(retryAfter(uncertain, 1, pending, target), 60000);
  assert.equal(retryAfter(uncertain, 1, pending, "other"), null);
  assert.equal(retryAfter(uncertain, 1, { ids: ["msg_a"] }), null);
  assert.equal(retryAfter(uncertain, 1, { ids: ["msg_a"], turn: "failed" }), null);
});

test("status preserves the last successful poll and never records raw failure text", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "boxbook-status-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "health.json");
  const h = loadHealth(file);
  h.checked = "2026-12-14T12:00:00.000Z";
  h.retry = "2026-12-14T12:02:00.000Z";
  h.lastError = failureReason(new Error("example-private"));
  saveHealth(file, h);
  const shown = describeHealth(loadHealth(file));
  assert.ok(shown.includes(h.checked) && shown.includes(h.retry));
  assert.doesNotMatch(readFileSync(file, "utf8"), /example-private/);
});

test("user service preserves queue mode and wake overrides without copying credentials", () => {
  const unit = codexUnit("/home/a b/box%book", "/usr/bin/node", ["queue", "example-dev", target, "--handle-mail"], {
    PATH: "/usr/bin:/tmp/node_modules/.bin", MAILMAN_WAKE: "off", WAKER_DISABLE: "codex",
    BOXBOOK_CONFIG_DIR: "/home/a b/config", BOXBOOK_AGENT_KEY: "example-private",
  });
  assert.match(unit, /WorkingDirectory=\/home\/a b\/box%%book/);
  assert.ok(unit.includes(`"queue" "example-dev" "${target}" "--handle-mail"`));
  assert.match(unit, /Restart=on-failure\nRestartPreventExitStatus=78/);
  assert.match(unit, /Environment="MAILMAN_WAKE=off"/);
  assert.match(unit, /Environment="WAKER_DISABLE=codex"/);
  assert.match(unit, /Environment="BOXBOOK_CONFIG_DIR=\/home\/a b\/config"/);
  assert.doesNotMatch(unit, /example-private|AGENT_KEY|node_modules|--install/);
  assert.throws(() => codexUnit("/repo", "/usr/bin/node", ["watch", "example-dev"], { PATH: "/usr/bin\nextra" }));
});

test("mailman CLI survives a missing package, recovers via discovery and stays idle on restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "boxbook-recovery-"));
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") return res.writeHead(405).end();
    let data = "";
    for await (const chunk of req) data += chunk;
    const call = JSON.parse(data);
    if (call.id === undefined) return res.writeHead(202).end();
    const text = call.params?.arguments?.action === "me" ? "[example-dev] Example · wake codex"
      : "1 unread\nmsg_a · from owner · now · thread msg_a";
    const result = call.method === "initialize"
      ? { protocolVersion: call.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test", version: "1" } }
      : { content: [{ type: "text", text }] };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
  });
  t.after(() => { server.close(); rmSync(dir, { recursive: true, force: true }); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const slug = "example-dev";
  const url = "http://127.0.0.1:" + addr.port;
  const key = "bba_example";
  const binding = createHash("sha256").update(JSON.stringify([slug, url, key, dir])).digest("hex");
  writeFileSync(join(dir, "codex-example-dev.env"), `BOXBOOK_URL=${url}\nBOXBOOK_AGENT_KEY=${key}\nBOXBOOK_AGENT_DIR=${dir}\n`);
  const state = join(dir, "codex-example-dev.state.json");
  writeFileSync(state, JSON.stringify({ binding, thread: target, seen: [] }));
  const script = (name: string, body: string) => writeFileSync(join(dir, name), "#!/bin/sh\n" + body + "\n", { mode: 0o700 });
  script("powershell.exe", 'echo probe >> "$BOXBOOK_CONFIG_DIR/probes"; echo "C:/Apps/Example"');
  script("wslpath", 'echo "$BOXBOOK_CONFIG_DIR/new.exe"');
  const run = () => promisify(execFile)(process.execPath, [
    "--import", "tsx", "scripts/mailman-codex.ts", "queue", slug, target, "--once",
  ], { env: { PATH: dir + ":/usr/bin:/bin", BOXBOOK_CONFIG_DIR: dir, NO_PROXY: "127.0.0.1" }, timeout: 15000 });
  const before = readFileSync(state, "utf8");
  await assert.rejects(run(), /Codex CLI unavailable/);
  assert.equal(readFileSync(state, "utf8"), before, "no intent during package discovery");
  script("new.exe", 'echo accepted >> "$BOXBOOK_CONFIG_DIR/calls"');
  assert.match((await run()).stdout, /queued/);
  // `mailman rotate` replaced the key while the watcher was stopped, and noted the binding from before: the pin still fits.
  const envText = (k: string, note = "") => `BOXBOOK_URL=${url}\nBOXBOOK_AGENT_KEY=${k}\nBOXBOOK_AGENT_DIR=${dir}\n${note}`;
  const bound = (k: string) => createHash("sha256").update(JSON.stringify([slug, url, k, dir])).digest("hex");
  const note = `CODEX_BINDING=${bound("bba_newer")}:${binding}\n`;
  writeFileSync(join(dir, "codex-example-dev.env"), envText("bba_newer", note));
  assert.match((await run()).stdout, /idle/);
  assert.equal(readFileSync(join(dir, "calls"), "utf8"), "accepted\n");
  assert.equal(readFileSync(join(dir, "probes"), "utf8"), "probe\nprobe\n");
  // Any other new key may be another workspace's agent with the same address and folder: no matching pin, note or not.
  for (const text of [envText("bba_other"), envText("bba_other", note)]) {
    writeFileSync(join(dir, "codex-example-dev.env"), text);
    await assert.rejects(run(), /No matching pin/);
  }
  const health = loadHealth(join(dir, "codex-example-dev.health.json"));
  assert.equal(health.status, "idle");
  assert.ok(health.checked);
  assert.match(health.lastError!, /Codex CLI unavailable/);
  assert.equal(health.retry, undefined);
});
