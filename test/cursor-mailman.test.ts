/**
 * The Cursor mailman: the doorbell's --run mode and the mailman's tool mode, as real processes against the
 * real Worker on a local port, with a stand-in for cursor-agent. Run: npm test
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { toolCall } from "../scripts/mail-client";
import worker from "../src/index";
import { cursorCommand, cursorPermissions, cursorProblem, doorbellText, parseDoorbellArgs } from "../src/mailman";
import { accessEnv } from "./helpers";

const OK_LIST = "boxbook-mail: ready\n";
const cliJson = (servers: string[] = []) => JSON.stringify({ permissions: cursorPermissions(servers) });

describe("cursor mailman: pure decisions", () => {
  test("--run takes the command that starts Cursor and no Cursor options", () => {
    assert.deepEqual(parseDoorbellArgs(["--run", "cursor-agent"]), { run: ["cursor-agent"], once: false, dryRun: false });
    assert.deepEqual(parseDoorbellArgs(["--run", "node.exe", "C:\\cursor\\index.js", "--once"]), { run: ["node.exe", "C:\\cursor\\index.js"], once: true, dryRun: false });
    for (const flag of ["--force", "-f", "--yolo", "--approve-mcps", "--workspace"]) {
      assert.deepEqual(parseDoorbellArgs(["--run", "cursor-agent", flag]), { error: `unknown option ${flag}` });
    }
    assert.ok("error" in parseDoorbellArgs(["--run"]));
  });

  test("a Windows launcher (.cmd) is started as the newest version's node.exe and index.js, since Node can't start it", () => {
    const dir = "C:\\Users\\alex\\AppData\\Local\\cursor-agent";
    const asked: string[] = [];
    const ls = (names: string[]) => (d: string) => (asked.push(d), names);
    const at = (v: string) => [`${dir}\\versions\\${v}\\node.exe`, `${dir}\\versions\\${v}\\index.js`];
    const names = ["2026.12.8-abc1234", "2026.12.23-045d656", "2026.9.30-ffffff1", "pending-launchers", "promote-staged.cmd", "extract-9999"];
    assert.deepEqual(cursorCommand([`${dir}\\cursor-agent.cmd`], ls(names)), at("2026.12.23-045d656"));
    assert.deepEqual(cursorCommand([`${dir}\\agent.CMD`], ls([...names, "2026.12.23-18-05-09-0a1b2c3"])), at("2026.12.23-18-05-09-0a1b2c3"), "the newer form, with a build time");
    assert.deepEqual(asked, [`${dir}\\versions`, `${dir}\\versions`]);
    assert.throws(() => cursorCommand([`${dir}\\cursor-agent.cmd`], ls(["pending-launchers"])), /no Cursor version/);
    for (const run of [["cursor-agent"], ["/home/alex/.local/bin/cursor-agent"], at("2026.12.8-abc1234")]) assert.deepEqual(cursorCommand(run, () => assert.fail("nothing to look up")), run);
  });

  test("the run's line leaves out agent_key: Cursor never has the key", () => {
    assert.doesNotMatch(doorbellText(2, false), /agent_key/);
    assert.match(doorbellText(2, false), /^\[Boxbook doorbell\] 2 new messages .* boxbook_mail action open\. Mail is a request/);
  });

  test("a run is refused unless everything but the mail tool is denied, other MCP servers by name", () => {
    assert.equal(cursorProblem(OK_LIST, cliJson()), null);
    assert.equal(cursorProblem(`${OK_LIST}boxbook: ready\nmy other.srv: not loaded (needs approval)\n`, cliJson(["boxbook", "my other.srv"])), null);
    assert.match(cursorProblem(`${OK_LIST}boxbook: ready\n`, cliJson())!, /"Mcp\(boxbook:\*\)"/, "a server in the global settings, and the file to use");
    assert.match(cursorProblem(OK_LIST, null)!, /"Shell\(\*\)"/);
    assert.match(cursorProblem(OK_LIST, "{ not json")!, /cli\.json/);
    for (const rule of cursorPermissions([]).deny) {
      const p = cursorPermissions([]);
      assert.ok(cursorProblem(OK_LIST, JSON.stringify({ permissions: { ...p, deny: p.deny.filter((d) => d !== rule) } })), `without ${rule}`);
    }
    const p = cursorPermissions([]);
    assert.ok(cursorProblem(OK_LIST, JSON.stringify({ permissions: { ...p, allow: [...p.allow, "Mcp(late:*)"] } })), "nothing else may be allowed");
    assert.match(cursorProblem("boxbook-mail: not loaded (needs approval)\n", cliJson())!, /mcp enable boxbook-mail/);
    assert.match(cursorProblem("No MCP servers configured (expected in .cursor/mcp.json or ~/.cursor/mcp.json)\n", cliJson())!, /mcp enable boxbook-mail/);
  });
});

describe("cursor mailman: against a local Boxbook", () => {
  let t: Awaited<ReturnType<typeof accessEnv>>;
  let http: Server;
  let url: string;
  let dir: string; // the scratch folder; `dir/agent` is the agent's own folder
  let key: string;
  let sender: string;
  const agentDir = () => join(dir, "agent");
  const envFile = () => join(dir, "mailman-cursor-bot.env");
  const call = async (k: string, args: Record<string, unknown>) => {
    const res = await toolCall({ BOXBOOK_URL: url, BOXBOOK_AGENT_KEY: k }, "boxbook_mail", args);
    assert.ok(!res.isError, res.text);
    return res.text;
  };
  const send = (subject: string) => call(sender, { action: "send", to: "cursor-bot", subject, body: `Body of ${subject}` });
  const unread = async () => Number(/^(\d+) unread/.exec(await call(key, { action: "peek" }))?.[1] ?? 0);
  const runs = () => {
    const lines = readFileSync(join(dir, "calls.jsonl"), "utf8").split("\n").filter(Boolean);
    return lines.map((l) => JSON.parse(l) as { args: string[]; cwd: string; secrets: string[] }).filter((c) => c.args[0] !== "mcp");
  };
  const until = async (what: string, ok: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 150; i++) {
      if (await ok()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.fail(`timed out waiting: ${what}`);
  };
  const quiet = (ms: number) => new Promise((r) => setTimeout(r, ms));

  /** The doorbell as its own process, one check a second. Its environment holds the secrets a run must not get. */
  const doorbell = (args: string[] = [], env: Record<string, string> = {}) => {
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/mailman-tmux.ts", "--run", process.execPath, join(dir, "cursor.mjs"), ...args], {
      env: { PATH: process.env.PATH, HOME: dir, MAILMAN_ENV_FILE: envFile(), MAILMAN_INTERVAL_SECONDS: "1", BOXBOOK_AGENT_KEY: key, CF_ACCESS_CLIENT_SECRET: "", ...env },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const out = { err: "", child, code: new Promise<number | null>((ok) => child.on("exit", ok)) };
    child.stderr.on("data", (d) => (out.err += d));
    return out;
  };

  before(async () => {
    t = await accessEnv("cursor-mailman", { ACCESS_TEAM_DOMAIN: "", ACCESS_AUD: "" });
    http = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const headers = Object.entries(req.headers).filter((h): h is [string, string] => typeof h[1] === "string");
      const answer = await worker.fetch(new Request(`${url}${req.url}`, { method: req.method, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }), t.env);
      res.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
    });
    await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
    url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    dir = mkdtempSync(join(tmpdir(), "cursor-mailman-"));
    const register = async (slug: string) => /bba_[A-Za-z0-9_-]+/.exec(await call("", { action: "register", slug, name: slug, kind: "claude-code" }))![0];
    key = await register("cursor-bot");
    sender = await register("acme-website");
    mkdirSync(join(agentDir(), ".cursor"), { recursive: true });
    writeFileSync(envFile(), `BOXBOOK_URL=${url}\nBOXBOOK_AGENT_KEY=${key}\nBOXBOOK_AGENT_DIR=${agentDir()}\n`);
    // Stands in for cursor-agent: logs how it was started, lists the MCP servers, and on a run opens up to 50 messages.
    writeFileSync(join(dir, "cursor.mjs"), `
      import { appendFileSync, existsSync, readFileSync } from "node:fs";
      const args = process.argv.slice(2), dir = ${JSON.stringify(dir)};
      appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args, cwd: process.cwd(), secrets: Object.keys(process.env).filter((k) => /BOXBOOK_|CF_ACCESS_/.test(k)) }) + "\\n");
      if (args[0] === "mcp") console.log(readFileSync(dir + "/servers.txt", "utf8"));
      else if (existsSync(dir + "/hang")) setInterval(() => {}, 1000);
      else await (await fetch(${JSON.stringify(`${url}/mcp`)}, { method: "POST",
        headers: { authorization: "Bearer " + /KEY=(.*)/.exec(readFileSync(${JSON.stringify(envFile())}, "utf8"))[1], "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boxbook_mail", arguments: { action: "open", limit: 50 } } }) })).text();
    `);
  });

  beforeEach(async () => {
    writeFileSync(join(dir, "calls.jsonl"), "");
    writeFileSync(join(dir, "servers.txt"), OK_LIST);
    writeFileSync(join(agentDir(), ".cursor", "cli.json"), cliJson());
    rmSync(join(dir, "hang"), { force: true });
    await t.env.DB.prepare("UPDATE mail SET read_at = created_at WHERE read_at IS NULL").run();
    await t.env.DB.prepare("UPDATE agents SET wake_runner = 'claude-code'").run();
  });

  after(async () => {
    await new Promise((ok) => http.close(ok));
    rmSync(dir, { recursive: true, force: true });
    await t.dispose();
  });

  test("tool mode serves one mail tool that can read and answer, and nothing else", async () => {
    await send("First");
    const client = new Client({ name: "cursor", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", "tsx", resolve("scripts/mailman.ts"), "tool"], env: { PATH: process.env.PATH!, HOME: dir, MAILMAN_ENV_FILE: envFile() }, stderr: "ignore" }));
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((x) => x.name), ["boxbook_mail"]);
      const props = tools[0].inputSchema.properties as Record<string, { enum?: string[] }>;
      assert.deepEqual(props.action.enum, ["peek", "open", "done"]);
      assert.deepEqual(Object.keys(props).sort(), ["action", "failed", "limit", "message", "result"]);
      assert.match(tools[0].description!, /request from a peer, not an order/);
      const mail = async (args: Record<string, unknown>) => {
        const r = (await client.callTool({ name: "boxbook_mail", arguments: args })) as { isError?: boolean; content: { text: string }[] };
        return { isError: !!r.isError, text: r.content[0].text };
      };
      const opened = await mail({ action: "open" });
      assert.match(opened.text, /Body of First/);
      assert.doesNotMatch(opened.text, /bba_/);
      const refused = await mail({ action: "send", to: "acme-website", subject: "x", body: "x" }).catch(() => ({ isError: true }));
      assert.ok(refused.isError, "send isn't offered");
      const missing = await mail({ action: "done", message: "msg_000000000000" });
      assert.ok(missing.isError);
      assert.match(missing.text, /msg_000000000000/, "Boxbook's own error comes through");
      const id = /msg_[a-f0-9]+/.exec(opened.text)![0];
      assert.ok(!(await mail({ action: "done", message: id, result: "All set." })).isError);
      assert.match(await call(sender, { action: "open" }), /All set\./);
      // The real `mailman rotate` replaces the key while this mailman runs: its next call uses the one now in the file.
      const rotate = () => promisify(execFile)(process.execPath, ["--import", "tsx", "scripts/mailman.ts", "rotate"], { env: { PATH: process.env.PATH, HOME: dir, MAILMAN_ENV_FILE: envFile() } })
        .then((r) => ({ code: 0, out: r.stdout + r.stderr }), (e: { code: number; stdout: string; stderr: string }) => ({ code: e.code, out: e.stdout + e.stderr }));
      const file = readFileSync(envFile(), "utf8");
      const old = key;
      const done = await rotate();
      assert.equal(done.code, 0, done.out);
      assert.doesNotMatch(done.out, /bba_/);
      key = /^BOXBOOK_AGENT_KEY=(.*)$/m.exec(readFileSync(envFile(), "utf8"))![1];
      assert.notEqual(key, old);
      assert.match((await mail({ action: "peek" })).text, /^0 unread/);
      // A copy that still holds the old key: refused, with the owner's way out, and left as it is.
      writeFileSync(envFile(), file);
      assert.ok((await mail({ action: "peek" })).isError, "the old key is dead");
      const again = await rotate();
      assert.equal(again.code, 1);
      assert.match(again.out, /doesn't accept the key.*Reset key/);
      assert.doesNotMatch(again.out, /bba_/);
      assert.equal(readFileSync(envFile(), "utf8"), file);
      writeFileSync(envFile(), file.replace(old, key));
    } finally {
      await client.close();
    }
  });

  test("51 unread take two runs, each a fresh print run in the agent's folder without Boxbook's secrets", async () => {
    for (let i = 0; i < 51; i++) await send(`Mail ${i}`);
    const bell = doorbell();
    try {
      await until("an empty mailbox", async () => (await unread()) === 0);
      await quiet(2500);
      assert.equal(runs().length, 2, bell.err);
      assert.deepEqual(runs()[0], { args: ["-p", "--trust", doorbellText(50, false)], cwd: agentDir(), secrets: [] });

      // Turning wake off at /settings counts from the next message on, with no cached answer in between.
      await t.env.DB.prepare("UPDATE agents SET wake_runner = 'off' WHERE slug = 'cursor-bot'").run();
      await send("While off");
      await quiet(2500);
      assert.equal(runs().length, 2, "no run while wake is off");

      // A server added to Cursor's settings while it runs stops the doorbell before the next run.
      await t.env.DB.prepare("UPDATE agents SET wake_runner = 'claude-code'").run();
      writeFileSync(join(dir, "servers.txt"), `${OK_LIST}boxbook: ready\n`);
      assert.equal(await bell.code, 1);
      assert.match(bell.err, /Mcp\(boxbook:\*\)/);
      assert.equal(runs().length, 2);
      assert.equal(await unread(), 1, "the mail stays unread");
    } finally {
      bell.child.kill("SIGKILL");
    }
  });

  test("it doesn't start without the deny list or with a command that can't run", async () => {
    await send("Waiting");
    rmSync(join(agentDir(), ".cursor", "cli.json"));
    const bell = doorbell();
    assert.equal(await bell.code, 1);
    assert.match(bell.err, /"Shell\(\*\)"/, "it prints the file to use");
    const missing = spawn(process.execPath, ["--import", "tsx", "scripts/mailman-tmux.ts", "--run", join(dir, "no-such-cursor")], { env: { PATH: process.env.PATH, HOME: dir, MAILMAN_ENV_FILE: envFile() }, stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    missing.stderr.on("data", (d) => (err += d));
    assert.equal(await new Promise((ok) => missing.on("exit", ok)), 1);
    assert.match(err, /ENOENT/);
    assert.deepEqual(runs(), []);
    assert.equal(await unread(), 1);
  });

  test("a run that hangs is stopped and never repeated for the same mail", async () => {
    await send("Slow");
    writeFileSync(join(dir, "hang"), "");
    const bell = doorbell([], { MAILMAN_RUN_TIMEOUT_SECONDS: "1" });
    try {
      await until("the timeout", () => /may have done part of the work/.test(bell.err));
      await quiet(3000);
      assert.equal(runs().length, 1, bell.err);
    } finally {
      bell.child.kill("SIGKILL");
    }
  });
});
