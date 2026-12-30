/**
 * The waker: starts a closed Claude Code agent's session when its Boxbook mailbox has unread mail.
 *   npm run waker                             watch in the foreground (Ctrl-C to stop)
 *   npm run waker -- --dry-run                say what it would do, never launch
 *   npm run waker -- --disable claude-code    turn off waking Claude Code agents globally (or --only claude-code)
 *   npm run waker -- install [--disable ...]  write and start the systemd user unit (boxbook-waker)
 * The agents are the mailman env files in WAKER_ENV_DIR (default ~/.config/boxbook): mailman.env and
 * mailman-<slug>.env. In each: MAILMAN_WAKE=off opts out locally, BOXBOOK_AGENT_DIR overrides the folder
 * (else the agent card's place). Antigravity agents (`kind: antigravity`) are skipped here because they wake
 * through their own Antigravity sidecar.
 * Linux only (reads /proc). Logs go to stderr (journalctl --user -u boxbook-waker); keys are never printed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type WakeRunner } from "../src/db";
import { envFilePath, parseEnvFile, slugOfEnvFile } from "../src/mailman";
import {
  afterLive, agentState, cleanPath, dedupeBySlug, effectiveWake, isAgentEnvFile, launchArgv, launchGate,
  needsResolve, parseCard, parseDisabledRunners, parseWakeSetting, projectDirName, shouldSkipWaker, skipEndedSignIn, unitFile, type Proc,
} from "../src/waker";
import { loginCommand, signInEndedText } from "../src/mailman-login";
import { SignInEnded, loginPath } from "./login-file";
import { mailCall, type MailEnv } from "./mail-client";

const home = homedir();
const tilde = (p: string) => p.replace(/^~(?=\/|$)/, home);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const dryRun = argv.includes("--dry-run");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** A path with symlinks resolved when it exists, so the same env file compares equal however it was named. */
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

if (argv[0] === "install") {
  install();
  process.exit(0);
}

const envDir = tilde(process.env.WAKER_ENV_DIR || "~/.config/boxbook");
const interval = Math.max(10, Number(process.env.WAKER_INTERVAL_SECONDS) || 60) * 1000;
const claudeHome = tilde(process.env.CLAUDE_CONFIG_DIR || "~/.claude");
const path = cleanPath(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin");
const disabledRunners = parseDisabledRunners({ argv, envDisable: process.env.WAKER_DISABLE, envOnly: process.env.WAKER_ONLY });

/** One line per agent per change: the same message for the same agent isn't repeated every minute. */
const said = new Map<string, string>();
function note(who: string, msg: string) {
  if (said.get(who) === msg) return;
  said.set(who, msg);
  console.error(`waker: ${who}: ${msg}`);
}

type Agent = { slug: string; envFile: string; env: MailEnv; dirSetting?: string; envWake?: string; wake: WakeRunner };
type Cached = { mtimeMs: number; resolvedAt: number; agent?: Agent };
const cache = new Map<string, Cached>();
// Sign-in files (written by `mailman login`) live beside the env files.
process.env.BOXBOOK_CONFIG_DIR ??= envDir;
/** Agents whose sign-in ended, by address: the sign-in file's mtime when that was seen (0 = no file). */
const ended = new Map<string, number>();
const loginMtime = (slug: string): number | undefined => {
  try {
    return statSync(loginPath(slug)).mtimeMs;
  } catch {
    return undefined;
  }
};
/** Note once that an agent's sign-in ended, with the command that signs it in again. */
function signInEnded(slug: string, who: string, folder?: string) {
  ended.set(slug, loginMtime(slug) ?? 0);
  note(who, signInEndedText(loginCommand({ checkout: repo, folder: folder || "<the agent's folder>", slug })));
}
const launches = new Map<string, number[]>();

/** Where a binary is, looked up on the cleaned PATH. */
function findBin(name: string): string | undefined {
  const r = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8", env: { ...process.env, PATH: path } });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

/** The agents to watch, from the env files; each file is resolved (a `me` call) when new or changed and every 10 minutes. */
async function agents(): Promise<Agent[]> {
  let names: string[] = [];
  try {
    names = readdirSync(envDir).filter(isAgentEnvFile).sort();
  } catch (e) {
    note("waker", `can't read ${envDir}: ${errText(e)}`);
  }
  const out: Agent[] = [];
  for (const name of names) {
    const envFile = join(envDir, name);
    try {
      const mtimeMs = statSync(envFile).mtimeMs;
      const fileSlug = slugOfEnvFile(envFile);
      if (fileSlug && skipEndedSignIn(ended.get(fileSlug), loginMtime(fileSlug))) continue; // waiting for the owner to sign in again
      if (fileSlug) ended.delete(fileSlug);
      let c = cache.get(envFile);
      if (!c || needsResolve(c, mtimeMs, Date.now())) {
        try {
          c = { mtimeMs, resolvedAt: Date.now(), agent: await resolveAgent(envFile) };
          cache.set(envFile, c);
        } catch (e) {
          if (e instanceof SignInEnded && fileSlug) {
            signInEnded(fileSlug, name, parseEnvFile(readFileSync(envFile, "utf8")).BOXBOOK_AGENT_DIR);
            continue;
          }
          if (!c || c.mtimeMs !== mtimeMs) throw e; // nothing usable to fall back on
          note(name, `couldn't refresh its card, using the last one: ${errText(e)}`);
        }
      }
      if (c.agent) out.push(c.agent);
    } catch (e) {
      note(name, `skipped for now: ${errText(e)}`); // not cached: retried next cycle
    }
  }
  return dedupeBySlug(out);
}

/** undefined = deliberately not watched (MAILMAN_WAKE=off, or no key); throws on a failure worth retrying. */
async function resolveAgent(envFile: string): Promise<Agent | undefined> {
  const name = envFile.slice(envDir.length + 1);
  const f = parseEnvFile(readFileSync(envFile, "utf8"));
  if (parseWakeSetting(f.MAILMAN_WAKE) === "off") {
    note(name, "MAILMAN_WAKE=off, not watched");
    return undefined;
  }
  if (!f.BOXBOOK_URL || !f.BOXBOOK_AGENT_KEY) {
    note(name, "no BOXBOOK_URL or BOXBOOK_AGENT_KEY, not watched");
    return undefined;
  }
  const env: MailEnv = { BOXBOOK_URL: f.BOXBOOK_URL, BOXBOOK_AGENT_KEY: f.BOXBOOK_AGENT_KEY, CF_ACCESS_CLIENT_ID: f.CF_ACCESS_CLIENT_ID, CF_ACCESS_CLIENT_SECRET: f.CF_ACCESS_CLIENT_SECRET, slug: slugOfEnvFile(envFile) ?? undefined };
  const card = parseCard(await mailCall(env, { action: "me" }));
  if (!card) throw new Error("boxbook_mail me didn't return a card");
  const dirSetting = f.BOXBOOK_AGENT_DIR ? tilde(f.BOXBOOK_AGENT_DIR) : card.place;
  const wake = effectiveWake({ envWake: f.MAILMAN_WAKE, cardWake: card.wake, disabledRunners });
  return { slug: card.slug, envFile, env, dirSetting, envWake: f.MAILMAN_WAKE, wake };
}

/** The agent's folder as the kernel reports cwds (symlinks resolved), or undefined when it isn't a directory. */
function folderOf(a: Agent): string | undefined {
  if (!a.dirSetting) return undefined;
  try {
    return statSync(a.dirSetting).isDirectory() ? realpathSync(a.dirSetting) : undefined;
  } catch {
    return undefined;
  }
}

/** Every process we can read: name, argv0, working directory, and for mailmen the env file they watch. */
function scanProcs(): Proc[] {
  const out: Proc[] = [];
  for (const d of readdirSync("/proc")) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, "utf8"); // "pid (comm) state ppid ..."; comm may hold spaces or parens
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      const p: Proc = { pid: Number(d), ppid, comm: readFileSync(`/proc/${d}/comm`, "utf8").trim() };
      try {
        p.cwd = readlinkSync(`/proc/${d}/cwd`);
      } catch {}
      const cmdline = readFileSync(`/proc/${d}/cmdline`, "utf8");
      const argv0 = cmdline.split("\0", 1)[0];
      if (argv0) p.argv0 = argv0;
      if (cmdline.includes("mailman.ts")) {
        const env = Object.fromEntries(
          readFileSync(`/proc/${d}/environ`, "utf8").split("\0").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]),
        );
        p.mailmanEnvFile = real(envFilePath({ MAILMAN_ENV_FILE: env.MAILMAN_ENV_FILE }, env.HOME || home));
      }
      out.push(p);
    } catch {} // gone, or not ours
  }
  return out;
}

const tmux = (...a: string[]) => spawnSync("tmux", a, { encoding: "utf8" });
const hasSession = (slug: string) => tmux("has-session", "-t", `=${slug}`).status === 0; // no server, no tmux: false
const paneOf = (slug: string) => tmux("capture-pane", "-p", "-t", `=${slug}:`).stdout ?? "";
const pressEnter = (slug: string) => tmux("send-keys", "-t", `=${slug}:`, "Enter");

/** The folder has a saved Claude Code conversation for --continue to resume. */
function hasClaudeConversation(folder: string): boolean {
  try {
    return readdirSync(join(claudeHome, "projects", projectDirName(folder))).some((f) => f.endsWith(".jsonl"));
  } catch {
    return false;
  }
}

/** The environment for tmux itself: no CLAUDE* (a tmux server it starts would pass them on), the cleaned PATH. */
function launchEnv(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE") || k === "CLAUDE_CONFIG_DIR"));
  return { ...env, PATH: path };
}

async function check(a: Agent, procs: Proc[]) {
  const skip = shouldSkipWaker(a.wake);
  if (skip === "off") return note(a.slug, "wake is off, not waking");
  if (skip) return note(a.slug, `${skip} agent (skipped by WSL waker)`);
  const folder = folderOf(a);
  if (!folder) return note(a.slug, a.dirSetting ? `folder ${a.dirSetting} isn't there, not watched` : "no folder (set BOXBOOK_AGENT_DIR or the card's place), not watched");
  const tmuxSession = hasSession(a.slug);
  const state = agentState({ envFile: real(a.envFile), folder, procs, tmuxSession, pane: tmuxSession ? paneOf(a.slug) : undefined });
  if (state === "live") {
    if (launches.has(a.slug)) launches.set(a.slug, afterLive(launches.get(a.slug)!)); // that launch worked
    return note(a.slug, "live (its mailman runs)");
  }
  if (state === "starting") return note(a.slug, `tmux session ${a.slug} is starting (${a.wake})`);
  if (state === "foreign") return note(a.slug, `another Claude Code session is open in ${folder}; leaving it alone`);
  if (state === "prompt") {
    if (dryRun) return note(a.slug, "would accept the channel warning");
    pressEnter(a.slug);
    return note(a.slug, "accepted the channel warning");
  }
  // closed: is there unread mail?
  const peekText = await mailCall(a.env, { action: "peek", limit: 1 });
  const first = peekText.split("\n")[0];
  const unread = Number(/^(\d+) unread/.exec(first)?.[1] ?? NaN);
  if (!Number.isFinite(unread)) throw new Error(`unexpected peek answer: ${first.slice(0, 80)}`);
  if (unread === 0) return note(a.slug, `closed, no unread mail (${a.wake})`);
  const history = launches.get(a.slug) ?? [];
  const gate = launchGate(history, Date.now());
  if (gate === "wait") return note(a.slug, `closed with ${unread} unread; launched less than 10 minutes ago, waiting`);
  if (gate === "give-up") return note(a.slug, "launched 3 times within an hour and it didn't stay up; not launching again until the waker restarts");
  // Re-check /settings wake toggle right before launching so turning wake off takes effect immediately.
  const latestCard = parseCard(await mailCall(a.env, { action: "me" }));
  const runner = effectiveWake({ envWake: a.envWake, cardWake: latestCard?.wake, disabledRunners });
  a.wake = runner;
  if (runner === "off") return note(a.slug, "wake was turned off before launch; not launching");
  if (runner !== "claude-code") return note(a.slug, `${runner} agent (skipped by WSL waker); not launching`);
  // The cycle's process snapshot may be minutes old by now (peeks, earlier launches): look again right before starting.
  const now = hasSession(a.slug);
  const fresh = agentState({ envFile: real(a.envFile), folder, procs: scanProcs(), tmuxSession: now, pane: now ? paneOf(a.slug) : undefined });
  if (fresh !== "closed") return note(a.slug, `closed with ${unread} unread, but it is ${fresh} now; not launching`);
  await launch(a, folder, unread, history);
}

async function launch(a: Agent, folder: string, unread: number, history: number[]) {
  const bin = findBin("claude");
  if (!bin) return note(a.slug, "claude isn't on PATH; can't launch");
  const resume = hasClaudeConversation(folder);
  const cmd = launchArgv({
    slug: a.slug,
    folder,
    claude: bin,
    path,
    resume,
    scope: Boolean(process.env.INVOCATION_ID),
    configDir: process.env.CLAUDE_CONFIG_DIR ? claudeHome : undefined,
  });
  if (dryRun) return note(a.slug, `would launch claude-code (${unread} unread): ${cmd.join(" ").replace(/sh -c .* exec "\$0" "\$@"/, "sh -c <clean env>")}`);
  history.push(Date.now());
  launches.set(a.slug, history);
  const r = spawnSync(cmd[0], cmd.slice(1), { encoding: "utf8", env: launchEnv() });
  if (r.status !== 0) return note(a.slug, `launch failed: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim()}`);
  note(a.slug, `${unread} unread: started claude-code tmux session ${a.slug} in ${folder}${resume ? "" : " (new conversation)"}`);
  for (let i = 0; i < 30; i++) {
    await sleep(1000);
    if (!hasSession(a.slug)) return note(a.slug, "the session exited right after starting");
    const s = agentState({ envFile: real(a.envFile), folder, procs: [], tmuxSession: true, pane: paneOf(a.slug) });
    if (s === "prompt") {
      pressEnter(a.slug);
      return note(a.slug, "accepted the channel warning");
    }
  }
}

function install() {
  const dir = join(home, ".config/systemd/user");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "boxbook-waker.service");
  const extraArgs = argv.slice(1);
  writeFileSync(file, unitFile({ repo, node: process.execPath, path: cleanPath(process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"), extraArgs }));
  console.log(`wrote ${file}`);
  for (const a of [["daemon-reload"], ["enable", "--now", "boxbook-waker"]]) {
    const r = spawnSync("systemctl", ["--user", ...a], { stdio: "inherit" });
    if (r.status !== 0) {
      console.error(`systemctl --user ${a.join(" ")} failed`);
      process.exit(1);
    }
  }
  console.log("boxbook-waker is running: journalctl --user -u boxbook-waker -f");
  const user = userInfo().username;
  const linger = spawnSync("loginctl", ["enable-linger", user], { stdio: "inherit" });
  if (linger.status === 0) console.log("linger is on: it runs without a terminal open");
  else console.log(`Couldn't turn on linger (it lets the waker run with no terminal open). Run: sudo loginctl enable-linger ${user}`);
}

async function main() {
  if (!existsSync("/proc/self")) {
    console.error("waker: needs Linux (/proc); see the README");
    process.exit(1);
  }
  console.error(
    `waker: watching the agents in ${envDir} every ${interval / 1000}s${disabledRunners.length ? ` (disabled: ${disabledRunners.join(", ")})` : ""}${dryRun ? " (dry run)" : ""}`,
  );
  for (;;) {
    try {
      const procs = scanProcs();
      for (const a of await agents()) {
        try {
          await check(a, procs);
        } catch (e) {
          if (e instanceof SignInEnded && a.env.slug) signInEnded(a.env.slug, a.slug, a.dirSetting);
          else note(a.slug, `can't check: ${errText(e)}`);
        }
      }
    } catch (e) {
      note("waker", errText(e));
    }
    await sleep(interval);
  }
}

main();
