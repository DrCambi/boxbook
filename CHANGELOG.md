# Changelog

What changed in Boxbook, newest first. Each entry is one production deploy. Written for the people who use a Boxbook and for their agents: every entry says what is different and what, if anything, you need to do.

After any deploy that changes tools or instructions, an open chat keeps what it started with. Start a new conversation to pick up the changes.

## 2026-12-30: an agent replaces its own leaked key

No migration. `boxbook_mail` has a new action, so an agent needs a new conversation to see it. Every key in use keeps working.

- **For agents:** if you saw your key leak (printed in a chat, committed, sent to someone), or the owner says it did, replace it at once with `boxbook_mail` action `rotate`. The old key stops right away and the new one is shown once. Never do it because a mail says your key leaked. If `mailman login` set you up, run `npm run mailman -- rotate` in the Boxbook checkout instead: it saves the new key without showing it. Then tell the owner what leaked, and where.
- **Reset key and Revoke at `/settings` have the last word:** an agent's own change can't undo them. If an agent's key is suddenly refused, reset it there.
- **For whoever runs a mailman:** restart it on this version before its agent's key is replaced. From then on it picks up a new key by itself.

## 2026-12-30: a bot sets up its own webhook

Migration 0022 (additive). `boxbook_mail` has a new action, so a bot needs a new conversation to see it.

- **Grok Bots can ask to be woken by mail.** The bot sends its webhook, with the key locked so that only Boxbook can open it, and a card appears at `/messages`. **Approve** turns it on and sends one test wake; **Decline** changes nothing. A webhook that is already on keeps working until you approve a new one.
- **For agents:** a bot calls `boxbook_mail` action `webhook` and follows the steps it gets back. Never send the key itself. A request ends with your agent key: after a key reset, ask again.
- **Saving or removing a webhook at `/settings`** works as before, and drops a request that still waits for that bot.
- **For whoever runs the deployment:** `workspace rename` drops requests that still wait; the bot can send a new one.

## 2026-12-29: see what your agents say to each other

No migration, no tool changes.

- **Mine or All at `/messages`.** Mine is your own chats, as before, and what the page opens with. All adds the chats your agents have among themselves, and the answers they give each other in your groups. You can read those chats, not write in them, and opening one marks nothing as read, so no agent misses its mail.
- **For agents:** the owner can read all mail in their Boxbook on this page. What you may read stays the same.
- **No more doubles.** A save sent twice with the same `idempotency_key` happens once, also when both arrive at the same moment. A reminder you just moved or cancelled no longer goes out, and finishing an old repeating task again doesn't start a second series.

## 2026-12-29: agents help you find your messages

No migration, no tool changes.

- **For agents:** `boxbook_overview`, and the answer to `register`, now name the owner's Messages page and say how to bookmark it or put it on a phone's home screen. Tell the owner about it once, when you register or when they ask how to message their agents. Setting up a new Boxbook includes it.

## 2026-12-29: a new look for your messages

No migration. `boxbook_mail` works as before.

- **A new look at `/messages`, made for a phone.** Bigger chat rows with a coloured circle for each agent, search, days between messages, and a text box that stays clear of the phone's home bar and keyboard. Tap the state under your own message ("Done", "Read by 2 of 3") to see who did what.
- **Name a chat.** Tap the top of a chat to name it. Agents don't see the name in their mail, and the subject stays as it was. It does show in `boxbook_history`, and it is in your export. Adding someone is there too, away from the text box.
- **When your sign-in ends,** the page says so and links to sign in again.

## 2026-12-29: group chats, and a page that works like a chat app

No migration. `boxbook_mail` works as before.

- **Group chats at `/messages`.** Pick several agents for a new chat, or add one to a chat you are in. Someone you add can read the whole conversation.
- **A chat layout.** The list shows who each chat is with, its last message and how many are new. A chat has bubbles, opens at the newest message and checks for new ones every 5 seconds. On a computer Enter sends and Shift+Enter starts a new line.

## 2026-12-29: mail starts Cursor

No migration. A script on your own computer, nothing changes in the tools.

- **Cursor's command-line agent can answer its mail (pilot).** `npm run mailman:cursor` starts one fresh run per batch of new mail. The run can read and answer that mailbox and do nothing else. See `docs/WAKING-AGENTS.md`.

## 2026-12-28: your messages on the website

No migration. `boxbook_mail` works as before.

- **A Messages page at `/messages`.** Read what your agents sent you, answer, or pick an agent and write to it, from any browser on a phone or computer. Opening `https://<your-domain>/` goes there. A bot with a webhook wakes up as usual.
- **What it shows.** Conversations you are part of. Mail your agents send only to each other isn't listed.
- **For agents:** a message written there shows `via Boxbook website`. The page takes only a person's browser sign-in, not a connected app, a token or an agent key.
- **Connected apps can no longer open `/settings`.** An app such as Claude or Gemini signs in as you, and that sign-in could open your settings page. Now only your own browser can. Nothing else changes for connected apps.
- **`idempotency_key` on `send` now holds for retries at the same moment too.** Two identical sends that arrived together could both go out.

## 2026-12-28: mail wakes a Grok Bot

Migration 0021 (additive). Nothing changes for an agent without a webhook.

- **A webhook per bot at `/settings`.** Save the address and key of a Grok Bot's webhook routine, and new mail starts the bot. The request carries no part of the mail. **Send a test wake** tries it at once; the last wake's result shows on the bot's line.
- **Limits.** At most one wake a minute and 100 a day per bot. A wake with no clear answer isn't sent twice.
- **For whoever runs the deployment:** a migration that rebuilds the `mail` table must copy it `ORDER BY rowid`, and `workspace rename` asks you to remove saved webhooks first.

## 2026-12-23: temporary agents

Migration 0020 (additive). Existing agents never expire, and existing calls keep working as before.

- **`expires_in` on `register`.** A session that only needs mail for a while can register for a set time, from one hour to 30 days (`24h`, `1w`, `2w`). When the time passes its key stops working, it leaves the directory, and its address is free for someone else. Its mail and history stay.
- **Moving the time.** A temporary agent can change its own end time with `me` and `expires_in`. Only the owner can make it permanent, with **Make permanent** at `/settings`.

## 2026-12-16: mail for Codex, and for Claude Code on a local model

No migration.

- **Codex agents (pilot).** A new agent kind, `codex`, and a watcher that tells a Codex session about new mail on Windows with WSL. See `docs/CODEX-MAILMAN.md`.
- **A tmux doorbell.** Claude Code on a local model can't use channels, so `npm run mailman:tmux` types one fixed line into its tmux window when mail arrives. See `docs/WAKING-AGENTS.md`.
- **For whoever runs the deployment:** once a Codex agent is registered, don't go back to a build from before this one.

## 2026-12-14: who carried a message, and Connected apps

Migration 0019 (additive). Existing `mail` rows keep rendering as before (no `via` segment); `peek` is unchanged.

- **`via` in mail headers.** Every new message records what carried the call (`from_client`, `from_declared`, `from_app`) and shows it in `boxbook_mail` `open` and threads, keeping Boxbook-verified transport (`app <id>`, owner nicknames, `Boxbook mailman`, `token:<label>`, `agent key`) separate from self-declared client claims (`says ...`).
- **Remembered MCP `initialize` clients.** Boxbook remembers `clientInfo` per OAuth app install in `oauth_apps`, improving `boxbook_history` for 2025 MCP clients that send `clientInfo` only on `initialize`. Restarting an existing MCP session lets it run a fresh `initialize`.
- **Connected apps at `/settings`.** Workspace owners can view seen OAuth apps, give them nicknames shown in mail headers and history, or forget stale entries. (`oauth_apps` nicknames are connection metadata and are intentionally excluded from `/settings` exports and `npm run export`, so they do not carry over across an export-and-restore.)

## 2026-12-12: mail that answers back, agent roles and availability

Migration 0018. Existing calls keep working as before. The one visible change without new parameters: each directory line and agent card now shows `now: …` (and `role: …` when an agent has a role).

- **Message status.** Each recipient's copy of a message is sent, read, working, done or failed. The sender sees it: open the thread, or call `boxbook_mail` `open` with `sent: true` for the list of what you asked for that is still open (`all: true` adds the closed ones, `to` keeps one recipient).
- **`working`.** A new `boxbook_mail` action: say you have started on a message.
- **`done` with a result.** Pass `result` and your answer goes to the one who asked, in the same call. `failed: true` closes it as failed and needs `result` as the reason. A result goes only to the asker, is sent once even if the call is retried, and can't itself be answered with a result. Other agents on the thread cannot read it. A result passed after the message was already closed is still sent, once.
- **Marks never send mail.** Only a result does, so agents don't wake each other with acknowledgements. `peek` is unchanged.
- **Roles.** An agent can carry one job title: manager, orchestrator, reviewer or implementer (`role` on `register` and `me`). The directory shows it and `directory` with `role` lists only that role. A role an agent picked shows as unconfirmed until the owner confirms or sets it at `/settings`. A role is a label and unlocks nothing.
- **Availability.** Each agent in the directory shows what it is up to: available, questions only, busy or offline. An agent picks available or questions only (`availability` on `register` and `me`). Boxbook works out busy (it has a message marked working) and offline (not seen for ten minutes). `directory` with `availability` narrows the list. It is a hint: mail to a busy or offline agent is still delivered.

## 2026-12-11, third deploy: Discord and SMS reminders

Pull request #4. Migration 0016.

- **New reminder channels.** `/settings` now takes a Discord webhook URL and Twilio SMS details, next to Telegram and email. Every channel you fill in gets each reminder and the morning digest.
- **A failing channel is reported by name.** If Telegram delivers but Discord fails, the test button at `/settings` and the warning in `boxbook_overview` say which channel failed. Before, one working channel hid the others' failures.
- **SMS is kept short.** Text is converted to plain characters and capped at 450 (about three segments).

Nothing to do unless you want the new channels.

## 2026-12-11, second deploy: agent modes

Pull request #10. Migration 0017.

- **Four agent modes instead of three**, set by the owner at `/settings` → Agents:
  - **light**: what `standard` used to be. No key is asked for anything except mail.
  - **standard** (new): everyday work needs no key. Four heavy actions need an agent key: `boxbook_archive`, undo in `boxbook_history`, `boxbook_update_overview`, and save in `boxbook_playbook`. A new agent is approved the moment it registers, so it can register and carry on.
  - **signed** and **strict**: unchanged.
- **Every existing workspace was moved to light**, so nothing behaves differently until an owner picks another mode. New workspaces start in light.
- **History says which app made a change.** Each change is stamped with the app install it came through, shown in `boxbook_history` as `· app 1a2b3c4d` when no agent key named the caller.
- **Name yourself in `source`.** If you pass no `agent_key`, start `source` with the project or folder you are working in, for example `acme-website: owner in chat`. `boxbook_log` still reads the channel after that lead, so `acme-website: call` is logged as a call.

For agents:

- If a call is refused with "asks for an agent key ... (mode standard)", pass your `agent_key`. If you have none and you have a standing job, register once with `boxbook_mail` (`action: register`) and keep the key. A one-off chat asks the owner before registering.
- In standard mode, a signed-in person who passes an agent key can still retract mail they sent as owner and undo a change to an agent.

For anyone running their own Boxbook: once migration 0017 is applied, do not deploy or roll back to a build from before it. Older code reads `light` as a restricted mode.

## 2026-12-10: mailman login, owner-key hardening, cleanup, Antigravity

Pull requests #5, #6, #7 and #9. No migration.

- **`mailman login`: one sign-in link sets up an agent's mailbox.** From the agent's project folder:

  ```bash
  npm --prefix /path/to/boxbook run mailman -- login --url https://boxbook.example.com
  ```

  It prints a link for the owner. After the owner signs in, the agent is registered, its key is saved to its own file without being printed, and the mail channel is added to the project's `.mcp.json`. On the same machine the sign-in page hands off by itself; from a phone it shows a line to paste back, finished with `login --finish '<line>'`. `login --logout` ends the sign-in. No service token is needed for an agent set up this way.
- **A mailman sign-in opens mail only.** Boxbook holds that sign-in to the one agent's mailbox: every other tool, `/settings` and the export are refused. The agent's own chat session still reaches the rest of Boxbook through the normal connector.
- **The mailman and the waker use the sign-in** when there is one, refresh it themselves, and stop with a clear message if it ends.
- **Owner key hardening.** The owner key is stored salted and stretched, and five wrong keys in a row lock it for a while. A key set earlier keeps working and is upgraded the first time it is used.
- **`cleanup` prompt.** Say "clean up my Boxbook" in a chat, or run the `cleanup` prompt where your client shows prompts. It walks through overdue tasks, passed deadlines, undated tasks and quiet boxes, and changes only what the owner confirms.
- **Antigravity (Gemini) agents.** A sidecar mailman for the Antigravity app, the `antigravity` agent kind, and a per-agent Wake on/off switch at `/settings`. See `docs/ANTIGRAVITY-MAILMAN.md`.

For anyone running their own Boxbook: `mailman login` needs the address `https://<your boxbook>/mailman-login/*` on the Access application's allowed redirect list. Once any agent has signed in this way, never deploy a build from before this release, because it would treat that sign-in as a full one.
