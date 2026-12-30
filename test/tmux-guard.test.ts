/** The tmux guard: which shell commands may never run against the shared tmux server, the hook that blocks them, and a scan of this repo. Run: npm test */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { tmuxProblem } from "../scripts/tmux-guard.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const GUARD = join(ROOT, "scripts", "tmux-guard.mjs");

describe("tmux guard", () => {
  test("a bare kill-server is refused, however it is dressed up", () => {
    for (const c of [
      "tmux kill-server",
      "npm test; tmux new-session -d -s scratch 'cat'; tmux kill-server",
      "export TMUX_TMPDIR=/tmp/scratch; tmux kill-server", // inside tmux, $TMUX still names the shared server
      "TMUX= tmux kill-server",
      "/usr/bin/tmux kill-server",
      "sudo tmux kill-server",
      "(cd /tmp && tmux kill-server)",
      "echo $(tmux kill-server)",
      "tmux -2 kill-server",
      "tmux -f /dev/null kill-server",
      "tmux new -d -s x \\; kill-server",
    ]) assert.match(tmuxProblem(c) ?? "", /kill-server/, c);
  });
  test("a private socket makes the same commands fine", () => {
    for (const c of [
      "tmux -S /tmp/scratch/t.sock kill-server",
      "tmux -L scratch kill-server",
      "tmux -Lscratch kill-server",
      'tmux -S "$S" new-session -d -s t "sleep 60"; tmux -S "$S" kill-server',
      "tmux -u -S /tmp/t.sock kill-session",
    ]) assert.equal(tmuxProblem(c), null, c);
  });
  test("kill-session needs an exact target on the shared server, and never -a", () => {
    assert.match(tmuxProblem("tmux kill-session") ?? "", /kill-session/);
    assert.match(tmuxProblem("tmux kill-session -a") ?? "", /kill-session/);
    assert.match(tmuxProblem("tmux kill-session -a -t =mine") ?? "", /kill-session/);
    assert.match(tmuxProblem("tmux kill-session -t") ?? "", /kill-session/);
    assert.equal(tmuxProblem("tmux kill-session -t =acme-website"), null);
    assert.equal(tmuxProblem("tmux kill-session -t=acme-website"), null);
  });
  test("killing tmux by process name is refused", () => {
    for (const c of ["pkill tmux", "pkill -f 'tmux: server'", "killall tmux", "sudo killall -9 tmux", "kill $(pgrep tmux)", "pgrep -x tmux | xargs kill -9", "kill -9 `pidof tmux`"]) {
      assert.ok(tmuxProblem(c), c);
    }
  });
  test("ordinary commands pass, including ones that only mention the words", () => {
    for (const c of [
      "tmux ls",
      "tmux has-session -t =acme-website",
      "tmux send-keys -t %3 -l -- hello",
      "tmux new-session -d -s acme-website -c ~/projects/acme-website claude",
      "grep -rn 'kill-server' scripts test",
      "echo 'never run tmux kill-server'",
      'git commit -m "guard against tmux kill-server"',
      "pgrep -a tmux",
      "npm test",
      "",
    ]) assert.equal(tmuxProblem(c), null, c);
  });

  test("review findings: shapes that used to slip through are refused", () => {
    for (const c of [
      'S="$(mktemp)"; tmux kill-server',
      'A="`date`"; tmux kill-server',
      "tmux ls\\; kill-server",
      "bash -lc 'tmux kill-server'",
      "sh -ec 'tmux kill-server'",
      "sh -c -- 'tmux kill-server'",
      "env -u TMUX tmux kill-server",
      "env -u TMUX TMUX_TMPDIR=/tmp/x tmux kill-server",
      "sudo -u root tmux kill-server",
      "timeout 5 tmux kill-server",
      "nice -n 10 tmux kill-server",
      "tmux -L default kill-server",
      "tmux -S /tmp/tmux-1000/default kill-server",
      'tmux -S "${TMUX%%,*}" kill-server',
      "tmux \\\nkill-server",
      "tmux \\\n  kill-server",
      "tmux kill-ser",
      "tmux -uf /dev/null kill-server",
      "tmux -2f /dev/null kill-server",
      "if true; then tmux kill-server; fi",
      "for i in 1; do tmux kill-server; done",
      "tmux kill-server>/dev/null",
      "tmux 2>&1 kill-server",
      "tmux &>/dev/null kill-server",
      "bash <<EOF\ntmux kill-server\nEOF",
      "cat <<EOF\n$(tmux kill-server)\nEOF",
      "watch -n 5 'tmux kill-server'",
      "cat <<'EOF'\nonly text\nEOF\ntmux kill-server", // a real command after a heredoc's end
      "xargs -I{} sh -c 'tmux kill-server'",
    ]) assert.match(tmuxProblem(c) ?? "", /kill-server/, c);
    for (const c of ["tmux kill-ses", "tmux kill-session -t acme", "tmux kill-session -t 'acme*'", "tmux kill-session -t =", "tmux kill-session -at =mine"]) {
      assert.match(tmuxProblem(c) ?? "", /kill-session/, c);
    }
    for (const c of ["pgrep tmux | xargs -r -n 1 kill -9", "P=$(pgrep tmux); kill $P"]) assert.ok(tmuxProblem(c), c);
  });
  test("review findings: text that only mentions the words is not a command", () => {
    for (const c of [
      'echo "$(date)" && echo "foo; tmux kill-server"',
      "git commit -m \"$(cat <<'EOF'\nGuard against:\ntmux kill-server\nEOF\n)\"",
      "gh pr create --body \"$(cat <<'EOF'\nFixes:\ntmux kill-server\nEOF\n)\"",
      "cat <<'EOF'\ntmux kill-server\nEOF",
      "cat <<-EOF\n\ttmux kill-server\n\tEOF\nnpm test",
      "# example: foo; tmux kill-server\nnpm test",
      "npm test # then never tmux kill-server",
      "pkill -f mailman-tmux",
      "pgrep -a tmux; kill -0 12345",
      'tmux -S "${S}" kill-server',
      "tmux -S ${S} kill-server",
      "tmux -L test-doorbell kill-server 2>/dev/null",
    ]) assert.equal(tmuxProblem(c), null, c);
  });

  const hook = (input: string) => spawnSync(process.execPath, [GUARD], { input, encoding: "utf8" });
  test("as a Claude Code hook it blocks the command (exit 2) and says why; nothing is run", () => {
    const blocked = hook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "tmux kill-server" } }));
    assert.equal(blocked.status, 2);
    assert.match(blocked.stderr, /private socket/);
    assert.equal(hook(JSON.stringify({ tool_name: "Bash", tool_input: { command: "tmux -L scratch kill-server" } })).status, 0);
    assert.equal(hook(JSON.stringify({ tool_name: "Read", tool_input: { file_path: "/tmp/x" } })).status, 0);
    assert.equal(hook("not json").status, 0, "a hook that can't read its input must not block every command");
  });
  test("the hook line in .claude/settings.json works in a folder with spaces, and lets commands through when the guard is missing or the input is broken", () => {
    const line = JSON.parse(readFileSync(join(ROOT, ".claude", "settings.json"), "utf8")).hooks.PreToolUse[0].hooks[0].command as string;
    const dir = mkdtempSync(join(tmpdir(), "guard hook "));
    try {
      const run = (project: string, input: string) => spawnSync("sh", ["-c", line], { input, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: project } });
      mkdirSync(join(dir, "with guard", "scripts"), { recursive: true });
      mkdirSync(join(dir, "older branch"));
      cpSync(GUARD, join(dir, "with guard", "scripts", "tmux-guard.mjs"));
      const call = JSON.stringify({ tool_name: "Bash", tool_input: { command: "tmux kill-server" } });
      assert.equal(run(join(dir, "with guard"), call).status, 2);
      assert.equal(run(join(dir, "with guard"), JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm test" } })).status, 0);
      const broken = run(join(dir, "with guard"), '{"tool_name":"Bash","tool_input":{"command":"tmux kill-ser');
      assert.equal(broken.status, 0);
      assert.match(broken.stderr, /could not read/);
      assert.doesNotMatch(broken.stderr, /kill-ser/, "the diagnostic must not repeat the command");
      assert.equal(run(join(dir, "older branch"), call).status, 0, "a checkout without the guard keeps its shell");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  test("as a command it checks its argument, for agents without hooks", () => {
    const r = spawnSync(process.execPath, [GUARD, "tmux kill-server"], { encoding: "utf8" });
    assert.equal(r.status, 2);
    assert.equal(spawnSync(process.execPath, [GUARD, "tmux ls"], { encoding: "utf8" }).status, 0);
  });

  // A conservative lint: it reads text, so a comment or a message counts too. Keep both lists short.
  // Only these may start tmux on the shared server (the waker's launch path, and the doorbell that types into a pane it is given).
  const MAY_CALL_TMUX = new Set(["scripts/waker.ts", "src/waker.ts", "test/waker.test.ts", "scripts/mailman-tmux.ts", "scripts/tmux-guard.mjs", "test/tmux-guard.test.ts"]);
  const MAY_NAME_KILLS = new Set(["scripts/tmux-guard.mjs", "test/tmux-guard.test.ts"]);
  test("no script or test in this repo runs tmux outside a short allowlist, or names a tmux kill at all", () => {
    const files = ["scripts", "src", "test"].flatMap((d) => readdirSync(join(ROOT, d), { recursive: true, encoding: "utf8" }).map((f) => `${d}/${f.replaceAll("\\", "/")}`)).filter((f) => /\.(ts|mts|mjs|js|sh|ps1)$/.test(f));
    assert.ok(files.length > 20);
    for (const f of files) {
      const text = readFileSync(join(ROOT, f), "utf8");
      if (!MAY_CALL_TMUX.has(f)) assert.doesNotMatch(text, /(["'`])(?:[^"'`\s]*\/)?tmux\1|["'`](?:[^"'`\s]*\/)?tmux /, `${f} runs tmux: give it a private socket (-S/-L) and add it to MAY_CALL_TMUX with a reason`);
      if (!MAY_NAME_KILLS.has(f)) assert.doesNotMatch(text, /kill-server|kill-session|(pkill|killall)[^\n]*tmux/, `${f} names a tmux kill`);
    }
  });
});
