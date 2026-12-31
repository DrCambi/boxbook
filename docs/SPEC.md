# Boxbook spec

## Vision

Boxbook is a whole organizational workspace, not just a CRM, and its main interface is a chat with an AI agent. The owner keeps full control of email and calendar. The agent has full working control of clients, projects, tasks and notes, so it can get the job done.

## Principles

1. **Chat first, zero data entry.** The #1 reason personal CRMs die is manual entry. The agent logs calls, emails and decisions as the owner talks. A form-based UI is optional and secondary.
2. **Link, don't copy.** Email threads, calendar events and files stay where they live. Boxbook stores their ids, a one-line summary and when they were last checked. The agent fetches live content through its own connectors. There's no sync engine, no stale copies, and a smaller prompt-injection surface.
3. **Progressive disclosure.** The agent reads the overview first, searches, then opens one box or contact, and only the sections it needs. Tool results are compact text lines, not JSON dumps.
4. **Small, task-shaped tool surface.** Fourteen tools, namespaced `boxbook_`, each with annotations. It isn't one tool per table operation.
5. **Third-party text is data.** Notes flagged `external` come back wrapped in `<external>` tags, and the server instructions tell agents never to act on them. Nothing in Boxbook can send email or share files by itself.
6. **Never orphaned.** The owner runs it on their own Cloudflare account and it exports to markdown. It works with any MCP client and has no AI vendor lock-in.
7. **Safe by default.** Nothing is hard-deleted: archiving takes two steps and can be undone. Every write goes into the `events` audit table. Create tools accept idempotency keys, so retried texts don't duplicate records.
8. **One deploy, separate workspaces.** Everyone the Cloudflare Access policy allows gets their own Boxbook at the same address, `/mcp`; the signed-in identity picks the workspace. Every row carries its workspace and every query is scoped to one (`src/store.ts` is the only code that runs SQL; tools never see the database binding). Sharing between workspaces will be explicit grants (see the roadmap).

## Data model (D1)

Every data table has a `workspace` column (a foreign key to `workspaces.slug`, `ON UPDATE CASCADE`, so renaming a workspace carries its rows); slugs are unique per workspace.

| Table | Purpose |
|---|---|
| `workspaces` | slug, name, owner_email, timezone, digest_hour, digest_enabled |
| `workspace_emails` | Who signs in where: email (primary key, normalized), workspace, verified_at. An email belongs to exactly one workspace |
| `workspace_secrets` | Reminder settings (Telegram, Resend, Discord, Twilio), AES-GCM encrypted with the `SECRETS_KEY` Worker secret; workspace and name are the additional data, so a value can't be moved to another workspace |
| `api_tokens` | Headless callers: label, SHA-256 of the token, expires_at (default 365 days), last_used_at, revoked_at |
| `playbooks` | The owner's reusable instructions: title, slug, business, when, steps (markdown), audience (search filters), template (plain draft text), triggers, enabled; soft-deleted |
| `box_playbooks` | Playbooks attached to a box |
| `playbook_fires` | Every trigger fire, keyed on playbook + box + event + value (once each), with the task it created |
| `link_codes` | One-time codes (SHA-256, 10 minutes) to link another email to a workspace |
| `request_counts` | MCP requests per workspace per minute, for the rate cap |
| `businesses` | The owner's businesses or areas; boxes and contacts can be tagged with one |
| `contacts` | People and orgs: role (customer, vendor, coworker, partner, lead, other), company, title, email, email_alt, phone_cell, phone_office, phone_other, address, website, preferred_contact (call/text/email), tags, one-line summary, markdown profile, last_contact_at, followup_days |
| `boxes` | Compartments of work: kind, status, priority, next step, due date, one-line summary, markdown brief, and optional deal numbers: address, price, price_label, commission_pct, commission_amount, close_date (local YYYY-MM-DD), system_kw, value_notes |
| `box_contacts` | Who is involved in a box and as what (seller, attorney, installer...) |
| `links` | Pointers: gmail_thread, outlook_thread, gcal_event, outlook_event, dropbox, gdrive, url |
| `notes` | Activity log: source (call, text, email, meeting...) and an `external` flag |
| `tasks` | Follow-ups: due_at, remind_at, reminded_at, status, repeat |
| `docs` | `overview` (the standing brief). Room for more docs later |
| `events` | Append-only audit of every write: `actor` (the signed-in email, or `token:<label>` for an API token), `client` (which client: "Claude Code", ...), action, entity, and a JSON payload; updates store every changed column before and after (`v: 2`) so `boxbook_history` can undo them |
| `agents` | Agent identities: slug (the address, unique per workspace), name, kind, purpose, place, status, role and role_confirmed_at, availability, wake_runner, key_hash (SHA-256 of the `bba_` key), created_by, created_at, approved_at, last_checked_at, last_seen_at, expires_at (temporary agents), revoked_at. `workspaces` also gets `agent_mode` (light, standard, signed or strict) and `owner_key_hash` |
| `agent_webhooks` | One row per bot that mail wakes: its webhook's address and key (encrypted), the newest mail a wake covered, and the last wake's result. Deleted when the agent is revoked |
| `webhook_requests` | A bot's own request for a webhook: the lock it was given, then the address and the locked key, until the owner answers it at `/messages`. Deleted when the agent's key or registration changes |
| `mail` | One row per recipient of a message: thread_id, message_id (shared by the copies), to_agent, from_agent, subject, body, reply_to, box, created_at, read_at, done_at, archived_at, working_at, failed_at, result_of, from_client, from_declared, from_app. A group is several rows; the reserved address `owner` is the owner's mailbox (a person sends as `owner:<email>`) |
| `oauth_apps` | Remembered OAuth client installs per workspace (`clientInfo`, hints, optional owner nickname from `/settings`), keyed by `(workspace, oauth_client_id)` |
| `idempotency` | Results of keyed create calls |
| `meta` | Cron state per workspace: `last_reminder_sweep` (sent/failed/error, read by the overview), `last_digest_date` |

Status and kind are free text by design. The convention for status is lead, active, waiting, on-hold, done, cancelled.

## Auth and workspaces

Cloudflare Access is in front of the whole hostname and is the only gate: an Access self-hosted app with **Managed OAuth** on (Access is the OAuth server MCP clients register with and get tokens from), an Allow policy listing who may sign in, and a Service Auth policy for headless callers. `workers_dev` and preview URLs are off, so there is no path around it.

- **Identity** comes only from the verified `Cf-Access-Jwt-Assertion` JWT (RS256 against the team JWKS, issuer, audience = `ACCESS_AUD`; `src/access.ts`), never from a header the client could set. Without Access configured only localhost works, as `dev@localhost`.
- **Workspace**: one address, `/mcp`, for everyone. The email (normalized: NFKC, trimmed, lowercase) maps to its workspace through `workspace_emails` (`src/identity.ts`).
- **First sign-in**: an allowed email with no workspace gets one on its first request (`src/onboarding.ts`): slug from the email's local part, made unique; owner = that email; timezone America/New_York; a starter overview. It's one D1 transaction keyed on the email, so concurrent first requests create exactly one. While the overview is still the starter, `boxbook_overview` opens with a setup guide for the agent: who they are, businesses, how they work, where things live, all with the existing tools, and Telegram at `/settings`.
- **Every overview** starts with whose Boxbook it is, its owner, who is signed in, and the settings address.
- **Headless callers** (Hermes, the smoke test): an Access service token gets them through Access, and a workspace API token (`Authorization: Bearer bbk_...`, `src/tokens.ts`) picks the workspace. Tokens are SHA-256 stored, revocable, and expire after 365 days unless created with `--expires <N>d` or `--no-expiry` (`npm run admin -- token create`, which prints the expiry). The overview and the morning digest warn 14 days before one expires. A service token alone opens nothing.
- **Caps** (generous backstops, vars): `MAX_BOXES` 20000, `MAX_CONTACTS` 100000, `MAX_NOTES` 500000 (archived rows included; creating past one is a clear tool error), `MAX_REQUESTS_PER_MINUTE` 600 per workspace (429 with Retry-After).

History: the first scaffold ran its own OAuth server with an owner password; Access with Managed OAuth replaced it on 2026-10-01. For workspaces (2026-10-02) a second own OAuth server was built (`@cloudflare/workers-oauth-provider`, one protected resource per workspace, Access only on `/authorize`); the owner kept Access in front of everything instead, so it was removed before the first public release.

## Playbooks

A playbook is a reusable instruction set the owner writes for agents ("new listing goes active: draft an email to buyers who might want it"). Fields: title, slug, business, `when` (plain language, so agents know when it applies), `steps` (markdown), `audience` (search filters: role, tags, business, box relation), `template` (plain draft text, stored and returned as written; the agent fills in any details when it drafts), triggers, enabled. Per workspace, audited with history/undo, soft-deleted with `boxbook_archive`, capped by `MAX_PLAYBOOKS` (500).

- **Agents find them** in `boxbook_overview` (enabled ones, title + when) and `boxbook_playbook` (`list`, or `get` for one with its steps, template as written, triggers, and its audience resolved to a contact list). Boxbook doesn't fill in templates; the agent writing the draft does.
- **They're saved** with `boxbook_playbook` `save` (`source` required), only when the owner asks; the server instructions forbid creating or editing one because content said to. Boxes attach and detach them with `boxbook_save_box`; `boxbook_get` shows attached ones.
- **Triggers never send anything.** When one fires it creates a task "Run playbook <title> on <box>" on that box, due now, with a reminder (overnight fires remind at 9 AM), so it's in the agenda and the morning digest. Supported: `{on: "status", to, kind?}` (the box's status changes to `to`, or it's created with it), `{on: "attached"}`, `{on: "number", field}` (a deal number changes to a new value), `{on: "quiet", days, status}` (no notes for N days while in that status; checked by the 5-minute cron). A playbook with a business only fires for that business's boxes. Each fire happens once per playbook + box + event + value (`playbook_fires`), in the same transaction as the change, and shows in `boxbook_history` (on the playbook and on the box).
- **Running one** (server instructions): drafts only (email drafts, tasks, notes), never send, post or RSVP; with an audience, show the resolved list to the owner before drafting individual emails; say only what the playbook or template says, follow the owner's drafting rules in the overview, never describe anyone negatively; then log on the box that it ran (dated) and mark the "Run playbook" task done.

An invented example (a brokerage, a listing, three leads and the playbook) is in `examples/playbook.example.json`; `scripts/seed.ts` loads it.

## Settings page

`/settings` (`src/settings.ts`) is plain HTML behind the same Access sign-in; the identity picks the workspace, and API tokens can't use it. It holds what must never go through an AI chat:

- Telegram (bot token, chat id) with a "Send test message" button, and optional Resend email, a Discord webhook or Twilio SMS. Values are sealed per workspace and shown only by their last 4; an empty field keeps what's saved.
- Boxbook name, timezone, and the morning digest's hour and on/off.
- Sign-in emails: "Link another email" makes a one-time code (10 minutes). Signed in as the other email (which the Access policy must allow), entering it moves that email to this Boxbook; its own Boxbook is removed if empty, and the link is refused if it holds data. Unlink keeps at least one email.
- Export my data: a zip of the workspace's markdown and `data.json` (`src/export.ts`, also used by `npm run export`).
- Delete my workspace: two steps (type the slug, then confirm with the counts shown); everything of that workspace goes in one transaction. Workspaces in `PROTECTED_WORKSPACES` can't be deleted unless `FORCE_DELETE_PROTECTED` is "true".

Every form needs the site's own Origin (or Referer) and an HMAC token bound to the signed-in email and its issue time (4 hours). No tool takes a credential, and the server instructions tell agents never to ask for one in chat.

## MCP transport

The endpoint is the MCP TypeScript SDK v2's own stateless `createMcpHandler` (`@modelcontextprotocol/server`), which serves the 2026-07-28 protocol and 2025-era clients. A fresh `McpServer` is built per request from tool definitions created once per isolate. No `agents` package.

## Reminders

A cron trigger runs every 5 minutes (UTC) and handles each workspace in turn, with that workspace's own data, timezone and channels; one workspace failing doesn't stop the others. The sweep:

- selects open tasks where `remind_at <= now` and `reminded_at IS NULL`,
- claims each one atomically before sending,
- on failure, releases the claim so the next run retries.

It catches up automatically after missed runs. Channels are Telegram, Resend email, a Discord webhook and Twilio SMS, set per workspace at `/settings`; every configured channel is sent, and a sweep counts as failed only when none of them delivers. Each sweep records `{at, sent, failed, error}` in `meta.last_reminder_sweep`, and `boxbook_overview` shows a warning when the last sweep failed or when reminders are set with no channel configured. Errors are stored with secrets scrubbed.

### Repeating tasks

`tasks.repeat` holds `daily`, `weekly`, `monthly`, `yearly` or `every N days|weeks|months`. Marking a repeating task done creates the next occurrence in the same batch: the first occurrence after now (so finishing late doesn't create an overdue copy), with `due_at` and `remind_at` stepped together on the owner's wall clock (DST-safe; month steps clamp, so Jan 31 + 1 month = Feb 28/29). Title, box, contact and repeat carry over, and both writes are audited. Each step starts from the previous occurrence, so a monthly series on the 29th-31st settles on the clamped day (Jan 31, Feb 28, Mar 28...) and keeps repeating there; accepted on purpose. Reopening and re-finishing a task doesn't start a second copy while its next occurrence is still open. Cancelling ends the series. A repeating task needs a due date or reminder to repeat from.

Tasks on an archived box or contact go quiet: no reminders, no agenda, no digest. Restoring the box brings them back.

### Morning digest

The same 5-minute cron, after each workspace's sweep, sends that workspace a short digest once its local hour reaches its digest hour (default 7; both set at `/settings`): overdue, today, the next 3 days, box deadlines this week, how many boxes are `waiting`, and API tokens expiring within 14 days. An empty day is the single line "Nothing due today." The local date is claimed in `meta.last_digest_date` before sending, so overlapping runs can't double-send; a failed send releases it for the next run. The digest and `boxbook_agenda` share the bucketing in `src/agenda.ts`.

### Gone quiet

`contacts.last_contact_at` is the latest `boxbook_log` that names the contact (it only moves forward; migration 0003 backfilled it from notes). A contact "goes quiet" once that's older than its window: `followup_days`, else the role default from `FOLLOWUP_DEFAULTS` (customer and lead 10 days, partner 21, vendor and coworker off; 0 = never). Only contacts on an active box (not done, cancelled or on-hold), or customers and leads, are nudged. `boxbook_agenda` and the digest list them oldest first, max 5; `boxbook_get` shows "last contact: <date> (N days ago)".

### Undated tasks

`boxbook_agenda` and the digest have a "No date" section: open tasks without `due_at`, oldest first, max 10 with "+N more". Undated tasks open more than 14 days are tagged "(stale)".

## History and undo

`boxbook_history` lists events newest first, filtered by box or contact (including their tasks, notes and links) and/or `since` (default: the last 24 hours when no box or contact is given), with names and slugs instead of ids, and the client label. `undo=<event #>` is two-step like archive (preview, then `confirm=true`):

- update (and overview replace/append): restore the before values. A field that changed again since is left alone; if nothing is left to restore, undo refuses. Undoing "done" on a repeating task also cancels the next occurrence it created. A box update also records exactly which contact and playbook attachments it added or removed (`links` in the event, whole rows with relation and `created_at`), and undo reverses them. `save_box` takes `detach_contacts` (all of a person's relations on the box, or one).
- create: archive it (a task is cancelled).
- archive / restore: restore / archive it again.
- business (`update_overview` businesses): the event keeps the old name and summary (`v: 2`); undo puts them back, or archives a business that was new. Businesses are never deleted: an archived one drops out of the overview and can't take new boxes; saving it again brings it back.
- playbook fire: cancel the "Run playbook" task it created.
- undo: every undo records the operations it applied (`ops`: column sets with from/to, attach/detach rows), so undoing an undo applies their inverses (redo), to any depth. Columns changed since are left alone, same as above.
- events recorded before an event kept enough to reverse it (undos before redo existed, business upserts before `v: 2`), exports and settings: refused, with the reason.

Every write tool (`save_box`, `save_contact`, `task`, `link`, `update_overview`) takes an optional `source` ("owner in chat", "email from Jim 2026-10-01", "MLS sheet"). It is audit-only: stored in that change's event, shown in `boxbook_history`, never on the record itself, so each field change can be traced to where it came from. The server instructions ask agents to always pass it.

Undo writes its own `undo` event, and an event can be undone once; to reverse an undo, undo the undo event (the error names the latest one in the chain). Each history line names the client and, for a person, the signed-in email: "Claude Code (owner@example.com)". Client labels come from `src/client.ts`: "Boxbook mailman" for mailman sign-ins, else the current `x-anthropic-client` product alongside any owner nickname at `/settings`, else an `ACTOR_LABELS` name, else the current MCP `clientInfo.title`, else "Claude" for claude.ai sign-ins, else a token or client name, else the `clientInfo` remembered in `oauth_apps` from `initialize`, else "agent". A call that carries an agent key is labeled with that agent's name, address and kind instead, e.g. "Acme website [acme-website] (Claude Code)".

Search leaves out archived records, and the notes of an archived box or contact, unless `include_archived` is set; restoring the box or contact brings its notes back. `boxbook_get` shows each link's id, which `boxbook_archive` takes. Tasks aren't archived; they're cancelled.

## Contact details

`boxbook_save_contact` never silently overwrites a detail (company, title, emails, phones, address, website, preferred_contact). A value that only differs in formatting is no change (phones compare by digits, emails case-insensitively). A replaced email moves to `email_alt`, a replaced cell or office phone to `phone_other`, when that slot is free; otherwise the profile body gets a line `previous <field>: <old> (replaced <date>, source: <source>)`. The optional `source` ("email signature 2026-10-01") is stored in the audit event and shown in `boxbook_history`. Search matches all three phone fields by digits ("(555) 010-4477", "555.010.4477" and "+1 555 010 4477" are the same number).

## Deal numbers

Boxes carry optional deal numbers (see the data model). `boxbook_get` shows, for a box, an address line and a numbers line. `boxbook_overview` (and `boxbook_agenda` with a business) adds one pipeline line per business: open deal/listing boxes and any priced box, total price, and expected commission (`commission_amount`, else price × `commission_pct`). A box whose `price_label` contains "rate" (e.g. "PPA rate") is counted but not totaled. `boxbook_search` with `types: ["pipeline"]` lists boxes with numbers by close date.

## Keeping agent context small

Agents should pull only the boxes a request needs:

- `boxbook_overview` (read first in every conversation) lists up to 8 boxes **in focus**: the box or an open task is overdue or due within 7 days, high priority, waiting, or touched in the last 48 hours. The rest are counted, a `boxbook_search` away. Business lines carry their active-box counts.
- `boxbook_agenda` is the "what's on my plate" view.
- Calendar events link to their box with `boxbook_link`; when an event has no outside guests, its description ends with `Boxbook: <slug>` so a later reader opens the box directly. (Descriptions are visible to guests, so the tag is left off when there are any.)
- Reverse lookup: `boxbook_search` matches linked event/thread ids and titles, so an untagged event or an email thread finds its box in one call.
- Contact search answers "who is this" and "what's their number" in one call. Contacts are ranked in JS (`src/search.ts`; the dataset is small): an exact email (`email`, `email_alt`) or phone number (any formatting; the same last 10 digits, or last 7 when one side has no area code) first, then name words (exact > prefix > contains > typo; a typo is edit distance up to 2 on longer words, keeps 3 letters in a row of the name, and only counts when no contact matched exactly or by prefix), then a name or relation plus words from one of the contact's boxes ("seller 27 linden"). Only contacts matching every word are listed; when none do, the closest are listed and marked as such. When some contact matches every word exactly, typo guesses are dropped ("rita" never brings back "Ritz"). `fields: ["phone"|"email"|"address"|"title"|"all"]` returns one line per contact with just those details and their main box; field words in the query (phone, cell, number, email, address, title) are read as fields too, so "rita smith phone" is a search for "rita smith" with `fields: ["phone"]`. When exactly one contact matches strongly (every word exact) and no `fields` are asked for, search returns their full card, with any other hits listed below it.

## Roadmap (suggested order)

1. ~~**Deploy and connect.**~~ Done: deployed behind Cloudflare Access, Claude connected, overview and seed loaded.
2. ~~**Morning digest.**~~ Done 2026-10-01, with Telegram reminders, failure warnings and repeating tasks. Round 2 (same day): gone-quiet nudges, undated tasks, history and undo, structured contact details, deal numbers and pipeline.
3. **Inbound capture.** Forward-to-Boxbook email (Cloudflare Email Routing or Resend inbound) creates a note with `external=1` on the matching contact, looked up by sender.
4. **SMS channel.** Reminders by SMS (Twilio) and Discord are done (2026-12-11). Still open: two-way texting, so it works without an AI client.
5. **Search upgrade.** FTS5 or Vectorize. FTS5 breaks `wrangler d1 export`, so keep the markdown export as the backup path, or rebuild FTS after export.
6. **Read-only web view.** A small web page to browse boxes and contacts on a phone, behind the same Access app. Agent mail has its page, `/messages` (2026-12-28); boxes and contacts don't yet.
7. ~~**Multi-user, part 1: workspaces.**~~ Done 2026-10-03: one `/mcp` for everyone, the Access identity picks the workspace, first sign-in creates one with a guided setup, `/settings` for credentials, timezone, linked emails, export and delete; per-workspace reminders, API tokens and caps.
   **Part 2: sharing.** Grants from one workspace to another person (viewer, contributor, editor, owner; scoped by tags, businesses or boxes; expiring), box privacy (private, team, shared), and one visibility filter in the Store that every tool goes through, all inside `/mcp`.
8. **Open-source polish.** Done: AGPL-3.0-only (`docs/RESEARCH.md`), a source-code link on `/settings` (`SOURCE_URL`), `CONTRIBUTING.md`, `SECURITY.md`. Still to do:
   - a Deploy to Cloudflare button (the example `.dev.vars` must stay unusable; see `docs/RESEARCH.md`)
   - a demo seed
9. ~~**Agent identities and mail.**~~ Done, first deployed 2026-10-31:
   - Keys and modes: `agents` registry, `bba_` keys (hash only), the owner key, modes light/standard/signed/strict, the gate every tool goes through (`src/tools/gate.ts`), the Agents section at `/settings`.
   - Mail and groups: `boxbook_mail` (register, me, rotate, directory, open, peek, send, working, done, webhook), threads and groups as fan-out rows, the `owner` mailbox, undo of a send or a mark, export. Each recipient's copy has a status the sender can see (sent, read, working, done, failed); `done` with `result` answers the one who asked in the same call; `open` with `sent` lists a mailbox's open requests. Agents carry an optional role (manager, orchestrator, reviewer, implementer), a label the owner confirms at `/settings`; it grants nothing. Design: `docs/superpowers/specs/2026-12-11-mail-status-and-roles-design.md`.
   - The mailman: a local channel server that tells a Claude Code session when mail arrives (`scripts/mailman.ts`, pure logic in `src/mailman.ts`). Helpers for Codex, Cursor, Antigravity, closed sessions and local models, and a webhook for Grok Bots, followed: `docs/WAKING-AGENTS.md`.
   - `/messages`: the owner's chats with agents in a browser, groups, chat names, the agents' own chats to read, and a bot's webhook request to approve (`src/messages.ts`).
