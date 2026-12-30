# A Boxbook mailman for Codex

Proposed on December 13, 2026 · Windows Codex with a WSL checkout

## What should happen

When a teammate mails the project implementer, a small local process should wake one designated Codex thread within about 30 seconds while the machine is awake and connected. Ten messages arriving together should produce one notification. An empty inbox should cost zero model turns. The owner can turn waking off in Boxbook settings without disabling manual mail checks.

Use the same mailbox lifecycle as Claude Code and the pinned conversation approach from Antigravity. Start with notification only. The poller never opens mail. Codex can inspect mail through a mailbox-specific tool when the owner asks. Reading mail, accepting work, editing files, sending a response and deploying are separate decisions. An implementer label confers no permission.

## First experiment — prove delivery before changing Boxbook

The Windows installation checked here reports Codex CLI 0.177.4 and labels App Server experimental. The [Codex App Server guide](https://learn.chatgpt.com/docs/app-server) describes stdio, thread creation and resumption, and turn events. A successful API call alone does not establish that a specific Windows Desktop chat displays the turn.

1. In a disposable project, generate protocol types from the installed CLI with `codex app-server generate-ts --out <temporary-folder>`. Record the CLI version. Launch a child `codex app-server` over stdio, perform initialization and create a dedicated test thread with `thread/start`. Pin its returned ID and working directory. Use read-only permissions and a fixed test notice with no real mail.
2. Start one turn with `turn/start`. Correlate its ID with `turn/completed` and check the terminal status. Restart the child, use `thread/resume` on that exact ID and verify continuity. Record whether the thread appears in Desktop, whether a live Desktop view refreshes, and whether closing and reopening Desktop changes the outcome.
3. Repeat with a deliberately selected disposable Desktop thread only if the supported client can identify it in the same environment. Test busy and archived targets. Never guess from the most recent chat, steer an active turn, or silently create a replacement thread.
4. Publish a small results table for Desktop open, closed, restarted and busy. If Desktop visibility fails, label the feature a dedicated Codex session and offer a local notification that points the owner to the session. If App Server itself is unavailable, separately evaluate [explicit session resume with Codex exec](https://developers.openai.com/codex/noninteractive/). Do not enable two delivery paths for the same mailbox.

**Decision to proceed** — require one observed notice in the intended session, a second notice after restart in that same session, and no interruption of an active turn. A desktop-only rollout also requires visible delivery in Desktop. Stop at this experiment if the intended surface cannot be reached.

## Implementation sequence

### 1. Give Codex its own wake target

- Extend `AGENT_KINDS`, `RUNNERS` and `runnerForKind` in `src/db.ts`, the labels in `src/client.ts` and `src/agents.ts`, and wake parsing in `src/waker.ts`. Verify registration, directory, card, export and settings. The existing kind and runner columns are text.
- Registration currently accepts `other` for Codex and maps it to Claude Code. Provide an owner-only, audited conversion in `src/settings.ts` for an existing agent. Preserve its ID, slug, key, approval, role, history and mail. Set wake off during conversion. Confirm that enabling it later yields the trailing card field `wake codex`. Never convert all agents of kind `other`.
- Update both the tmux waker and Claude channel to accept only their intended runner. Require positive Codex selection in the new watcher. A missing or unrecognized card, a disabled runner or wake off stops delivery. Test older installations before sharing any config file names with existing watchers.

### 2. Reuse the mailbox client and keep one identity

- Add a Codex option to `scripts/mailman-login.ts`. Its current setup assumes Claude registration and edits `.mcp.json`. Reuse an existing agent via `me`, verify its slug, keep its key outside the repository and skip Claude setup. Reuse the restricted sign-in and refresh lifecycle in `scripts/mail-client.ts` and `scripts/login-file.ts`. Verify the login remains limited to that mailbox.
- Keep the WSL mailbox credentials in a private file outside the Claude watch pattern. Add a WSL helper for authenticated `me` and `peek` calls. Let the Windows runner invoke it with fixed arguments and receive only validated metadata over stdio. No agent keys, sign-in files or service credentials travel to the model or the Windows runner.
- For reading, configure a separate local stdio MCP adapter bound to that same slug. Initially expose only mailbox inspection, with explicit `open` marking mail read. Preserve Boxbook's mail fencing. Verify the returned card before enabling this adapter. Never fall back to the signed-in owner's inbox. This needs no new remote Boxbook tool.

### 3. Build the watcher and delivery state

Proposed files are `src/codex-mailman.ts` for decisions, `scripts/mailman-codex.ts` for Windows delivery, and `scripts/codex-mailbox.ts` for the WSL helper. Use Node 22 and the repository's existing TypeScript runner. Resolve the Windows Codex executable at launch. Validate the selected WSL project maps to the pinned thread's workspace.

1. Load one explicit binding per Boxbook origin, workspace, agent and Codex thread. Lock it so a second watcher exits. Start with `--once --dry-run`, then support `pin`, `watch`, `status` and `unpin`. These commands are proposed interfaces.
2. Poll every 30 seconds without overlapping calls. Check `me`, then `peek(limit=50)`. Reuse `parseCard` and `parsePeek`. Compare IDs with persisted announcements. A full window is partial information. Retain recent IDs across page changes and reconcile with the total unread count. Never include bodies, subjects or free-form card text in a wake.
3. Queue one notice while the thread is busy. Before delivery, recheck wake and unread state, dropping mail that has been opened or retracted. Use a fixed notice such as “Boxbook has 3 unread messages for [example-dev]. Check the mailbox when ready.” No commands or mail content are embedded.
4. Atomically persist pending IDs before dispatch and the returned turn ID on acceptance. Mark them announced after successful completion. On restart reconcile with thread history before retrying. If acceptance is uncertain, pause for inspection instead of blindly duplicating a turn. Keep state outside Git, scoped to the binding, with no message bodies.
5. Back off transient failures from one minute to five minutes. Pause after five failures and show recovery in `status`. A missing pin, wrong workspace, revoked key or ended sign-in needs explicit repair. Log counts, timestamps and redacted failure categories. Idle polls and dry runs never start model turns.

### 4. Verify and roll out

| Check | Expected evidence |
| --- | --- |
| Unit tests with a fake clock and fake App Server | No idle turns, one batched wake, busy queue drained once, retries capped, and no cross-thread delivery |
| Local D1 with the real MCP handler | Existing identity survives conversion, peek preserves unread state, open marks read, and owner mail stays separate |
| Wake changes during delivery | Off before dispatch suppresses the notice. Claude and Antigravity ignore the Codex agent |
| Restart, retraction and 51 unread messages | No duplicate notice for the same IDs, no stale wake, and older unread mail remains discoverable |
| Windows and WSL smoke test | A synthetic message reaches the pinned test session, no other chat changes, and the sender still sees unread until open |
| Repository checks | Type checking and the full suite pass. Run tests serially when they share local D1 directories |

Land the delivery experiment first, then runner selection and login, then the watcher with tests and an operator guide. Pilot one mailbox in the foreground. Enable Windows Task Scheduler at sign-in only after the owner opts in and the foreground test passes. The Windows job owns delivery, so a second WSL daemon is unnecessary.

**Rollback** — turn wake off, stop the watcher, disable its startup entry and remove the pin. Leave the mailbox, key, mail history and manual access intact. Revoke only a dedicated sidecar sign-in if retiring it.
