/** The waker's pure decisions: which env files are agents, an agent's state, when to launch, the tmux argv. Run: npm test */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  afterLive, agentState, cleanPath, dedupeBySlug, effectiveWake, isAgentEnvFile, launchArgv, launchGate,
  needsResolve, normalizeRunner, parseCard, parseDisabledRunners, parseWakeSetting, projectDirName, tmuxDoorbellAllowed,
  shouldSkipWaker, showsChannelPrompt, unitFile, type Proc,
} from "../src/waker";

const ENV = "/home/you/.config/boxbook/mailman-acme-website.env";
const DIR = "/home/you/acme";
const PROMPT = "WARNING: Loading development channels\n ❯ 1. I am using this for local development\n   2. Exit";
/** A running session: claude, the tsx launcher under it, and the mailman node process under that. */
const session = (envFile: string, cwd = DIR, pid = 100): Proc[] => [
  { pid, ppid: 1, comm: "claude", cwd },
  { pid: pid + 1, ppid: pid, comm: "node", cwd, mailmanEnvFile: envFile },
  { pid: pid + 2, ppid: pid + 1, comm: "node", cwd, mailmanEnvFile: envFile },
];
const claude = (cwd: string, pid = 20): Proc => ({ pid, comm: "claude", cwd });
const MIN = 60_000;

describe("waker", () => {
  test("isAgentEnvFile takes mailman.env and mailman-<slug>.env only", () => {
    for (const n of ["mailman.env", "mailman-acme-website.env", "mailman-a1.env"]) assert.equal(isAgentEnvFile(n), true, n);
    for (const n of ["service-token.env", "mailman-.env", "mailman-Acme.env", "mailman-acme.env.bak", "xmailman-acme.env"]) assert.equal(isAgentEnvFile(n), false, n);
  });

  test("parseCard reads the slug and the first field that is a path", () => {
    const card = "[acme-website] Acme site · Claude Code · builds the site · /home/you/acme · registered Thu, Oct 1, 9:00 AM · approved · last checked never · last seen never";
    assert.deepEqual(parseCard(card), { slug: "acme-website", place: "/home/you/acme" });
    assert.deepEqual(parseCard("[duet-x] Triage · Duet · Claude Duet channel triage · approved"), { slug: "duet-x", place: undefined });
    assert.equal(parseCard("No agent"), null);
  });

  test("projectDirName turns every non-alphanumeric character into a dash", () => {
    assert.equal(projectDirName("/home/you/My.Repo_x"), "-home-you-My-Repo-x");
    assert.equal(projectDirName("/home/you/acme"), "-home-you-acme");
  });

  test("agentState: a mailman on this env file means live", () => {
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: session(ENV), tmuxSession: false }), "live");
  });

  test("agentState: an orphaned mailman (no claude above it) doesn't make the agent live", () => {
    const orphan: Proc[] = [{ pid: 11, ppid: 1, comm: "node", cwd: DIR, mailmanEnvFile: ENV }, { pid: 12, ppid: 11, comm: "node", cwd: DIR, mailmanEnvFile: ENV }];
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: orphan, tmuxSession: false }), "closed");
  });

  test("agentState: a mailman on another env file doesn't count", () => {
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: session("/home/you/.config/boxbook/mailman-other.env", "/home/you/other"), tmuxSession: false }), "closed");
  });

  test("agentState: our tmux session showing the channel warning is a prompt, even with claude in the folder", () => {
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: [claude(DIR)], tmuxSession: true, pane: PROMPT }), "prompt");
  });

  test("agentState: our tmux session without the warning is starting", () => {
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: [claude(DIR)], tmuxSession: true, pane: "Welcome back" }), "starting");
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: [], tmuxSession: true }), "starting");
  });

  test("agentState: claude in the folder without a mailman is foreign", () => {
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: [claude(DIR)], tmuxSession: false }), "foreign");
  });

  test("agentState: claude in another folder leaves the agent closed", () => {
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: [claude("/home/you/other")], tmuxSession: false }), "closed");
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: [], tmuxSession: false }), "closed");
  });

  test("showsChannelPrompt needs both lines of the warning", () => {
    assert.equal(showsChannelPrompt(PROMPT), true);
    assert.equal(showsChannelPrompt("Loading development channels"), false);
    assert.equal(showsChannelPrompt(), false);
  });

  test("launchGate: once per 10 minutes, give up after 3 launches in an hour", () => {
    const now = 1_000 * MIN;
    assert.equal(launchGate([], now), "ok");
    assert.equal(launchGate([now - 5 * MIN], now), "wait");
    assert.equal(launchGate([now - 11 * MIN], now), "ok");
    assert.equal(launchGate([now - 50 * MIN, now - 30 * MIN, now - 15 * MIN], now), "give-up");
    assert.equal(launchGate([now - 130 * MIN, now - 70 * MIN, now - 15 * MIN], now), "ok");
  });

  test("launchGate: giving up sticks, even after those launches are more than an hour old", () => {
    const now = 1_000 * MIN;
    assert.equal(launchGate([now - 200 * MIN, now - 190 * MIN, now - 180 * MIN], now), "give-up");
    assert.equal(launchGate([now - 61 * MIN, now - 30 * MIN, now - 15 * MIN], now), "give-up"); // 3 launches within 46 minutes
  });

  test("needsResolve: new or changed env files, and every 10 minutes", () => {
    const now = 1_000 * MIN;
    assert.equal(needsResolve(undefined, 5, now), true);
    assert.equal(needsResolve({ mtimeMs: 4, resolvedAt: now - MIN }, 5, now), true);
    assert.equal(needsResolve({ mtimeMs: 5, resolvedAt: now - 11 * MIN }, 5, now), true);
    assert.equal(needsResolve({ mtimeMs: 5, resolvedAt: now - 5 * MIN }, 5, now), false);
  });

  test("launchArgv builds the tmux command with a clean environment", () => {
    const o = { slug: "acme-website", folder: DIR, claude: "/home/you/.local/bin/claude", path: "/usr/bin:/bin", resume: true, scope: false };
    const a = launchArgv(o);
    assert.equal(a[0], "tmux");
    assert.deepEqual(a.slice(1, 4), ["new-session", "-d", "-s"]);
    assert.equal(a[a.indexOf("-s") + 1], "acme-website");
    assert.equal(a[a.indexOf("-c") + 1], DIR);
    assert.equal(a[a.indexOf("-e") + 1], "PATH=/usr/bin:/bin");
    const sh = a[a.indexOf("sh") + 2];
    assert.equal(a[a.indexOf("sh") + 1], "-c");
    assert.match(sh, /CLAUDE/);
    assert.match(sh, /unset/);
    assert.match(sh, /exec "\$0" "\$@"/);
    assert.equal(a[a.indexOf("sh") + 3], "/home/you/.local/bin/claude");
    assert.deepEqual(a.slice(-6), ["/home/you/.local/bin/claude", "--remote-control", "--continue", "--dangerously-skip-permissions", "--dangerously-load-development-channels", "server:boxbook-mail"]);

    const fresh = launchArgv({ ...o, resume: false });
    assert.ok(!fresh.includes("--continue"));
    assert.deepEqual(fresh.slice(-4), ["--remote-control", "--dangerously-skip-permissions", "--dangerously-load-development-channels", "server:boxbook-mail"]);

    const scoped = launchArgv({ ...o, scope: true });
    assert.deepEqual(scoped.slice(0, 6), ["systemd-run", "--user", "--scope", "--quiet", "--collect", "tmux"]);
  });

  test("launchArgv's shell script really unsets CLAUDE* variables", async () => {
    const { execFileSync } = await import("node:child_process");
    const a = launchArgv({ slug: "s", folder: DIR, claude: "/usr/bin/env", path: "/usr/bin:/bin", resume: false, scope: false });
    const i = a.indexOf("sh");
    const out = execFileSync("sh", ["-c", a[i + 2], "/usr/bin/env"], { env: { PATH: "/usr/bin:/bin", CLAUDECODE: "1", CLAUDE_CODE_CHILD_SESSION: "1", KEEP: "yes" } }).toString();
    assert.doesNotMatch(out, /^CLAUDE/m);
    assert.match(out, /^KEEP=yes$/m);
  });

  test("unitFile runs the waker from this checkout and restarts it", () => {
    const u = unitFile({ repo: "/home/you/boxbook", node: "/usr/bin/node", path: "/usr/local/bin:/usr/bin" });
    assert.match(u, /^ExecStart="\/usr\/bin\/node" "\/home\/you\/boxbook\/node_modules\/tsx\/dist\/cli\.mjs" "\/home\/you\/boxbook\/scripts\/waker\.ts"$/m);
    assert.match(u, /^Environment="PATH=\/usr\/local\/bin:\/usr\/bin"$/m);
    assert.match(u, /^WorkingDirectory=\/home\/you\/boxbook$/m);
    assert.match(u, /^Restart=always$/m);
    assert.match(u, /^WantedBy=default\.target$/m);
  });

  test("cleanPath drops the entries npm run adds, so woken agents don't get this checkout's tools", () => {
    const p = "/home/you/boxbook/node_modules/.bin:/home/you/node_modules/.bin:/usr/lib/node_modules/npm/node_modules/@npmcli/run-script/lib/node-gyp-bin:/home/you/.local/bin:/usr/bin:/usr/bin";
    assert.equal(cleanPath(p), "/home/you/.local/bin:/usr/bin");
    assert.equal(cleanPath(""), "");
  });

  test("unitFile quotes paths with spaces and escapes systemd's % and $", () => {
    const u = unitFile({ repo: "/home/you/my box", node: "/usr/bin/node", path: "/mnt/c/Program Files/x:/mnt/c/a%b:/usr/bin" });
    const line = (k: string) => u.split("\n").find((l) => l.startsWith(`${k}=`));
    assert.equal(line("Environment"), 'Environment="PATH=/mnt/c/Program Files/x:/mnt/c/a%%b:/usr/bin"');
    assert.equal(line("ExecStart"), 'ExecStart="/usr/bin/node" "/home/you/my box/node_modules/tsx/dist/cli.mjs" "/home/you/my box/scripts/waker.ts"');
    assert.equal(line("WorkingDirectory"), "WorkingDirectory=/home/you/my box");
    assert.equal(unitFile({ repo: "/home/you/$x", node: "/usr/bin/node", path: "/usr/bin" }).split("\n").find((l) => l.startsWith("ExecStart="))?.includes('"/home/you/$$x/scripts/waker.ts"'), true);
  });

  test("dedupeBySlug keeps the first agent per slug", () => {
    const d = dedupeBySlug([{ slug: "a", f: 1 }, { slug: "b", f: 2 }, { slug: "a", f: 3 }]);
    assert.deepEqual(d, [{ slug: "a", f: 1 }, { slug: "b", f: 2 }]);
  });
});

describe("waker: a sign-in that ended", () => {
  test("is left alone until its sign-in file changes", async () => {
    const { skipEndedSignIn } = await import("../src/waker");
    assert.equal(skipEndedSignIn(undefined, 1000), false, "never ended: check it");
    assert.equal(skipEndedSignIn(1000, 1000), true, "ended and unchanged: skip");
    assert.equal(skipEndedSignIn(1000, 2000), false, "signed in again: check it");
    assert.equal(skipEndedSignIn(0, undefined), true, "ended with no file, still none: skip");
    assert.equal(skipEndedSignIn(0, 2000), false, "a file appeared: check it");
  });
});

describe("waker: review fixes", () => {
  test("a launch that went live doesn't count toward giving up", () => {
    const M = 60_000;
    // 9:00, 9:12 and 9:30, each one live afterwards: the third leaves one entry, and the next mail still wakes it.
    let h: number[] = [];
    for (const t of [0, 12 * M, 30 * M]) {
      assert.equal(launchGate(h, t), "ok");
      h = afterLive([...h, t]);
    }
    assert.deepEqual(h, [30 * M]);
    assert.equal(launchGate(h, 35 * M), "wait", "still at most one launch per 10 minutes");
    assert.equal(launchGate(h, 41 * M), "ok");
    assert.deepEqual(afterLive([]), []);
    // Never live: three launches in an hour still give up.
    assert.equal(launchGate([0, 12 * M, 30 * M], 45 * M), "give-up");
  });

  test("CLAUDE_CONFIG_DIR reaches the session; other CLAUDE* variables don't", async () => {
    const o = { slug: "s", folder: "/tmp", claude: "/usr/bin/env", path: "/usr/bin:/bin", resume: false, scope: false };
    const a = launchArgv({ ...o, configDir: "/home/u/.claude-work" });
    assert.ok(a.join(" ").includes("-e CLAUDE_CONFIG_DIR=/home/u/.claude-work"));
    assert.ok(!launchArgv(o).join(" ").includes("CLAUDE_CONFIG_DIR="));
    const i = a.indexOf("sh");
    const { execFileSync } = await import("node:child_process");
    const out = execFileSync("sh", ["-c", a[i + 2], "/usr/bin/env"], { env: { PATH: "/usr/bin:/bin", CLAUDECODE: "1", CLAUDE_CONFIG_DIR: "/home/u/.claude-work", CLAUDE_CONFIG_DIRX: "1" } }).toString();
    assert.deepEqual(out.split("\n").filter((l) => l.startsWith("CLAUDE")), ["CLAUDE_CONFIG_DIR=/home/u/.claude-work"]);
  });
});

describe("waker: wake controls and Antigravity skip guard", () => {
  test("parseCard reads wake target when present and stays backward-compatible", () => {
    const withWake = "[acme-website] Acme site · Antigravity · builds the site · /home/you/acme · approved · wake antigravity";
    assert.deepEqual(parseCard(withWake), { slug: "acme-website", place: "/home/you/acme", wake: "antigravity" });
    assert.deepEqual(parseCard("[a] A · Claude Code · approved · wake off"), { slug: "a", place: undefined, wake: "off" });
    // An agent's own status or purpose starting with "wake " can't spoof the trailing owner-controlled wake field.
    assert.deepEqual(parseCard("[a] A · Claude Code · wake antigravity · /home/you/acme · wake claude-code · approved · wake off"), { slug: "a", place: "/home/you/acme", wake: "off" });
    assert.deepEqual(parseCard("[a] A · Claude Code · wake antigravity · /home/you/acme · approved"), { slug: "a", place: "/home/you/acme" });
  });

  test("normalizeRunner, parseWakeSetting, parseDisabledRunners and effectiveWake", () => {
    assert.equal(normalizeRunner("claude"), "claude-code");
    assert.equal(normalizeRunner("CLAUDE-CODE"), "claude-code");
    assert.equal(normalizeRunner("agy"), "antigravity");
    assert.equal(normalizeRunner("gemini"), "antigravity");
    assert.equal(normalizeRunner("google"), "antigravity");
    assert.equal(normalizeRunner("unknown"), null);

    assert.equal(parseWakeSetting(undefined), "auto");
    assert.equal(parseWakeSetting("auto"), "auto");
    assert.equal(parseWakeSetting("off"), "off");
    assert.equal(parseWakeSetting("gemini"), "antigravity");
    assert.equal(parseWakeSetting("claude"), "claude-code");

    assert.deepEqual(parseDisabledRunners({ argv: ["--disable", "claude-code"] }), ["claude-code"]);
    assert.deepEqual(parseDisabledRunners({ argv: ["--only=gemini"] }), ["claude-code", "codex"]);
    assert.deepEqual(parseDisabledRunners({ envDisable: "claude" }), ["claude-code"]);
    assert.deepEqual(parseDisabledRunners({ envOnly: "agy" }), ["claude-code", "codex"]);
    assert.deepEqual(parseDisabledRunners({ envOnly: "claude,agy" }), ["codex"]);

    // Local overrides can select a runner only while the owner has wake enabled.
    assert.equal(effectiveWake({ cardWake: "off", envWake: "claude" }), "off");
    assert.equal(effectiveWake({ cardWake: "off", envWake: "codex" }), "off");
    assert.equal(effectiveWake({ cardWake: "antigravity" }), "antigravity");
    assert.equal(effectiveWake({ cardWake: "off" }), "off");
    assert.equal(effectiveWake({ envWake: "off", cardWake: "antigravity" }), "off");
    assert.equal(effectiveWake({ envWake: "gemini", cardWake: "claude-code" }), "antigravity");
    assert.equal(effectiveWake({ cardWake: "claude-code", disabledRunners: ["claude-code"] }), "off");
    assert.equal(effectiveWake({ cardWake: "antigravity", disabledRunners: ["claude-code"] }), "antigravity");
  });

  test("the Claude channel and tmux waker ring only for a Claude target", () => {
    for (const wake of ["off", "antigravity", "codex", "claude-code"]) {
      const card = parseCard(`[example] Example · approved · wake ${wake}`)!;
      const target = effectiveWake({ cardWake: card.wake });
      assert.equal(shouldSkipWaker(target) === null, wake === "claude-code");
    }
  });

  test("shouldSkipWaker skips off, Codex and Antigravity agents in the WSL waker", () => {
    assert.equal(isAgentEnvFile("codex-example-dev.env"), false);
    assert.equal(shouldSkipWaker("off"), "off");
    assert.equal(shouldSkipWaker(parseCard("[dev] D · Codex · wake codex")!.wake!), "codex");
    assert.equal(effectiveWake({ envWake: "claude", cardWake: "codex" }), "off");
    assert.equal(shouldSkipWaker("antigravity"), "antigravity");
    assert.equal(shouldSkipWaker("claude-code"), null);
  });

  test("agentState matches claude via argv0 wrapper", () => {
    const wrappedClaude: Proc = { pid: 31, comm: "node", argv0: "/home/you/.local/bin/claude", cwd: DIR };
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: [wrappedClaude], tmuxSession: false }), "foreign");
    assert.equal(agentState({ envFile: ENV, folder: DIR, procs: session(ENV).map((p) => (p.comm === "claude" ? { ...p, comm: "node", argv0: "/home/you/.local/bin/claude" } : p)), tmuxSession: false }), "live");
  });

  test("unitFile appends extraArgs and needsResolve accepts custom maxAgeMs", () => {
    const u = unitFile({ repo: "/home/you/boxbook", node: "/usr/bin/node", path: "/usr/bin", extraArgs: ["--disable", "claude-code"] });
    assert.match(u, /scripts\/waker\.ts" "--disable" "claude-code"$/m);
    assert.equal(needsResolve({ mtimeMs: 5, resolvedAt: 0 }, 5, 3 * MIN, 2 * MIN), true);
    assert.equal(needsResolve({ mtimeMs: 5, resolvedAt: 0 }, 5, 1 * MIN, 2 * MIN), false);
  });
  test("tmuxDoorbellAllowed needs the card to say claude-code, whatever the local override", () => {
    assert.equal(tmuxDoorbellAllowed({ cardWake: "claude-code" }), true);
    assert.equal(tmuxDoorbellAllowed({ envWake: "claude-code", cardWake: "claude-code" }), true);
    assert.equal(tmuxDoorbellAllowed({ envWake: "claude-code", cardWake: "off" }), false, "the owner turned wake off");
    assert.equal(tmuxDoorbellAllowed({ envWake: "claude-code", cardWake: "antigravity" }), false, "another runner's mailbox");
    assert.equal(tmuxDoorbellAllowed({ envWake: "claude-code" }), false, "a card that couldn't be read");
    assert.equal(tmuxDoorbellAllowed({}), false);
    assert.equal(tmuxDoorbellAllowed({ envWake: "off", cardWake: "claude-code" }), false);
    assert.equal(tmuxDoorbellAllowed({ envWake: "gemini", cardWake: "claude-code" }), false);
    assert.equal(tmuxDoorbellAllowed({ cardWake: "claude-code", disabledRunners: ["claude-code"] }), false);
  });
});
