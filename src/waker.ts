/**
 * The waker's pure decisions (no I/O): which env files are agents, what state an agent's session is in,
 * whether to launch it again, the tmux command that starts it, and the systemd unit that runs the waker.
 * scripts/waker.ts gathers the facts and acts on these answers.
 */
import { RUNNERS, WAKE_RUNNERS, type Runner, type WakeRunner } from "./db";

/** `mailman.env` or `mailman-<slug>.env`: the env files the mailman reads, one per agent. */
export function isAgentEnvFile(name: string): boolean {
  return /^mailman(-[a-z0-9][a-z0-9-]*)?\.env$/.test(name);
}

/**
 * An agent whose sign-in ended is left alone until its sign-in file changes (the owner signed in again).
 * `endedMtimeMs` is the file's mtime when the end was seen (0 when there was no file), undefined when it never ended.
 */
export function skipEndedSignIn(endedMtimeMs: number | undefined, loginMtimeMs: number | undefined): boolean {
  return endedMtimeMs !== undefined && endedMtimeMs === (loginMtimeMs ?? 0);
}

/** Map user-friendly aliases (claude, agy, gemini, google) to a canonical runner name. */
export function normalizeRunner(raw: string): Runner | null {
  const v = raw.trim().toLowerCase();
  if (v === "codex") return "codex";
  if (v === "claude" || v === "claude-code" || v === "claude_code") return "claude-code";
  if (v === "antigravity" || v === "agy" || v === "gemini" || v === "google") return "antigravity";
  return null;
}

/** Local MAILMAN_WAKE setting: `off`, an explicit runner override, or `auto` (follow /settings). */
export function parseWakeSetting(raw?: string): WakeRunner | "auto" {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v || v === "auto" || v === "on" || v === "settings") return "auto";
  if (v === "off" || v === "false" || v === "0" || v === "none" || v === "disabled") return "off";
  return normalizeRunner(v) ?? "auto";
}

/** Runners disabled globally via CLI flags (`--disable`, `--only`) or env (`WAKER_DISABLE`, `WAKER_ONLY`). */
export function parseDisabledRunners(o: { argv?: string[]; envDisable?: string; envOnly?: string }): Runner[] {
  const argv = o.argv ?? [];
  const collect = (flag: string): string[] => {
    const out: string[] = [];
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === flag && argv[i + 1]) out.push(...argv[++i].split(","));
      else if (argv[i].startsWith(`${flag}=`)) out.push(...argv[i].slice(flag.length + 1).split(","));
    }
    return out;
  };
  const onlyRaw = [...(o.envOnly ? o.envOnly.split(",") : []), ...collect("--only")].map(normalizeRunner).filter((r): r is Runner => r !== null);
  const disableRaw = [...(o.envDisable ? o.envDisable.split(",") : []), ...collect("--disable")].map(normalizeRunner).filter((r): r is Runner => r !== null);
  const disabled = new Set<Runner>(disableRaw);
  if (onlyRaw.length) {
    const keep = new Set<Runner>(onlyRaw);
    for (const r of RUNNERS) if (!keep.has(r)) disabled.add(r);
  }
  return RUNNERS.filter((r) => disabled.has(r));
}

/** Owner wake off always wins. Otherwise use the local override or card, filtered by global disables. */
export function effectiveWake(o: { envWake?: string; cardWake?: WakeRunner; disabledRunners?: readonly Runner[] }): WakeRunner {
  const local = parseWakeSetting(o.envWake);
  if (o.cardWake === "off") return "off"; // owner opt-out overrides local settings
  // A stale local override must never start a Claude session on a Codex mailbox.
  if (o.cardWake === "codex" && local !== "auto" && local !== "codex") return "off";
  const chosen: WakeRunner = local === "auto" ? (o.cardWake ?? "claude-code") : local;
  if (chosen !== "off" && o.disabledRunners?.includes(chosen)) return "off";
  return chosen;
}

/**
 * Whether the tmux doorbell may type into a pane. Stricter than effectiveWake: the card itself must say
 * claude-code, so a local MAILMAN_WAKE override can turn the doorbell off but can't turn it on against the
 * owner's /settings choice, another runner, or a card that couldn't be read.
 */
export function tmuxDoorbellAllowed(o: { envWake?: string; cardWake?: WakeRunner; disabledRunners?: readonly Runner[] }): boolean {
  return o.cardWake === "claude-code" && effectiveWake(o) === "claude-code";
}

/** The slug, place and wake runner from a `boxbook_mail me` card: `[slug] name · kind · … · /a/path · … · wake <runner>`. */
export function parseCard(text: string): { slug: string; place?: string; wake?: WakeRunner } | null {
  const m = /^\[([a-z0-9][a-z0-9-]*)\] (.*)$/.exec(text.split("\n")[0].trim());
  if (!m) return null;
  const fields = m[2].split(" · ").map((f) => f.trim());
  const place = fields.find((f) => f.startsWith("/"));
  // Only the trailing field counts as Boxbook's wake setting, so agent-editable fields (purpose, status) can't spoof it.
  const last = fields.at(-1) ?? "";
  const wakeField = last.startsWith("wake ") ? last.slice(5).trim() : undefined;
  const wake = wakeField && (WAKE_RUNNERS as readonly string[]).includes(wakeField) ? (wakeField as WakeRunner) : undefined;
  return { slug: m[1], place, ...(wake ? { wake } : {}) };
}

/** Claude Code keeps a folder's conversations in ~/.claude/projects/<this name>. */
export const projectDirName = (folder: string) => folder.replace(/[^a-zA-Z0-9]/g, "-");

/** What the waker knows about one process (from /proc). `argv0` is the first NUL-delimited cmdline token; `mailmanEnvFile` is set on mailman processes only. */
export type Proc = { pid: number; ppid?: number; comm: string; argv0?: string; cwd?: string; mailmanEnvFile?: string };

const matchesBin = (p: Proc, name: string) => p.comm === name || p.argv0 === name || (p.argv0?.endsWith(`/${name}`) ?? false);
const isClaude = (p: Proc) => matchesBin(p, "claude");

/** A claude process somewhere above `p`: a mailman whose session died (reparented to init) doesn't count. */
function underClaude(p: Proc, procs: Proc[]): boolean {
  const byPid = new Map(procs.map((q) => [q.pid, q]));
  for (let q = byPid.get(p.ppid ?? 0), hops = 0; q && hops < 32; q = byPid.get(q.ppid ?? 0), hops++) if (isClaude(q)) return true;
  return false;
}

/** Decide whether the WSL Claude Code waker should skip an agent based on its resolved wake target. */
export function shouldSkipWaker(wake: WakeRunner): Exclude<WakeRunner, "claude-code"> | null {
  return wake === "claude-code" ? null : wake;
}

/**
 * live: the target agent runs in its managed session (claude+mailman).
 * prompt: our tmux session waits on Claude Code's channel warning.
 * starting: our tmux session exists and is still coming up.
 * foreign: another Claude Code session sits in its folder; leave it alone so two agents don't collide.
 * closed: none of these, so mail would go unnoticed.
 */
export type AgentState = "live" | "starting" | "prompt" | "foreign" | "closed";

export function agentState(f: { envFile: string; folder: string; procs: Proc[]; tmuxSession: boolean; pane?: string }): AgentState {
  if (f.procs.some((p) => p.mailmanEnvFile === f.envFile && underClaude(p, f.procs))) return "live";
  if (f.tmuxSession) return showsChannelPrompt(f.pane) ? "prompt" : "starting";
  if (f.procs.some((p) => isClaude(p) && p.cwd === f.folder)) return "foreign";
  return "closed";
}

/** Claude Code's warning for --dangerously-load-development-channels, waiting for Enter. */
export function showsChannelPrompt(pane = ""): boolean {
  return pane.includes("Loading development channels") && pane.includes("I am using this for local development");
}

const MINUTE = 60_000;

/**
 * At most one launch per 10 minutes. 3 launches within an hour that never went live (see afterLive) mean it keeps
 * dying, so stop for good: the answer sticks until the agent is seen live or the waker restarts.
 */
export function launchGate(history: number[], now: number): "ok" | "wait" | "give-up" {
  const h = [...history].sort((a, b) => a - b);
  for (let i = 2; i < h.length; i++) if (h[i] - h[i - 2] < 60 * MINUTE) return "give-up";
  if (history.some((t) => now - t < 10 * MINUTE)) return "wait";
  return "ok";
}

/** The launch history once the agent is seen live: its launch worked, so only the last one stays (for the 10-minute spacing). */
export const afterLive = (history: number[]): number[] => history.slice(-1);

/** Removes every CLAUDE* variable (a leftover child-session marker turns transcript saving off) except CLAUDE_CONFIG_DIR, then runs the command. */
const CLEAN_ENV = `for v in $(env | sed -n 's/^\\(CLAUDE[A-Za-z0-9_]*\\)=.*/\\1/p'); do [ "$v" = CLAUDE_CONFIG_DIR ] || unset "$v"; done; exec "$0" "$@"`;

/**
 * The argv that starts an agent's session: a detached tmux session named after the slug, in its folder, running
 * claude with the doorbell channel. `scope` puts tmux in its own systemd scope, so stopping the waker never kills it.
 */
export function launchArgv(o: { slug: string; folder: string; claude: string; path: string; resume: boolean; scope: boolean; configDir?: string }): string[] {
  const claude = [o.claude, "--remote-control", ...(o.resume ? ["--continue"] : []), "--dangerously-skip-permissions", "--dangerously-load-development-channels", "server:boxbook-mail"];
  const dir = o.configDir ? ["-e", `CLAUDE_CONFIG_DIR=${o.configDir}`] : [];
  const tmux = ["tmux", "new-session", "-d", "-s", o.slug, "-c", o.folder, "-e", `PATH=${o.path}`, ...dir, "sh", "-c", CLEAN_ENV, ...claude];
  return o.scope ? ["systemd-run", "--user", "--scope", "--quiet", "--collect", ...tmux] : tmux;
}

/** An env file is resolved (its card fetched) when new or changed, and again every `maxAgeMs` (default 10 minutes), so a new place or /settings wake toggle is picked up. */
export function needsResolve(c: { mtimeMs: number; resolvedAt: number } | undefined, mtimeMs: number, now: number, maxAgeMs = 10 * MINUTE): boolean {
  return !c || c.mtimeMs !== mtimeMs || now - c.resolvedAt >= maxAgeMs;
}

/** systemd quoting: a double-quoted word with \ and " escaped and % (specifiers) doubled; `dollar` also doubles $ (ExecStart expands $VAR). */
export function sdQuote(s: string, dollar: boolean): string {
  const q = s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%");
  return `"${dollar ? q.replace(/\$/g, "$$$$") : q}"`;
}

/** The systemd user unit that keeps the waker running from this checkout. Paths may contain spaces (WSL's PATH does). */
export function unitFile(o: { repo: string; node: string; path: string; extraArgs?: string[] }): string {
  const exec = [o.node, `${o.repo}/node_modules/tsx/dist/cli.mjs`, `${o.repo}/scripts/waker.ts`, ...(o.extraArgs ?? [])].map((a) => sdQuote(a, true)).join(" ");
  return [
    "[Unit]",
    "Description=Boxbook waker: starts a closed agent's session when it has mail",
    "After=network-online.target",
    "",
    "[Service]",
    `WorkingDirectory=${o.repo.replace(/%/g, "%%")}`,
    `ExecStart=${exec}`,
    `Environment=${sdQuote(`PATH=${o.path}`, false)}`,
    "Restart=always",
    "RestartSec=10",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

/** PATH without what `npm run` prepends (node_modules/.bin, node-gyp-bin) and without repeats, for the unit and woken sessions. */
export function cleanPath(path: string): string {
  const keep = path.split(":").filter((p) => p && !p.includes("/node_modules/.bin") && !p.endsWith("/node-gyp-bin"));
  return [...new Set(keep)].join(":");
}

/** One agent per slug: two env files with the same key must not launch it twice. */
export function dedupeBySlug<T extends { slug: string }>(agents: T[]): T[] {
  const seen = new Set<string>();
  return agents.filter((a) => !seen.has(a.slug) && (seen.add(a.slug), true));
}
