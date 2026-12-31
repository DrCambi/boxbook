/**
 * The tmux doorbell: the mailman for a Claude Code session that has no channels, e.g. one pointed at a
 * local model (ANTHROPIC_BASE_URL set to Ollama or another gateway), where Claude Code ignores
 * --dangerously-load-development-channels. It polls one agent's mailbox exactly as mailman.ts does and
 * types one fixed line into the tmux pane the session runs in.
 *   MAILMAN_ENV_FILE=~/.config/boxbook/mailman-<slug>.env npm run mailman:tmux -- <tmux-pane> [--once] [--dry-run]
 * Settings and sign-in are the mailman's: BOXBOOK_URL, BOXBOOK_AGENT_KEY (required); CF_ACCESS_CLIENT_ID,
 * CF_ACCESS_CLIENT_SECRET, or else the agent's sign-in file; MAILMAN_INTERVAL_SECONDS (default 30);
 * MAILMAN_WAKE=off pauses it. --once polls one time (and rings if there is mail); --dry-run never types.
 * It exits when the pane is gone. Everything it prints goes to stderr.
 *
 * With --run it starts Cursor for each batch of new mail instead of typing, and uses no tmux:
 *   MAILMAN_ENV_FILE=... npm run mailman:cursor -- <cursor-agent> [--once] [--dry-run]
 * Cursor runs in the agent's folder (BOXBOOK_AGENT_DIR, else the current one), limited by its .cursor/cli.json to
 * the mailbox; this refuses to run without that. MAILMAN_RUN_TIMEOUT_SECONDS (default 600) stops a stuck run.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import type { WakeRunner } from "../src/db";
import { cursorCommand, cursorProblem, doorbellText, envFilePath, mailmanEnv, newMessages, parseDoorbellArgs, parseEnvFile, parsePaneState, parsePeek, pruneSeen, slugOfEnvFile } from "../src/mailman";
import { loginCommand, signInEndedText } from "../src/mailman-login";
import { parseCard, parseDisabledRunners, parseWakeSetting, skipEndedSignIn, tmuxDoorbellAllowed } from "../src/waker";
import { SignInEnded, loginPath } from "./login-file";
import { NotRestricted, mailCall } from "./mail-client";

const parsed = parseDoorbellArgs(process.argv.slice(2));
if ("error" in parsed) {
  console.error(`mailman-tmux: ${parsed.error}. Usage: npm run mailman:tmux -- <tmux-pane> [--once] [--dry-run]   (a pane id like %3, or session:window), or npm run mailman:cursor -- <cursor-agent> [--once] [--dry-run]`);
  process.exit(2);
}
const { once, dryRun, run } = parsed;

const file = envFilePath(process.env, homedir());
if (process.env.MAILMAN_ENV_FILE && !existsSync(file)) {
  console.error(`mailman-tmux: MAILMAN_ENV_FILE ${file} doesn't exist`);
  process.exit(1);
}
const readEnv = () => mailmanEnv(existsSync(file) ? parseEnvFile(readFileSync(file, "utf8")) : {}, process.env);
const env = readEnv();
const { BOXBOOK_URL, BOXBOOK_AGENT_KEY: key } = env;
if (!BOXBOOK_URL || !key) {
  console.error(`mailman-tmux: set BOXBOOK_URL and BOXBOOK_AGENT_KEY in ${file} (or MAILMAN_ENV_FILE), or in the environment`);
  process.exit(1);
}
const base = BOXBOOK_URL.replace(/\/+$/, "");
const interval = Math.max(1, Number(env.MAILMAN_INTERVAL_SECONDS) || 30) * 1000;
const ME_TTL_MS = 2 * 60_000;

const tmux = (...a: string[]) => execFileSync("tmux", a, { stdio: ["ignore", "pipe", "pipe"] }).toString().trim();
/** One pane's state, or null when it no longer exists (or, once pinned, when anything else answers for it). */
function paneState(target: string, pinnedId?: string) {
  try {
    return parsePaneState(tmux("display-message", "-p", "-t", target, "#{pane_id} #{pane_dead} #{pane_in_mode}"), pinnedId);
  } catch {
    return null;
  }
}
/** Pin the pane id once: `session:window` means whichever pane is active there, which moves when a window is split. */
function pinPane(target: string): string {
  const pinned = paneState(target);
  if (!pinned || pinned.dead) {
    console.error(`mailman-tmux: no live tmux pane at ${target}; start the session first`);
    process.exit(1);
  }
  return pinned.id;
}

const runDir = env.BOXBOOK_AGENT_DIR || process.cwd();
const runTimeout = Math.max(1, Number(env.MAILMAN_RUN_TIMEOUT_SECONDS) || 600) * 1000;
/** Starts Cursor in the agent's folder, no shell, and waits. Boxbook's key and Access token stay out of its environment: tool mode reads them itself. */
function cursor(args: string[], timeout: number, stdout: "ignore" | "pipe") {
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(BOXBOOK_|CF_ACCESS_)/i.test(k)));
  const [exe, ...first] = cursorCommand(run!, (dir) => readdirSync(dir));
  return execFileSync(exe, [...first, ...args], { cwd: runDir, env: childEnv, timeout, killSignal: "SIGKILL", stdio: ["ignore", stdout, "inherit"] });
}
/** Asked at the start and again before every run, since Cursor's settings can change in between: anything but a clear yes stops the doorbell, with the mail unread. */
function checkCursor() {
  let problem: string | null;
  try {
    const cliJson = join(runDir, ".cursor", "cli.json");
    problem = cursorProblem(cursor(["mcp", "list"], 60_000, "pipe").toString(), existsSync(cliJson) ? readFileSync(cliJson, "utf8") : null);
  } catch (err) {
    problem = `can't start Cursor: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`;
  }
  if (!problem) return;
  console.error(`mailman-tmux: not running Cursor in ${runDir}: ${problem}`);
  process.exit(1);
}
if (run) checkCursor();
const pane = run ? "" : pinPane(parsed.pane);

/** One fresh Cursor run. A failed one may already have answered some mail, so it is reported and never repeated. */
function runCursor(text: string): boolean {
  checkCursor();
  try {
    cursor(["-p", "--trust", text], runTimeout, "ignore");
    return true;
  } catch (err) {
    console.error(`mailman-tmux: the Cursor run failed or timed out (${(err as NodeJS.ErrnoException).code ?? `exit ${(err as { status?: number }).status}`}). It may have done part of the work, so it isn't repeated; check the mailbox.`);
    return false;
  }
}

/** Types the line literally (-l and --: no key names or options are read from it), then submits it; or runs Cursor. False when that run failed. */
function ring(text: string): boolean {
  if (dryRun) {
    console.error(`mailman-tmux: dry run, would ${run ? "run Cursor with" : "type"}: ${text}`);
    return true;
  }
  if (run) return runCursor(text);
  try {
    tmux("send-keys", "-t", pane, "-l", "--", text);
    tmux("send-keys", "-t", pane, "Enter");
    return true;
  } catch (err) {
    if (paneState(pane, pane)) throw err;
    console.error(`mailman-tmux: pane ${pane} is gone, exiting`); // it closed between the check and the ring
    process.exit(0);
  }
}

const seen = new Set<string>();
/** How much was unread when the last Cursor run succeeded, until the next check. */
let unreadAtRun: number | undefined;
let paused = false;
let cachedCard: { wake?: WakeRunner; at: number } | undefined;
const slug = slugOfEnvFile(file) ?? undefined;
/** The file as it is now, so a key replaced while this runs (`mailman rotate`) is used from the next call on. */
const callEnv = () => {
  const cur = readEnv();
  return { ...cur, BOXBOOK_URL, BOXBOOK_AGENT_KEY: cur.BOXBOOK_AGENT_KEY || key, slug };
};
let endedSaid = false;
/** The sign-in file's mtime when the sign-in was seen to have ended (0 = no file); polling waits for it to change. */
let endedMtime: number | undefined;
const loginMtime = () => {
  try {
    return slug ? statSync(loginPath(slug)).mtimeMs : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Say once that the owner has to sign in again: on stderr only. Unlike the mailman's channel event this is
 * never typed, since it holds a shell command and a typed line is a prompt the session may act on.
 */
function signInEnded() {
  endedMtime = loginMtime() ?? 0;
  if (endedSaid) return;
  endedSaid = true;
  const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const text = signInEndedText(loginCommand({ checkout, folder: readEnv().BOXBOOK_AGENT_DIR || process.cwd(), slug: slug! }));
  console.error(`mailman-tmux: ${text}`);
}

/** May it type? MAILMAN_WAKE=off and WAKER_DISABLE/WAKER_ONLY turn it off locally; beyond that the card must say claude-code (tmuxDoorbellAllowed). */
async function doorbellEnabled(): Promise<boolean> {
  const cur = readEnv();
  const disabledRunners = parseDisabledRunners({ envDisable: cur.WAKER_DISABLE, envOnly: cur.WAKER_ONLY });
  if (parseWakeSetting(cur.MAILMAN_WAKE) === "off" || disabledRunners.includes("claude-code")) return false;
  if (run || !cachedCard || Date.now() - cachedCard.at >= ME_TTL_MS) { // a run costs money: always ask first
    const card = parseCard(await mailCall(callEnv(), { action: "me" }));
    cachedCard = { wake: card?.wake, at: Date.now() };
  }
  return tmuxDoorbellAllowed({ envWake: cur.MAILMAN_WAKE, cardWake: cachedCard.wake, disabledRunners });
}

/** One check. Returns false when it failed, so --once can exit non-zero. */
async function poll(): Promise<boolean> {
  if (skipEndedSignIn(endedMtime, loginMtime())) return true; // waiting for the owner to sign in again
  try {
    const peeked = await mailCall(callEnv(), { action: "peek", limit: 50 });
    const found = parsePeek(peeked);
    const unread = parseInt(peeked, 10) || 0; // "<n> unread": all of it, where `found` stops at the 50 newest
    // A run opens the oldest 50. If it got through some mail and left the rest, ring for the rest; if it opened nothing, don't.
    if (unreadAtRun !== undefined && unread < unreadAtRun) seen.clear();
    unreadAtRun = undefined;
    endedSaid = false;
    endedMtime = undefined;
    const fresh = newMessages(seen, found);
    if (once) console.error(`mailman-tmux: peek ok, ${found.length}${found.length === 50 ? "+" : ""} unread`);
    if (fresh.length) {
      if (!(await doorbellEnabled())) {
        if (!paused) console.error("mailman-tmux: wake is off or set to another runner, pausing doorbell");
        paused = true;
        return true;
      }
      if (paused) console.error("mailman-tmux: wake is on, resuming doorbell");
      paused = false;
      // Copy mode swallows typed keys: leave the mail unannounced and try again on the next check.
      if (!run && !dryRun && paneState(pane, pane)?.inMode) return true;
      const rang = ring(doorbellText(fresh.length, !run));
      for (const h of fresh) seen.add(h.message_id);
      if (!rang) return false;
      if (run) unreadAtRun = unread;
    }
    pruneSeen(seen, found); // keep only what this poll returned, so `seen` stays small
    return true;
  } catch (err) {
    if (err instanceof SignInEnded && slug) {
      signInEnded();
      return false;
    }
    if (err instanceof NotRestricted) {
      console.error(`mailman-tmux: ${err.message} Stopping.`);
      process.exit(1);
    }
    console.error(`mailman-tmux: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

async function main() {
  console.error(`mailman-tmux: watching ${base} every ${interval / 1000}s for ${run ? `Cursor in ${runDir}` : `pane ${pane}`}${dryRun ? " (dry run)" : ""}`);
  for (;;) {
    const state = run ? null : paneState(pane, pane);
    if (!run && (!state || state.dead)) {
      console.error(`mailman-tmux: pane ${pane} is gone, exiting`);
      process.exit(0);
    }
    const ok = await poll();
    if (once) process.exit(ok ? 0 : 1);
    await new Promise((r) => setTimeout(r, interval));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
