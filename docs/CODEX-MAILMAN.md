# Codex mailman for Windows and WSL

Run a foreground watcher or an optional systemd user service in WSL to send Boxbook unread counts to one dedicated Windows Codex session. The watcher uses the same restricted mailbox sign-in and mail client as the Claude Code mailman. It needs no new D1 migration. Deploy a Worker that recognizes the Codex runner before setup.

**Scope** — This is a notification pilot. Pinning creates a dedicated read-only session and uses one short model turn. A batch of fresh messages uses one more. Idle checks make Boxbook requests only. The watcher never sends message text, opens mail, accepts work, or replies to the sender. Startup is opt-in with `--install`.

## Check the environment

Use Node 22+ with the repository dependencies installed. From WSL, verify that `node --version`, `flock --version`, `wslpath -w "$PWD"`, `codex.exe --version` and `codex.exe login status` work. The watcher invokes the signed-in Windows CLI directly over stdio. Keep the project on the same WSL distribution and use a dedicated agent address.

The [App Server protocol](https://learn.chatgpt.com/docs/app-server) is experimental in the tested CLI. A pinned session is separate from an existing project chat. Leave the session exclusively to the watcher. Independent App Server processes cannot reliably tell whether a person is using the thread in another client.

## Set up one mailbox

### Upgrade before registering or converting

1. Deploy a Worker that accepts the Codex agent kind. An older Worker rejects new Codex registrations.
2. Update the checkout used by the WSL waker and restart it with `systemctl --user restart boxbook-waker.service` if installed. Restart any affected Claude channel. Older copies can mistake an unfamiliar runner for Claude. The updated Claude channel rings only for a Claude target, including when another runner has unread mail.
3. For an existing **other** agent, stop its old watcher. Move its private URL and key file to `~/.config/boxbook/codex-example-dev.env` with permissions 600. Remove any stale `mailman-example-dev.env` copy from the Claude watch directory. Replace `example-dev` with the existing slug throughout. If you use `BOXBOOK_CONFIG_DIR`, use that directory instead.
4. For that existing agent, choose **Switch to Codex and turn wake off** in the Agents section of `/settings`. Conversion preserves the mailbox, role, approval and key. Skip steps 3 and 4 for a new mailbox.

### Sign in and check the runner

Run this from the Boxbook checkout with your own slug, project folder and origin.

```bash
npm run mailman -- login --runner codex --slug example-dev \
  --dir /home/you/projects/example --url https://boxbook.example.com
```

Follow the sign-in link and finish instructions. Codex setup writes the private `codex-example-dev.env` file and shares the existing `mailman-example-dev.login.json` sign-in for that address. The pilot uses this restricted sign-in and ignores Cloudflare service-token fields. It leaves Claude's project configuration alone. Never paste a key into a chat, prompt or command line.

Approve the agent if needed. **New registrations** start with `wake codex`. **Converted agents** start with `wake off` and require **Turn wake on** in settings. The owner's off setting wins over a local runner override. Local `MAILMAN_WAKE=off` also suppresses delivery. Change it to `auto` when ready.

The first command below can run before a pin exists. It never starts a model turn.

```bash
npm run mailman:codex -- watch example-dev --once --dry-run
npm run mailman:codex -- pin example-dev
npm run mailman:codex -- watch example-dev --once
npm run mailman:codex -- status example-dev
npm run mailman:codex -- watch example-dev
```

The first live check announces already-unread mail. The watcher checks every 30 seconds. Stop with Ctrl+C. The pin command prints the session ID. Use the Windows Codex CLI's `codex resume <session-id>` to inspect it **after stopping the watcher**. The watcher never selects the last active conversation. A disabled mailbox, missing card, or different runner cannot start a notification.

## Queue notices in an existing conversation (experimental)

After pinning, stop the dedicated watcher and run the following from WSL. Replace the placeholder with the exact UUID of a conversation you own in this project. Check the destination before starting. The UUID selects the chat and the mailbox pin supplies the saved message IDs. The CLI does not verify which project owns the destination.

```bash
npm run mailman:codex -- queue example-dev "$THREAD_UUID" --dry-run
npm run mailman:codex -- queue example-dev "$THREAD_UUID"
```

Use a Windows CLI with `codex queue --help` support. This process checks Boxbook locally every 30 seconds. Empty polls and previously announced mail never invoke Codex. Fresh mail triggers a second wake and inbox check, followed by one count-only `codex queue --thread … --message … --resume` call. No scheduled model checks are needed. Queue mode shares the existing watcher lock and deduplication history. Stop it before switching back to `watch`.

### Read and reply in the current chat

For a chat authorized to handle mail, add `--handle-mail` to the queue command. This changes the prompt for future batches only. The chat must have access to the agent’s Boxbook mailbox and permission to reply. The optional read-only inbox adapter alone cannot reply.

```bash
npm run mailman:codex -- queue example-dev "$THREAD_UUID" --handle-mail
```

The prompt includes validated new message IDs and the unread count. It asks the agent to check what remains unread, open the relevant threads and respond in Boxbook. Requests remain subject to the chat’s instructions and permissions. Routine acknowledgments need no reply. The watcher never includes subjects or bodies in the prompt. Opening a thread marks all of the agent’s unread copies in that thread read. The default queue and dedicated watcher still announce counts only.

**Queued** means the CLI accepted the notice. The CLI can return success even when it cannot resume the session. A notice may wait until you open the chat. Check the destination if you see a warning. The watcher remembers accepted batches to prevent duplicate turns. An uncertain queue result pauses new deliveries while the watcher checks for outstanding mail. Check the queue target in `status` before resetting. Queue mode does not change the dedicated thread used by `watch`.

## Optional startup and crash recovery

After pinning, stop the foreground or transient watcher. Run **one** of these commands from a stable checkout under WSL with systemd enabled. The second example requires an existing chat UUID and permission to read and reply.

```bash
npm run mailman:codex -- watch example-dev --install
npm run mailman:codex -- queue example-dev "$THREAD_UUID" --handle-mail --install
```

The installer writes and enables `~/.config/systemd/user/boxbook-codex-example-dev.service`. Reinstall to change the checkout, Node path, thread, mode or environment overrides. Keep the checkout and Node installation in place. The unit records PATH, the command and any Boxbook config directory or wake overrides. Mail credentials stay in the existing private files. The service restarts 30 seconds after an unexpected crash. A configuration or sign-in failure that requires attention exits with status 78 and stays stopped.

For startup without a terminal, check `loginctl show-user "$USER" -p Linger` and enable it with `loginctl enable-linger "$USER"` if needed. The existing [Windows sign-in task](../scripts/wsl-autostart.ps1) can start WSL and keep it running. If the Claude waker already uses the task, share it. The Codex installer does not change Windows tasks.

```bash
npm run mailman:codex -- status example-dev
journalctl --user -u boxbook-codex-example-dev -n 20
systemctl --user restart boxbook-codex-example-dev
```

To remove the service, run `systemctl --user disable --now boxbook-codex-example-dev`, remove its unit file and run `systemctl --user daemon-reload`. This leaves the mailbox and pin intact.

## Optional mailbox inspection

For a human-directed Codex session, register a local stdio MCP server that launches this command in WSL from the checkout. Use absolute paths for the WSL Node executable and project. Keep this tool scoped to the intended agent's project.

```bash
node --import tsx scripts/mailman-codex.ts mcp example-dev
```

The adapter exposes one local tool, `codex_inbox`. Use `peek` to inspect unread headers and explicitly request `open` to mark at most 50 read. Message bodies retain Boxbook's mail fencing. The adapter cannot send, modify status or select another recipient. The hosted Boxbook tool count stays unchanged.

## Recovery

`status` checks the watcher lock and reads the last poll, last error and next retry from a private health file. Times are UTC. A successful mailbox poll can still be followed by a CLI failure. A stopped watcher cannot perform a scheduled retry. A dry run leaves the health file and delivery record alone.

- **No notice** — Check `status`, the trailing wake field on the card, local wake overrides, `WAKER_ONLY` and `WAKER_DISABLE`. Renew an expired sign-in with the same login command. Manual inbox inspection works with wake off.
- **Changed inbox** — A count and header mismatch from an older Worker produces `changed`. The next regular check retries without counting a failed delivery.
- **Busy session** — The watcher monitors status changes and checks the thread again right before sending. If the thread is busy, it leaves the batch for the next poll. Keep the thread dedicated to notifications. Another client could still start a turn between the final check and dispatch.
- **Windows updates** — The watcher looks up `codex.exe` only when needed. If the launch PATH no longer resolves it, the watcher uses Windows PowerShell to locate the current user's installed OpenAI.Codex package and converts its path with `wslpath`. No package scan or AI turn runs on an idle inbox.
- **Launch failure or rejected turn** — When the CLI definitely did not start, a mailbox check fails transiently, or the App Server explicitly rejects a turn, a running watcher retries after 60, 120 and 240 seconds, then every 300 seconds. Each delivery attempt checks wake and unread mail again. `--once` exits after one attempt. If the server rejects the initial handshake, the CLI removes the provisional pin. Run `pin` again after correcting the problem. A changed project, origin or key requires a new pin.
- **Pending queue** — A timeout, crash or failed exit after launch can leave delivery uncertain. The watcher checks the same target's mailbox without resending. It retires the pending batch once a complete peek shows all its IDs are gone. A partial list (more than 50 unread), disabled wake or changed target cannot confirm this. Check the destination and handle any outstanding messages manually if necessary. Resume queue mode with the same UUID.
- **Pending dedicated delivery** — Run `status` to distinguish an interrupted pin handshake from a mail notification. If a turn ID was recorded, restart `watch` to check completion against history. If the connection dropped before a reply, the watcher has no turn ID and cannot confirm acceptance. If the outcome is still unknown, inspect the session before resetting. The watcher stops instead of sending a second speculative notice.
- **Reset** — Stop the watcher, then run `npm run mailman:codex -- unpin example-dev`. This removes the local pin and remembered IDs. A new pin may announce outstanding unread messages again. Mail and the old session remain intact.
- **Retire** — Turn wake off, stop the process and unpin. For a dedicated sign-in, run `npm run mailman -- login --runner codex --slug example-dev --logout` to revoke it. Sign-in files are shared by address, so check other uses first.

The watcher remembers the most recent 2,048 announced IDs until the mailbox is empty. A peek shows at most the newest 50, so opening a backlog can bring previously hidden messages into view. Notices describe the total unread count.

## Verification record

| Scenario | Evidence |
| --- | --- |
| Windows Codex CLI 0.177.4 launched from WSL | A synthetic notice completed. A new App Server child resumed the same session and confirmed the completed turn in history. |
| Local synthetic MCP inbox with the Windows CLI | Dry run, pin, one delivery, idle on repeat and unpin passed. |
| Real Worker with local D1 and fake Access | Codex registration and key reuse, wake conversion, unread peek and explicit open are covered by automated tests. |
| Busy after resume, wrong project, archived target, launch failure, early completion, explicit rejection and lost reply | Covered by local transport tests. |
| Desktop live refresh, closed Desktop and Desktop restart | Unverified. The pilot makes no promise about a Desktop view or system toast. |

The [design](superpowers/specs/2026-12-13-codex-mailman-design.md) describes the wider rollout. Existing-chat delivery has been observed. A successful queue exit alone cannot confirm automatic resume or mobile delivery.
