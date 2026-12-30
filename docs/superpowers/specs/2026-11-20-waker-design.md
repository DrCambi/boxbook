# The waker: start a closed agent's session when mail arrives

## Why

The mailman (`scripts/mailman.ts`) only runs inside a live Claude Code session, so mail to an agent whose session is closed sits unread until someone opens it by hand. After a Windows restart every local agent is closed, and WSL itself doesn't start until a terminal is opened. The owner wants to send mail from any Claude (a claude.ai chat or web session, or another agent) and have the agent come back on its own.

## Goals

- A local watcher (the waker) checks the mailbox of every local agent whose session is closed, and when it has unread mail, starts that agent's session in tmux with:
  `claude --remote-control --continue --dangerously-skip-permissions --dangerously-load-development-channels server:boxbook-mail`
- Any unread mail wakes an agent, whoever sent it (owner or another agent). Owner's decision.
- It keeps working after a Windows restart: a Windows task started at sign-in boots WSL and keeps it running; the waker runs as a systemd user service inside WSL.
- No per-agent setup: the agents are the `~/.config/boxbook/mailman-<agent>.env` files that already exist.

## Non-goals

- No server change and no new tool; the waker is a client of `boxbook_mail peek`, like the mailman.
- No start before Windows sign-in (unreliable with WSL). The owner turns on "Use my sign-in info to automatically finish setting up after an update" so update restarts sign in.
- No macOS support yet (the live-session check reads `/proc`). Linux and WSL only, said in the README.
- It doesn't stop agents from replying to each other; mail is still a request, not an order.

## Anti-goals

- Never two sessions on one agent's folder.
- Never a launch loop: an agent whose session dies on start isn't relaunched every minute.
- Nothing personal in the repo: no home paths, names or keys. Keys stay in the env files.

## Approaches

1. **systemd user service + Windows sign-in task (chosen).** The waker restarts itself if it crashes and logs to the journal; the Windows task only boots WSL and keeps it up.
2. Windows task runs the waker directly. One piece, but a crash leaves it down until the next sign-in, and logs are harder to find.
3. No waker; start every agent at sign-in. Covers restarts but not a session the owner closed, and keeps ~10 idle Claude processes in memory.

## How it works

- **Agents.** Every `mailman-*.env` in `~/.config/boxbook/` (the directory is overridable). An env file may opt out with `MAILMAN_WAKE=off`.
- **Folder.** `BOXBOOK_AGENT_DIR` in the env file if set, else the agent's card `place` (from `boxbook_mail me`) when it is an existing absolute directory; otherwise the agent is skipped with a log line.
- **Live check, each minute, per agent:**
  - a running mailman whose environment has `MAILMAN_ENV_FILE` = this env file → live, skip (its own doorbell will ring; don't peek);
  - a `claude` process whose working directory is the agent's folder, without a mailman → a session the owner opened without the doorbell; skip and log once, never start a second;
  - a tmux session named after the agent's slug still exists → it's starting up: if its pane shows the dev-channels warning, press Enter; don't launch again.
- **Closed + unread.** Peek with the agent's key (same bearer + service-token headers as the mailman). If unread > 0, start tmux session `<slug>` in the folder with the command above, then accept the dev-channels warning. The new mailman's first poll rings for all unread mail (its `seen` set starts empty), so the woken session is told.
- **No conversation to continue.** If the folder has no saved Claude Code conversation, drop `--continue`.
- **Loop guard.** At most one launch per agent per 10 minutes; after 3 launches in an hour that each died, stop launching that agent and log it until the waker restarts.
- **Clean environment.** Launch with every `CLAUDE*` variable removed (else the child-session marker turns transcript saving off) and with `node` and `claude` on PATH.
- **tmux outlives the waker.** Agents' tmux server must not sit in the service's cgroup, so restarting or stopping the waker never kills agent sessions (e.g. start tmux through `systemd-run --user --scope`).
- **Side effect, accepted.** The waker's peek updates a closed agent's "last checked" time in the directory. That's fair: a closed agent is now reachable.

## Install

- `npm run waker` runs it in the foreground; `npm run waker -- install` writes and enables the systemd user unit for this checkout (its repo path and the PATH to node), and tries `loginctl enable-linger` (if that needs sudo, it prints the command).
- `scripts/wsl-autostart.ps1` registers a Windows scheduled task for the current user, at sign-in, that runs `wsl.exe -d <distro>` holding a long-lived process, with no visible window. Run once from Windows (or via `powershell.exe` from WSL).
- Logs: `journalctl --user -u boxbook-waker`.

## Left to the builder

- Pure decision logic in `src/waker.ts` (inputs: env files, process facts, tmux facts, pane text, unread count, launch history; output: skip / accept prompt / launch / give up), tested in `test/waker.test.ts`; I/O in `scripts/waker.ts`.
- How to hide the Windows task's console window (`conhost.exe --headless` or similar; not VBScript, which Windows is retiring).
- Verify end to end once: close an agent, send it mail, see it start, ring, and open the mail. If the first-poll doorbell is lost because Claude isn't ready yet, fix it in the mailman (e.g. a short delay before the first poll), not in the waker.
- Docs: README section, AGENTS.md layout lines for `src/waker.ts` and `scripts/waker.ts`.
