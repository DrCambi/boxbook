#!/usr/bin/env node
/**
 * The tmux guard. Every agent session on a machine lives on one shared tmux server (the waker starts them
 * there), so one `tmux kill-server` closes them all. This refuses the shell commands that can do that:
 *   - `tmux kill-server` without a private socket (-S <path> or -L <name>; `-L default` is the shared one)
 *   - `tmux kill-session` without a private socket, unless it has an exact target (-t =<name>) and no -a
 *   - killing tmux by process name (pkill, killall, kill with pgrep/pidof)
 * TMUX_TMPDIR is not a private socket: inside a tmux session, $TMUX still names the shared server.
 *
 * As a Claude Code PreToolUse hook (see .claude/settings.json) it reads the tool call on stdin and exits 2
 * to block it. As a command, `node scripts/tmux-guard.mjs '<shell command>'` exits 2 when it would refuse.
 * It reads the command's text only: it can't see inside a script the command runs, or through a variable.
 * Zero dependencies, so the hook starts fast and works before `npm install`.
 */
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Commands that run the command named later on their line. Their own options differ too much to parse, so every later word is tried as the command.
const WRAPPERS = new Set(["sudo", "doas", "env", "exec", "command", "nohup", "time", "xargs", "builtin", "setsid", "timeout", "nice", "ionice", "stdbuf", "flock", "watch", "parallel"]);
const KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const EVALS = new Set(["eval", "watch"]);
const TMUX_VALUE_FLAGS = "SLfcT";
const SUB = "$()"; // what a command substitution leaves behind in the word that held it
const base = (word) => word.slice(word.lastIndexOf("/") + 1);

/** The index just past the `)` that closes a `$(` whose body starts at `from`. */
function closeParen(src, from) {
  let depth = 1;
  let quote = "";
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (c === "\\" && quote !== "'") i++;
    else if (quote) quote = c === quote ? "" : quote;
    else if (c === "'" || c === '"') quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i + 1;
  }
  return src.length + 1;
}

/** The index just past the backtick that closes one opened before `from`. */
function closeTick(src, from) {
  for (let i = from; i < src.length; i++) {
    if (src[i] === "\\") i++;
    else if (src[i] === "`") return i + 1;
  }
  return src.length + 1;
}

/**
 * Splits a shell command into simple commands, each a list of words (with `.here`: the heredocs it reads).
 * Quotes group, `\;` stays a word (tmux's own separator), comments and heredoc bodies are text, and a
 * command substitution is parsed as commands of its own wherever it sits, quoted or not.
 */
function parse(src, out = []) {
  let seg = Object.assign([], { here: [] });
  let word = null;
  const waiting = []; // heredocs whose bodies start after the next newline
  let target = false; // the next word is a redirection's file, not an argument
  const endWord = () => {
    if (word !== null && !target) seg.push(word);
    if (word !== null) target = false;
    word = null;
  };
  const endSeg = () => {
    endWord();
    target = false;
    if (seg.length) out.push(seg);
    seg = Object.assign([], { here: [] });
  };
  /** A substitution opening at `i` (`$(` or a backtick): parses its body, returns the index of its last character. */
  const substitution = (i) => {
    const tick = src[i] === "`";
    const from = i + (tick ? 1 : 2);
    const end = tick ? closeTick(src, from) : closeParen(src, from);
    const inner = src.slice(from, end - 1);
    parse(tick ? inner.replace(/\\([`\\$])/g, "$1") : inner, out);
    word = (word ?? "") + SUB;
    return Math.min(end, src.length) - 1;
  };
  let quote = "";
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    const next = src[i + 1];
    if (quote === "'") {
      if (c === "'") quote = "";
      else word += c;
    } else if (c === "\\" && next === "\n") {
      i++; // a line continuation
    } else if (c === "`" || (c === "$" && next === "(")) {
      i = substitution(i);
    } else if (quote === '"') {
      if (c === '"') quote = "";
      else if (c === "\\" && next !== undefined) word += src[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word ??= "";
    } else if (c === "\\" && next !== undefined) {
      word = (word ?? "") + src[++i];
    } else if (c === "#" && word === null) {
      while (i + 1 < src.length && src[i + 1] !== "\n") i++;
    } else if (c === "$" && next === "{") {
      const end = src.indexOf("}", i);
      const stop = end < 0 ? src.length - 1 : end;
      word = (word ?? "") + src.slice(i, stop + 1);
      i = stop;
    } else if (c === "<" && next === "<" && src[i + 2] !== "<") {
      endWord();
      i += 2;
      const strip = src[i] === "-";
      if (strip) i++;
      while (src[i] === " " || src[i] === "\t") i++;
      let j = i;
      while (j < src.length && !/[\s;&|()<>]/.test(src[j])) j++;
      const raw = src.slice(i, j);
      waiting.push({ delim: raw.replace(/['"\\]/g, ""), strip, literal: /['"\\]/.test(raw), seg });
      i = j - 1;
    } else if (c === "<" || c === ">" || (c === "&" && next === ">")) {
      // A redirection: drop it, its fd number and its file, and keep the command whole.
      if (word !== null && /^\d+$/.test(word)) word = null;
      endWord();
      while (/[<>&]/.test(src[i + 1] ?? "")) i++;
      target = src[i] !== "&" || c === "&";
      if (!target) while (/[\d-]/.test(src[i + 1] ?? "")) i++;
    } else if (c === "\n") {
      const owners = waiting.splice(0);
      for (const h of owners) {
        const lines = [];
        for (;;) {
          const eol = src.indexOf("\n", i + 1);
          const line = src.slice(i + 1, eol < 0 ? src.length : eol);
          i = eol < 0 ? src.length : eol;
          if ((h.strip ? line.replace(/^\t+/, "") : line) === h.delim || eol < 0) break;
          lines.push(line);
        }
        const body = lines.join("\n");
        h.seg.here.push(body);
        // An unquoted heredoc still runs its substitutions; read it as one double-quoted word.
        if (!h.literal) for (const s of parse(`"${body.replace(/"/g, '\\"')}"`).slice(0, -1)) out.push(s);
      }
      endSeg();
    } else if (/\s/.test(c)) {
      endWord();
    } else if (";&|()".includes(c)) {
      endSeg();
    } else {
      word = (word ?? "") + c;
    }
  }
  endSeg();
  return out;
}

/** The commands one simple command may run: its own, past `VAR=value` and keywords, and for a wrapper like sudo or xargs every later word. */
function commandsOf(words) {
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || KEYWORDS.has(words[i]))) i++;
  const own = { name: base(words[i] ?? ""), args: words.slice(i + 1), here: words.here ?? [] };
  if (!WRAPPERS.has(own.name)) return [own];
  return [own, ...own.args.map((w, j) => ({ name: base(w), args: own.args.slice(j + 1), here: own.here }))];
}

const HOW = "Tests and experiments use a private socket (tmux -S <path> or -L <name>); the shared tmux server holds every agent's session.";

/** tmux takes any unambiguous start of a command's name; an ambiguous one counts as the worse reading. */
const names = (word, command, least) => word.length >= least && command.startsWith(word);
/** A socket of the caller's own: not the default name, the default path, or whatever $TMUX points at. */
const ownSocket = (flag, value) => !!value && !(flag === "L" ? value === "default" : /tmux-\d+\/default$|\$\{?TMUX\b/.test(value));

function tmuxArgsProblem(args) {
  let i = 0;
  let isPrivate = false;
  for (; i < args.length && args[i].startsWith("-") && args[i] !== "--"; i++) {
    const flags = args[i].slice(1);
    const at = [...flags].findIndex((f) => TMUX_VALUE_FLAGS.includes(f)); // -uf <file>, -Lname: the first value flag takes the rest
    if (at < 0) continue;
    const value = flags.slice(at + 1) || args[++i];
    if ("SL".includes(flags[at]) && ownSocket(flags[at], value)) isPrivate = true;
  }
  if (isPrivate) return null;
  // tmux takes several commands in one call, separated by a `;` word or a word that ends in one.
  const commands = [[]];
  for (const a of args.slice(i)) {
    if (a !== ";") commands.at(-1).push(a.endsWith(";") ? a.slice(0, -1) : a);
    if (a.endsWith(";")) commands.push([]);
  }
  for (const [name = "", ...rest] of commands) {
    if (names(name, "kill-server", 6)) return `tmux kill-server would close every session on the shared tmux server. ${HOW}`;
    if (names(name, "kill-session", 8)) {
      const t = rest.findIndex((a) => a.startsWith("-t"));
      const target = t < 0 ? "" : rest[t].length > 2 ? rest[t].slice(2) : (rest[t + 1] ?? "");
      const all = rest.some((a, j) => j !== t && /^-[A-Za-z]*a/.test(a));
      if (all || !/^=[^=*?[\]\s]+$/.test(target)) {
        return `tmux kill-session on the shared tmux server needs one exact target (-t =<name>) and never -a. ${HOW}`;
      }
    }
  }
  return null;
}

const TMUX_WORD = /(^|[^\w-])tmux(?![\w-])/; // tmux, 'tmux: server', /usr/bin/tmux; not mailman-tmux

/** Why this shell command must not run, or null when it may. */
export function tmuxProblem(command) {
  const cmds = parse(String(command ?? "")).flatMap(commandsOf);
  for (const { name, args, here } of cmds) {
    if (name === "tmux") {
      const problem = tmuxArgsProblem(args);
      if (problem) return problem;
    }
    if ((name === "pkill" || name === "killall") && args.some((a) => TMUX_WORD.test(a))) {
      return `${name} on tmux would close every session on the shared tmux server. ${HOW}`;
    }
    // A shell or eval runs text: its arguments (sh -c '...', bash -lc, eval ...) and a shell's heredoc.
    const scripts = SHELLS.has(name) ? [...args, ...here] : EVALS.has(name) ? [...args, args.join(" ")] : [];
    for (const script of scripts) {
      const inner = script === command ? null : tmuxProblem(script);
      if (inner) return inner;
    }
  }
  const findsTmux = cmds.some(({ name, args }) => (name === "pgrep" || name === "pidof") && args.some((a) => TMUX_WORD.test(a)));
  // A kill of plain process ids is someone else's business; one fed by a variable, a substitution or xargs may be tmux's.
  const blindKill = cmds.some(({ name, args }) => name === "kill" && !args.some((a) => /^%?\d+$/.test(a)));
  if (findsTmux && blindKill) {
    return `Killing tmux by process id would close every session on the shared tmux server. ${HOW}`;
  }
  return null;
}

/* v8 ignore start */
const real = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};
if (process.argv[1] && real(fileURLToPath(import.meta.url)) === real(process.argv[1])) {
  let command = process.argv[2];
  if (command === undefined) {
    try {
      const call = JSON.parse(readFileSync(0, "utf8"));
      command = call?.tool_name === "Bash" ? call?.tool_input?.command : "";
    } catch {
      console.error("scripts/tmux-guard.mjs could not read the tool call; letting it through."); // rather than block everything
      command = "";
    }
  }
  const problem = tmuxProblem(command);
  if (problem) {
    console.error(`Blocked by scripts/tmux-guard.mjs: ${problem}`);
    process.exit(2);
  }
}
