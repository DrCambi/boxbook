/** The mailman's pure logic: parse a peek, pick the unseen, build the channel notification. Run: npm test */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { doorbellText, envFilePath, parseDoorbellArgs, parsePaneState, mailmanEnv, newMessages, notificationFor, pruneSeen, parseEnvFile, parsePeek } from "../src/mailman";

const PEEK = [
  "2 unread",
  "msg_a · from acme-website · Thu, Oct 1, 9:00 AM · thread msg_a",
  "msg_b · from owner:owner@example.com · Thu, Oct 1, 9:05 AM · thread msg_a",
].join("\n");

describe("mailman", () => {
  test("parsePeek reads the headers and ignores the count and junk lines", () => {
    const h = parsePeek(PEEK + "\n\nnot a header\nmsg_c · from x");
    assert.deepEqual(h.map((x) => x.message_id), ["msg_a", "msg_b"]);
    assert.equal(h[1].from, "owner:owner@example.com");
    assert.equal(h[1].when, "Thu, Oct 1, 9:05 AM");
    assert.equal(h[1].thread_id, "msg_a");
    assert.deepEqual(parsePeek("0 unread"), []);
    assert.deepEqual(parsePeek(""), []);
  });

  test("pruneSeen keeps only what the last poll returned", () => {
    const seen = new Set(["msg_a", "msg_b", "msg_gone"]);
    pruneSeen(seen, [{ message_id: "msg_a", from: "x", when: "w", thread_id: "t" }, { message_id: "msg_c", from: "x", when: "w", thread_id: "t" }]);
    assert.deepEqual([...seen], ["msg_a"]);
  });

  test("newMessages returns only unseen headers", () => {
    const h = parsePeek(PEEK);
    assert.deepEqual(newMessages(new Set(["msg_a"]), h).map((x) => x.message_id), ["msg_b"]);
    assert.equal(newMessages(new Set(["msg_a", "msg_b"]), h).length, 0);
    assert.equal(newMessages(new Set(), h).length, 2);
  });

  test("notificationFor builds the channel text and meta", () => {
    const [, b] = parsePeek(PEEK);
    const n = notificationFor(b, "https://boxbook.example.com");
    assert.match(n.content, /New Boxbook mail msg_b from owner:/);
    assert.match(n.content, /boxbook_mail action open/);
    assert.deepEqual(n.meta, { message_id: "msg_b", from: "owner:owner@example.com", thread_id: "msg_a" });
  });

  test("parseEnvFile reads KEY=VALUE lines: blanks and # comments skipped, quotes stripped", () => {
    const text = [
      "# The mailman for acme-website",
      "",
      "BOXBOOK_URL=https://boxbook.example.com",
      'BOXBOOK_AGENT_KEY="bba_abc=def"',
      "CF_ACCESS_CLIENT_ID='id.access'\r",
      "export MAILMAN_INTERVAL_SECONDS=10",
      "  SPACED = a value with spaces  ",
      "   # indented comment",
      "not a line",
      "EMPTY=",
    ].join("\n");
    assert.deepEqual(parseEnvFile(text), {
      BOXBOOK_URL: "https://boxbook.example.com",
      BOXBOOK_AGENT_KEY: "bba_abc=def",
      CF_ACCESS_CLIENT_ID: "id.access",
      MAILMAN_INTERVAL_SECONDS: "10",
      SPACED: "a value with spaces",
      EMPTY: "",
    });
    assert.deepEqual(parseEnvFile(""), {});
  });

  test("the env file: MAILMAN_ENV_FILE or ~/.config/boxbook/mailman.env; the process env wins over it", () => {
    assert.equal(envFilePath({}, "/home/you"), "/home/you/.config/boxbook/mailman.env");
    assert.equal(envFilePath({ MAILMAN_ENV_FILE: "/etc/boxbook/mailman-seo.env" }, "/home/you"), "/etc/boxbook/mailman-seo.env");
    assert.equal(envFilePath({ MAILMAN_ENV_FILE: "~/.config/boxbook/mailman-acme.env" }, "/home/you"), "/home/you/.config/boxbook/mailman-acme.env");
    assert.deepEqual(mailmanEnv({ BOXBOOK_URL: "https://file.example.com", BOXBOOK_AGENT_KEY: "bba_file" }, { BOXBOOK_URL: "https://process.example.com", PATH: undefined }), {
      BOXBOOK_URL: "https://process.example.com",
      BOXBOOK_AGENT_KEY: "bba_file",
    });
  });
});

describe("mailman: which agent an env file is", () => {
  test("mailman-<slug>.env names the agent; mailman.env names none", async () => {
    const { slugOfEnvFile } = await import("../src/mailman");
    assert.equal(slugOfEnvFile("/home/alex/.config/boxbook/mailman-acme-website.env"), "acme-website");
    assert.equal(slugOfEnvFile("mailman-acme-website.env"), "acme-website");
    assert.equal(slugOfEnvFile("C:\\Users\\alex\\.config\\boxbook\\mailman-acme.env"), "acme");
    assert.equal(slugOfEnvFile("/home/alex/.config/boxbook/mailman.env"), null);
    assert.equal(slugOfEnvFile("/home/alex/mailman-Owner!.env"), null);
    assert.equal(slugOfEnvFile("/home/alex/mailman-owner.env"), null);
  });
});

describe("mailman process", () => {
  test("exits when its session goes away (stdin closes)", async () => {
    const { spawn } = await import("node:child_process");
    const child = spawn(process.execPath, ["--import", "tsx", "scripts/mailman.ts"], { // one process, so the kill below reaches it
      env: { PATH: process.env.PATH, HOME: "/nonexistent", BOXBOOK_URL: "http://127.0.0.1:9", BOXBOOK_AGENT_KEY: "bba_test", MAILMAN_INTERVAL_SECONDS: "3600" },
      stdio: ["pipe", "ignore", "pipe"],
    });
    let err = "";
    child.stderr.on("data", (d) => (err += d));
    await new Promise<void>((ok) => child.stderr.on("data", () => err.includes("watching") && ok()));
    child.stdin.end();
    const code = await Promise.race([
      new Promise<number | null>((ok) => child.on("exit", ok)),
      new Promise<string>((ok) => setTimeout(() => ok("still running"), 5000)),
    ]);
    child.kill("SIGKILL");
    assert.equal(code, 0, err);
  });
  test("doorbellText carries a count and nothing a sender wrote", () => {
    assert.match(doorbellText(1), /^\[Boxbook doorbell\] 1 new message in your Boxbook mailbox\./);
    assert.match(doorbellText(3), /3 new messages /);
    assert.match(doorbellText(2), /boxbook_mail action open/);
    assert.ok(!doorbellText(2).includes("\n"), "one line: a newline would submit early in a terminal");
  });
  test("parseDoorbellArgs wants one pane and refuses flags it doesn't know", () => {
    assert.deepEqual(parseDoorbellArgs(["%3"]), { pane: "%3", once: false, dryRun: false });
    assert.deepEqual(parseDoorbellArgs(["--once", "acme-website:0", "--dry-run"]), { pane: "acme-website:0", once: true, dryRun: true });
    assert.deepEqual(parseDoorbellArgs(["%3", "--dryrun"]), { error: "unknown option --dryrun" });
    assert.deepEqual(parseDoorbellArgs(["-x", "%3"]), { error: "unknown option -x" });
    assert.ok("error" in parseDoorbellArgs([]));
    assert.ok("error" in parseDoorbellArgs(["%3", "%4"]));
  });
  test("parsePaneState reads one pane, and a pinned pane must still be that pane", () => {
    assert.deepEqual(parsePaneState("%3 0 0"), { id: "%3", dead: false, inMode: false });
    assert.deepEqual(parsePaneState("%3 1 1\n"), { id: "%3", dead: true, inMode: true });
    assert.equal(parsePaneState(""), null, "a missing pane: tmux answers with blanks and exit 0");
    assert.equal(parsePaneState("  "), null);
    assert.deepEqual(parsePaneState("%3 0 0", "%3"), { id: "%3", dead: false, inMode: false });
    assert.equal(parsePaneState("%4 0 0", "%3"), null, "another pane answering for the pinned id counts as gone");
  });
});
