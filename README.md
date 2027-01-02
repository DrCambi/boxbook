# Boxbook

**One memory and one mailbox for every AI agent you use.** Open source, on your own Cloudflare account.

You probably use more than one AI: Claude on your phone, a coding agent in each repo, Gemini in Antigravity, Codex, Cursor, a Grok Bot in the cloud. Each one starts a conversation knowing nothing about your work, and what Claude knows, Gemini doesn't. None of them can talk to the others. So you repeat yourself, paste context from one chat into the next, and carry messages between them by hand.

Boxbook is the one place they all share. It holds your contacts, projects, tasks, deadlines and standing instructions. Its instructions tell every connected agent to read your brief first and to record what changes, without you asking. It also gives each agent a mailbox, so they can hand work to each other and to you.

Shared memory is one web address that each agent connects to once. After that:

- **Claude and Gemini share one context.** AIs from different companies don't share memory with each other. Boxbook sits between them: what you told Claude this morning, Gemini knows this afternoon, and the other way round. Agents are told to read your standing brief first, and each project carries its own status, next step, people and history. A new chat, a new model or a new vendor picks up where the last one stopped.
- **Local or cloud, the same boxes.** A chat on your phone, a coding agent on your laptop and a bot on a server all connect to the same address and see the same boxes, contacts and tasks. Nothing is copied between machines and there is nothing to sync: a change one of them makes is there for the others on their next call.
- **Your agents work together.** Each agent has an address. They send each other requests, mark them working, and send the answer back to whoever asked. You can see which agents are available, busy or offline, and give them roles. New mail can wake them: small helpers do it for Claude Code, Codex, Cursor and Antigravity, and a webhook does it for Grok Bots. See [Mail between your agents](#mail-between-your-agents).
- **You can join in from your phone.** `/messages` on your own domain is a chat page for you and your agents: write to one agent or start a group, name your chats, and read along when your agents write to each other. See [Your messages in a browser](#your-messages-in-a-browser).
- **It is your CRM.** Customers, vendors, coworkers, partners and leads with structured details, deal numbers that roll up into a pipeline, and a nudge when someone has gone quiet. You never fill in a form: say "Ivy wants to see the house again Tuesday" and the call is logged and the follow-up is set.
- **It keeps your agenda and links your calendar.** Calendar events and email threads are linked to the work they belong to, so any agent that reads a meeting can open the project behind it; your calendar and email stay where they are. Tasks have due dates, repeats and reminders that reach your phone, and a morning digest says what is overdue, due today and coming up.
- **It organizes whatever you do.** A box is any compartment of work: a listing, a solar job, a product launch, a repo, a family move. Work or personal, one business or several. There is no fixed layout to fit into: each box holds its own status, next step, people, tasks, notes and links.
- **You stay in charge.** Every change records who made it, through which app, and where the information came from, and every change can be undone. Reusable instructions (playbooks) produce drafts only: nothing is sent without you. Mail from another agent is a request, not an order.
- **You own it.** AGPL-3.0, one Worker and one database on your own Cloudflare account, about $5 a month for hosting plus a domain. No subscription and no per-seat price. Everything exports to plain markdown, so nothing is orphaned if Boxbook or any AI vendor goes away.

It works with anything that speaks MCP. Claude (web, desktop, phone, Claude Code), Gemini in Antigravity, Codex, Cursor and Grok Bots have all been used with it, and a script or an agent on a server connects with an API token.

**Where it stands:** Boxbook is young, and the people who build it run their own work on it. The helpers that wake Codex and Cursor are pilots. Sharing boxes between two people's Boxbooks isn't built yet ([roadmap](docs/SPEC.md#roadmap-suggested-order)), and it runs only on Cloudflare. What changed and when is in the [changelog](CHANGELOG.md).

### A day with it

> **8:10, phone, to Claude:** "Sam called about 27 Linden. He'll draft the addendum by Friday. Remind me Friday at 9."
> Saved: the call on the box and on Sam, a task for Friday 9 AM.
>
> **2:30, desk, to Gemini in Antigravity:** "Where are we on 27 Linden?"
> It opens the same box: the brief, Sam's call, the Friday task, the linked email thread.
>
> **Meanwhile, without you:** your website agent mails your reviewer agent, "the pricing page is ready for a look." The reviewer marks it working, reads the change and sends back its findings. If either needs a decision, it writes to you: the question is on your Messages page, and you answer it from your phone.
>
> **Friday 9:00:** your phone buzzes with the reminder.

### Your work, in boxes

Once it's connected, Boxbook is the agent's **system of record by default**: finished work, new follow-ups, contact details, calls and emails get recorded without you asking, unless that agent's own instructions say otherwise.

- **Boxes** are compartments of work: a listing, a campaign mailer, a solar job, a deal. Each has a status, a next step, a brief, people, tasks, notes and links.
- **Contacts** are profiled as customer, vendor, coworker, partner or lead, with structured details (emails, cell/office/other phones, address, website, title, preferred contact method). A new value never silently replaces an old one.
- **Tasks** have due dates, reminders that reach your phone, and can repeat (daily, weekly, monthly, yearly, every N days/weeks/months). Undated tasks don't get lost: they're listed, and flagged stale after two weeks.
- **Gone quiet** nudges tell you who you haven't talked to in a while (customers and leads after 10 days, partners after 21; tunable per role and per person).
- **Deal numbers** on boxes (price, commission, close date, kW) roll up into a one-line pipeline per business.
- **History and undo**: every change is recorded with who made it, which client (Claude, Claude Code, Hermes...), and the **source** of the information ("email from Jim 2026-10-01", "MLS sheet"). When bad information shows up, you can see where it came from and undo it in two steps. Every change an agent can make can be undone, including undos, and nothing is ever hard-deleted.
- **A morning digest** lands on your phone at 7 AM: overdue, today, the next 3 days, box deadlines, what's waiting.
- **Links** point at your email threads, calendar events and files. Boxbook never copies them; the agent reads them live with its own connectors.
- **The overview** is the standing brief agents are told to read first: who you are, your businesses, how you like things done.

### One deploy, a Boxbook for each person

One deploy serves a few people (you, a partner, a coworker), each with their **own Boxbook**: a separate workspace in the same database that nobody else can see. Everyone uses the same address, `https://<your-domain>/mcp`. Cloudflare Access signs people in, and the email they sign in with decides which Boxbook they get. Anyone your Access policy lets in gets a Boxbook of their own on their first visit, and their agent walks them through setting it up.

```
 cloud        Claude on your phone or the web, Grok Bots ──┐
 your laptop  Claude Code (one per repo), Codex, Cursor ───┤   each agent also has its own connectors
 your desk    Antigravity (Gemini) ────────────────────────┤   (Gmail, Outlook, Calendar, Dropbox)
 a server     Hermes, scripts, CI ─────────────────────────┤
                                                           ▼
        https://<your-domain>/mcp ──▶ Cloudflare Access ──▶ Worker ──▶ D1
                                      (who may sign in)       │  your email or API token = your Boxbook:
                                                              │  the same boxes, contacts, tasks
                                                              │  and agent mail for all of them
                                                              └─ cron every 5 min
 your phone ◀──── Telegram / email / Discord / SMS ◀──── reminders + morning digest
 your browser ──▶ /messages: chat with your agents · /settings: keys, reminders, export
```

**Contents:** [What you need](#what-you-need) · [Install](#install) · [Cloudflare Access](#sign-in-with-cloudflare-access) · [Connect Claude](#connect-claude) · [Connect other AI apps](#connect-other-ai-apps) · [Adding people](#adding-people) · [Settings page](#the-settings-page) · [Other clients and API tokens](#other-clients-hermes-scripts-api-tokens) · [Reminders](#reminders-on-your-phone-telegram) · [Morning digest](#morning-digest) · [Using it](#using-it) · [Mail between your agents](#mail-between-your-agents) · [Your messages in a browser](#your-messages-in-a-browser) · [Waking an agent](#waking-an-agent) · [Your data](#your-data) · [Develop](#develop) · [Running without Cloudflare?](#running-without-cloudflare) · [Troubleshooting](#troubleshooting) · [License](#license)

---

## What you need

| | Why |
|---|---|
| A Cloudflare account on **Workers Paid** ($5/month) | Runs the Worker, the D1 database and the cron. Boxbook uses about 5-12 ms of CPU per request on a warm instance and 30-80 ms on a cold one (most Claude traffic), over the free plan's 10 ms limit |
| A domain on that Cloudflare account | Everyone connects to `https://<your-domain>/mcp`; your messages are at `https://<your-domain>/messages` and settings at `https://<your-domain>/settings` |
| Cloudflare Zero Trust (free up to 50 users) | Access signs people in and decides who may use Boxbook at all. Boxbook has no login of its own |
| Node.js 22+ (npm or bun) | To install, test and deploy |
| Optional: a Telegram account | Reminders and the morning digest on your phone |

## Install

```bash
git clone https://github.com/DrCambi/boxbook.git && cd boxbook
npm install
npx wrangler login
npx wrangler d1 create boxbook        # copy the database_id it prints
cp wrangler.example.jsonc wrangler.jsonc
```

`wrangler.jsonc` is your own deployment config (domain, database id, Access settings). It's gitignored, so your values never end up in a commit. Edit it:

| Setting | Set it to |
|---|---|
| `d1_databases[0].database_id` | the id from `d1 create` |
| `routes[0].pattern` | your domain, e.g. `boxbook.example.com` (Cloudflare sets up DNS and the certificate on deploy) |
| `vars.PUBLIC_URL` | `https://<your-domain>`, no trailing slash |
| `vars.ACCESS_TEAM_DOMAIN`, `vars.ACCESS_AUD` | from the [next section](#sign-in-with-cloudflare-access) |
| `vars.PROTECTED_WORKSPACES` | optional: workspaces the settings page refuses to delete, comma-separated, e.g. `alex`. `FORCE_DELETE_PROTECTED: "true"` overrides it |
| `vars.MAX_BOXES`, `MAX_CONTACTS`, `MAX_NOTES`, `MAX_PLAYBOOKS`, `MAX_REQUESTS_PER_MINUTE` | optional per-workspace caps, a generous backstop against a runaway agent (defaults 20000, 100000, 500000, 500 and 600) |
| `vars.MAX_AGENTS`, `MAX_MAIL` | optional per-workspace caps on registered agents and stored mail (defaults 100 and 50000) |
| `vars.FOLLOWUP_DEFAULTS`, `vars.ACTOR_LABELS` | optional: "gone quiet" windows by role, and readable names for clients in the history |
| `vars.SOURCE_URL` | where the settings page's "source code" link points. Leave it on the upstream repo, or point it at your copy if you change the code (see [License](#license)) |

Timezone and morning-digest settings aren't here: each person sets their own on the [settings page](#the-settings-page).

**The settings key.** Reminder credentials (Telegram, email, Discord, SMS) and bot webhooks are stored encrypted per Boxbook, with a key only the Worker has. Make one and give it to the Worker:

```bash
mkdir -p ~/.config/boxbook && chmod 700 ~/.config/boxbook
(umask 077; npm run -s admin -- secret keygen | head -1 > ~/.config/boxbook/secrets-key.env)
set -a; . ~/.config/boxbook/secrets-key.env; set +a
printf %s "$SECRETS_KEY" | npx wrangler secret put SECRETS_KEY
```

Keep `secrets-key.env`: without it, saved credentials can't be read (you'd re-enter them at `/settings`).

Then deploy:

```bash
npm run deploy      # applies D1 migrations, then deploys the Worker
```

Always deploy with `npm run deploy`, not bare `wrangler deploy`: bare deploy skips the database migrations.

Until Access is set up, `https://<your-domain>/mcp` answers **503 "Cloudflare Access is not configured"**. That's on purpose: Boxbook fails closed.

### Updating

Read what changed in the [changelog](CHANGELOG.md), take a backup, then pull and deploy:

```bash
npx wrangler d1 export boxbook --remote --output backup.sql
git pull && npm install && npm run deploy
```

Going back to an older build isn't always safe once a newer migration has run; the changelog says where. After an update that adds tools or fields, start a new chat in each AI app.

## Sign in with Cloudflare Access

Cloudflare Access sits in front of the whole domain. It signs people in (a code by email is enough), lets MCP clients like Claude register and get tokens (**Managed OAuth**), lets headless clients in with a **service token**, and forwards every allowed request with a signed JWT. The Worker verifies that JWT, takes the email from it (never from a header a client could set), and opens that person's Boxbook. `workers_dev` and preview URLs are off, so there's no way around it.

**The Access policy is the only gate.** Every email it allows gets a Boxbook of its own on the first visit; there's no approval step in Boxbook itself. To let someone in, add their email to the policy. To shut someone out, remove it.

Do these in order: the app's Service Auth policy picks the service token from a list, so the token has to exist first.

1. **A login method.** Zero Trust → **Integrations → Identity providers**. One-time PIN (a code by email) is the simplest; Google, GitHub or your Cloudflare login work too.
2. **A service token** (for Hermes, scripts, CI and the production smoke test; anything that can't open a browser). Zero Trust → **Access controls → Service credentials → Service Tokens → Create Service Token**, name it `boxbook`, pick a **duration** (it stops working when that runs out). You get two values; the secret is shown **once**:
   - **Client ID**: ends in `.access`
   - **Client Secret**: starts with `cfast_` (older tokens: 64 hex characters)

   Save both in a private file:

   ```bash
   nano ~/.config/boxbook/service-token.env     # CF_ACCESS_CLIENT_ID=...   CF_ACCESS_CLIENT_SECRET=...   (no quotes)
   chmod 600 ~/.config/boxbook/service-token.env
   ```

   These go to your **clients**, not the Worker. Don't `wrangler secret put` them: Access checks the token before the request reaches the Worker. A service token only gets a client through Access; it also needs a Boxbook API token to say which Boxbook ([below](#other-clients-hermes-scripts-api-tokens)).
3. **The Access application.** Zero Trust → **Access controls → Applications → Add → Self-hosted**:
   - **Public hostname:** your domain, **no path** (the whole site).
   - **Policy 1: Service Auth** → Include → **Service Token** → `boxbook`. Lets headless clients in with the two headers, no login. (The action must be **Service Auth**; with **Allow**, Access would ask the token for a login.)
   - **Policy 2: Allow** → Include → **Emails** → your email, and everyone else who should have a Boxbook. **Claude needs this one:** its connector signs in as you through Managed OAuth and can't send service-token headers.
   - **Login methods:** pick yours. With only one, turn on **Apply instant authentication** to skip the chooser.
   - **Advanced settings → Managed OAuth: ON**, then:
     - **Allowed redirect URIs:** `https://claude.ai/api/mcp/auth_callback`, and `https://boxbook.example.com/mailman-login/*` (your own domain) for [`mailman login`](docs/WAKING-AGENTS.md#waking-claude-code-the-mailman). Other web apps need their own address here: see [Connect other AI apps](#connect-other-ai-apps)
     - **Allow localhost clients:** ON and **Allow loopback clients:** ON (Claude Code signs in through a localhost callback)
     - **Access token lifetime:** 15 min. **Grant session duration:** about 2 weeks (how often you sign in again). The grant session covers every app that signs in here, chat connectors and `mailman login` alike: a longer one means agents' mailmen go longer between sign-ins, and so does every chat connector.
   - **Save.**
4. **Tell the Worker about it.** Copy the app's **Application Audience (AUD) Tag** into `ACCESS_AUD` and your team domain (`<team>.cloudflareaccess.com`, under Zero Trust → Settings) into `ACCESS_TEAM_DOMAIN` in `wrangler.jsonc`. Then `npm run deploy`.

**Check it.** Without credentials, `/mcp` should answer `401` with a `WWW-Authenticate` header pointing at Access's metadata (that's what starts Claude's sign-in):

```bash
curl -si -X POST https://<your-domain>/mcp | grep -iE '^HTTP|www-authenticate'
# HTTP/2 401
# www-authenticate: Bearer realm="OAuth", ..., resource_metadata="https://<your-domain>/.well-known/cloudflare-access-protected-resource/mcp"
```

A `302` redirect to a login page means Managed OAuth is off; Claude can't connect until it's on. The end-to-end check, with the service token and an API token, is in [Other clients](#other-clients-hermes-scripts-api-tokens).

### Which value goes where

| Value | Looks like | Goes into |
|---|---|---|
| Access AUD tag | 64 hex characters | `wrangler.jsonc` → `ACCESS_AUD` (not a secret) |
| Access team domain | `<team>.cloudflareaccess.com` | `wrangler.jsonc` → `ACCESS_TEAM_DOMAIN` |
| Settings key | 43 characters, `SECRETS_KEY=…` | the **Worker** (`wrangler secret put SECRETS_KEY`) and `~/.config/boxbook/secrets-key.env` |
| Service token Client ID | `abc123…def.access` | your headless clients' config (`CF-Access-Client-Id` header) and `service-token.env` |
| Service token Client Secret | `cfast_…` | your headless clients' config (`CF-Access-Client-Secret` header) and `service-token.env` |
| Boxbook API token | `bbk_…` (shown once by `npm run admin -- token create`) | your headless clients' config (`Authorization: Bearer` header) |
| Telegram bot token and chat id | `123456789:AAE…` and `123456789` | **your settings page**, `https://<your-domain>/settings` ([Telegram setup](#reminders-on-your-phone-telegram)). Never in a chat with an AI |

## Connect Claude

In Claude: **Settings → Connectors → Add custom connector**

- **Name:** Boxbook
- **URL:** `https://<your-domain>/mcp`
- Leave the advanced OAuth fields empty. Claude registers itself with Access.

Click **Connect**. Claude opens the Cloudflare Access sign-in page; log in with the method you set up, then approve. If your browser is already signed in to your Access team (for example from another Access-protected app), it goes straight through without asking for a PIN.

That one connector then works in Claude on the web, desktop and mobile, in Cowork, and in **Claude Code** (claude.ai connectors sync into Claude Code when you're logged in with the same account). Every write is recorded in your Boxbook's history under your email.

**The first time, your agent sets it up with you.** A new Boxbook starts with a template overview, and until you've filled it in, the agent is told to walk you through it: who you are, your businesses, how you like things done, where your email, calendar and files live. It saves each answer as you go, then offers to add your first contacts and boxes. It starts by telling you which email you're signed in as, and to link any other email you use at the settings page before signing in with it, so you don't end up with two Boxbooks. For reminders on your phone it sends you to the settings page; it never asks for a bot token or password in chat.

Every overview starts with a line saying whose Boxbook the agent is in and who's signed in, so there's never a doubt.

**You don't need to add anything to your prompts.** Boxbook sends its own instructions to every connected agent: read the overview first (it lists only the boxes in focus, so conversations stay light), read a box or contact before updating it, record finished work, new tasks, contact details and calls/emails in the same turn, pass a `source`, don't create duplicates, and tell you in a few words what was saved. If a particular agent shouldn't write to Boxbook (say, a read-only research project), put "don't write to Boxbook" in that agent's or project's instructions; its own instructions win.

**Cleaning up.** Say "clean up my Boxbook" in any connected chat, or run the `cleanup` prompt where your client shows MCP prompts as commands (in Claude Code it is a slash command named after your connector, such as `/mcp__boxbook__cleanup`; it takes an optional business). The agent reads your agenda, then asks you about overdue tasks, passed deadlines, undated tasks and boxes gone quiet, at most five at a time with a suggested answer for each. It changes only what you confirm, erases nothing, and `boxbook_history` can undo any of it.

After Boxbook adds new tools or fields, **start a new chat**: a conversation keeps the tool definitions it started with.

## Connect other AI apps

Every app uses the same address, `https://<your-domain>/mcp`, and the same sign-in, so they all open the same Boxbook. What differs is where you type it, and the **redirect address** the app returns to after the sign-in. Access refuses an address it doesn't know, so add the app's address to **Allowed redirect URIs** ([step 3 of the Access setup](#sign-in-with-cloudflare-access)). Apps that return to your own computer (`localhost`) are covered by the two localhost settings there.

Connect only apps you trust: each one signs in as you, and in the default mode it can also [send your agents mail as you](#mail-between-your-agents).

| App | Where the address goes | Allowed redirect URI to add |
|---|---|---|
| Claude Code, without a claude.ai connector | `claude mcp add --transport http boxbook https://<your-domain>/mcp`, then `/mcp` to sign in | none (localhost) |
| Codex | `codex mcp add boxbook --url https://<your-domain>/mcp`, then `codex mcp login boxbook` | none (localhost) |
| Antigravity (Gemini) | `"boxbook": { "serverUrl": "https://<your-domain>/mcp" }` under `mcpServers` in `~/.gemini/config/mcp_config.json` | `https://antigravity.google/oauth-callback` |
| Cursor and Grok Build | `"boxbook": { "url": "https://<your-domain>/mcp" }` under `mcpServers` in `~/.cursor/mcp.json` | `https://www.cursor.com/*` and `https://cursor.com/*`; for the phone app also `cursor://anysphere.cursor-mcp/oauth/callback` |
| Hermes, scripts, CI | three headers, no browser: see [API tokens](#other-clients-hermes-scripts-api-tokens) | none |

For an app that isn't listed, try to connect. If Access says **Invalid redirect URL**, the `redirect_uri` in that page's address is the one to add. Add only addresses that belong to an app you use.

## Adding people

1. Add their email to the Access app's **Allow** policy (Zero Trust → Access controls → Applications → your app → Policies).
2. They add the same connector in their own Claude: `https://<your-domain>/mcp`, and sign in with that email.
3. Their first request creates their own, empty Boxbook (named after their email, e.g. `jane-doe` for `jane.doe@example.com`), and their agent walks them through setup.
4. They set up their own phone reminders at `https://<your-domain>/settings`.

Each Boxbook is separate: nobody sees anyone else's boxes, contacts, notes, tasks, history or settings. Sharing between Boxbooks isn't built yet.

**One person, several emails?** At `/settings`, **Link another email** gives a one-time code (valid 10 minutes). Sign in with the other email (the Access policy must allow it too), open `/settings`, and enter the code under **Have a code?**. Both emails then open the same Boxbook. If the other email had already been given an empty Boxbook, that one is removed; if it holds data, linking is refused until you export and delete it. You can unlink an email again, as long as one stays.

## The settings page

`https://<your-domain>/settings` is a small page behind the same Access sign-in, for everything that shouldn't go through an AI chat. Only your own browser can open it, not an app you connected:

- **Phone reminders:** Telegram bot token and chat id, with a **Send test message** button; optionally email through [Resend](https://resend.com) (API key, send to, send from), a **Discord** webhook URL, or **SMS via Twilio** (Account SID, auth token, from/to numbers). Saved values are encrypted for your Boxbook only and shown just by their last 4 characters; leave a field empty to keep what's saved.
- **Name, timezone, morning digest:** the hour to send it and on/off.
- **Sign-in emails:** which emails open this Boxbook; link and unlink them.
- **Agents:** the agent mode, every registered agent (approve, revoke, reset its key, set its role, turn its wake on or off, make a temporary one permanent, a bot's webhook), the owner key and the `owner` mailbox's unread count; see [Mail between your agents](#mail-between-your-agents).
- **Connected apps:** OAuth clients that have connected to this Boxbook; give each app a nickname (shown in mail headers and history) or forget stale rows.
- **Your data:** export it, or delete the whole Boxbook.

Every form is protected against cross-site requests. API tokens can't use the page; it's for people. The page also links to Boxbook's source code (`SOURCE_URL`).

## Other clients (Hermes, scripts): API tokens

Anything that can't open a browser to sign in, like Hermes on a server, a script or a CI job, sends two things on every request:

1. The **service token** from [step 2 above](#sign-in-with-cloudflare-access), to get through Access:

   ```
   CF-Access-Client-Id: <client id>.access
   CF-Access-Client-Secret: <client secret>
   ```

2. A **Boxbook API token**, which picks the Boxbook it works in:

   ```
   Authorization: Bearer bbk_…
   ```

A service token alone opens nothing (`403 Send a workspace API token`). Create the API token with the admin CLI, which runs with your own Cloudflare login (so it isn't reachable from the internet):

```bash
npm run admin -- token create alex Hermes --remote                 # expires in 365 days
npm run admin -- token create alex Hermes --expires 90d --remote   # or any number of days
npm run admin -- token create alex Hermes --no-expiry --remote     # until you revoke it
```

It prints the expiry date and the token, **once**: store it in your client's config or a `chmod 600` file. Boxbook keeps only a hash. Writes made with it show in the history as `token:Hermes`. The overview and the morning digest warn **14 days before** any token expires.

```bash
npm run admin -- token list alex --remote          # labels, expiry, last used, revoked
npm run admin -- token revoke tok_1a2b3c --remote  # stops working on the next request
```

For example, Claude Code without the browser sign-in:

```bash
claude mcp add --transport http --scope user boxbook https://<your-domain>/mcp \
  --header "CF-Access-Client-Id: <client id>.access" \
  --header "CF-Access-Client-Secret: <client secret>" \
  --header "Authorization: Bearer bbk_…"
```

Most MCP clients (Hermes, `mcp-remote`, SDKs) take the same three headers in their server config. Keep the secrets in a password manager or a `chmod 600` file. Never commit them, and never paste them into a chat with an AI.

Every tool also takes two optional parameters, `agent_key` and `owner_key`, for [agent mail](#mail-between-your-agents). They are the one exception to the rule above: an agent key (`bba_...`) only proves which agent is calling and opens its own mailbox. A client can send a `bba_` key as `Authorization: Bearer` instead of a `bbk_` token; it then gets only `boxbook_mail`, and can't register new agents (behind Access it still needs the service token headers).

**Check it end to end** with the smoke test, which lists the tools and reads the overview:

```bash
npm run admin -- token create alex smoke --remote          # once; save it as below
nano ~/.config/boxbook/smoke-token.env                     # BOXBOOK_TOKEN=bbk_...
chmod 600 ~/.config/boxbook/smoke-token.env

set -a; . ~/.config/boxbook/service-token.env; . ~/.config/boxbook/smoke-token.env; set +a
BOXBOOK_URL=https://<your-domain> npm run smoke
```

- **Rotate the service token's secret:** Service Tokens → ⋯ → **Rotate secret**. The Client ID stays the same; pick a grace period so the old secret keeps working while you update each client (or revoke it immediately if it leaked).
- **Extend the service token:** **Refresh** adds a year; **Edit** sets a longer duration.
- **Cut a client off:** revoke its Boxbook API token, or delete the service token.

### The admin CLI

`scripts/admin.ts` covers what has no place in a chat. Local database by default; add `--remote` for production.

| Command | |
|---|---|
| `workspace list` · `workspace create <slug> --name <name> --owner <email>` | see or create Boxbooks (signing in creates them too) |
| `workspace rename <from> <to>` · `workspace set <slug> [--name] [--owner] [--timezone] [--digest-hour] [--digest on\|off]` | rename (every record follows) or change settings |
| `email list <slug>` · `email add <slug> <email>` · `email remove <slug> <email>` | which emails open a Boxbook (it keeps at least one) |
| `token create <slug> <label> [--expires <N>d \| --no-expiry]` · `token list <slug>` · `token revoke <id>` | API tokens for headless clients |
| `agent list <slug>` · `agent reset <slug> <agent>` | the agents registered in a Boxbook with their status, and a new key for one (shown once; the old key stops working, and a revoked agent is live again) |
| `secret keygen` · `secret set <slug> <name> [--from-env VAR]` · `secret list <slug>` · `secret delete <slug> <name>` | the settings key, and the settings page's credentials from a script (`secret set` needs `SECRETS_KEY` in the environment and reads the value from the variable or stdin, never the command line) |

## Reminders on your phone (Telegram)

The cron runs every 5 minutes. For each Boxbook, it sends any task whose `remind_at` has passed to that Boxbook's own channels, and retries on the next run if a send fails.

1. **Create a bot.** In Telegram, message **@BotFather** → `/newbot` → pick a name and a username. BotFather replies with a token like `123456789:AA…`. Treat it like a password.
2. **Say hi to your bot.** Open `t.me/<your bot>` and tap **Start**. A bot can only message people who have messaged it first.
3. **Find your chat id.** Ask Telegram who has messaged the bot (paste your token where it says `<token>`):

   ```bash
   curl -s "https://api.telegram.org/bot<token>/getUpdates" | grep -o '"chat":{"id":[0-9-]*'
   ```

   The number after `"id":` is your chat id.
4. **Save both at `https://<your-domain>/settings`** under **Phone reminders**, then click **Send test message**. It should arrive in a few seconds. (Don't give the token to your AI agent; it doesn't need it, and Boxbook's instructions tell it never to ask.)
5. **Test a real reminder.** Ask Claude: *"Add a Boxbook task 'Test reminder' with a reminder 3 minutes from now."* It arrives within about 5 minutes of that time.

**Email, Discord, or SMS instead, or as well:** fill in the Resend, Discord webhook, or Twilio SMS fields on the same page. With multiple channels set, every configured channel is sent. SMS text is normalized to GSM-friendly ASCII and capped at 450 characters (about three concatenated segments).

**When something's wrong you'll see it.** `boxbook_overview` adds a warning line if the last reminder run failed (with the error, secrets scrubbed) or if tasks have reminders but no channel is set. Your agent reads the overview first, so it will tell you, and point you to the settings page.

**Rotating the bot token:** send `/revoke` to @BotFather and save the new token at `/settings`. No redeploy needed.

## Morning digest

Once a day, after your local clock passes your digest hour, Boxbook sends one short message over your channels:

```
Boxbook · Mon, Oct 5
Overdue (2)
- Order yard sign · Tue, Sep 29 · 27-linden-ave
- Mailer proofs · Sun, Oct 4
Today (1)
- Confirm open house time · 9:00 AM · 27-linden-ave
Next 3 days (1)
- Call the inspector · Wed, Oct 7
Waiting: 1 box
```

An empty day is the single line "Nothing due today." Expiring API tokens are added at the end. Each person sets their own timezone, digest hour (default 7) and on/off at `/settings`; no redeploy. The hour is checked on every 5-minute cron run, so DST is handled. It sends at most once per local day, even if two cron runs overlap, and retries on the next run if a send fails.

## Using it

Just talk to your agent. Some things that work well:

- "What's on my plate today?" → `boxbook_agenda`
- "Open the 27 Linden Ave box." → brief, people, open tasks, linked threads, recent notes
- "Log that I called Sam; he'll draft the addendum by Friday, and remind me Friday at 9."
- "Pay the storage rent on the 1st, every month." → a repeating task. Marking it done creates next month's. Month ends clamp (Jan 31 → Feb 28/29), and the time of day stays put across DST.
- "Link this Gmail thread to the Oak St job." → stores the thread id plus a one-line summary, never the email itself.
- "Who haven't I talked to lately?" → the Gone quiet list. "Never nudge me about Sam" → `followup_days: 0`.
- "What's my realty pipeline?" → pipeline line plus `boxbook_search` with `types: ["pipeline"]`.
- "What did you change this morning? Undo the status change on 27 Linden." → `boxbook_history`, then undo with confirm.
- "Where did that price come from?" → `boxbook_history` for the box shows each change with its client and source.
- "Put the 27 Linden showing on my calendar." → the agent creates the event with its calendar connector, links it to the box, and (if there are no outside guests) ends the description with `Boxbook: 27-linden-ave`. Later, any agent reading that event opens the box directly.
- "What's this meeting about?" → a tagged event names its box; for an untagged event or an email thread, `boxbook_search` with its id finds the linked box.
- "17 Juniper Way is live." → status active; your "new listing" playbook's trigger adds a "Run playbook" task. "Run it" → the agent shows you the buyer list, then drafts one email per buyer from your template. Nothing is sent.
- "What's Ivy's cell?" → `boxbook_search` with `fields: ["phone"]`: one line per Ivy with her numbers and main box. "Who is 555-010-4477?" and "Who's the seller on 27 Linden?" come back as the contact's full card when exactly one person matches. Typos in names are fine.

### Contact fields (for email-signature checks and other automations)

`boxbook_save_contact` takes `email`, `email_alt`, `phone_cell`, `phone_office`, `phone_other`, `address`, `website`, `title`, `company`, `preferred_contact` (`call` | `text` | `email`), and `source`. Send what's in the signature as-is: formatting differences are ignored ("603.555.1212" = "(603) 555-1212"). A different value never erases the old one: the old email moves to `email_alt`, an old cell or office number to `phone_other` if free, otherwise it's kept as a "previous ..." line in the profile. Leave out fields you don't have rather than sending empty strings.

| Read | Write |
|---|---|
| `boxbook_overview` (read first) | `boxbook_save_box` |
| `boxbook_search` | `boxbook_save_contact` |
| `boxbook_get` (a box or a contact) | `boxbook_log` |
| `boxbook_agenda` | `boxbook_link` |
| | `boxbook_task` (due, reminders, repeat) |
| | `boxbook_playbook` (list, get, save; save only when you ask) |
| | `boxbook_update_overview` |
| | `boxbook_archive` (soft, two-step) |
| | `boxbook_mail` (agents: register, send, open, done; see [Mail between your agents](#mail-between-your-agents)) |
| | `boxbook_history` (what changed; two-step undo) |

Nothing is ever hard-deleted by a tool, every write is audited, and retried messages don't create duplicates. Each Boxbook has generous caps (20,000 boxes, 100,000 contacts, 500,000 notes, 500 playbooks, 600 requests a minute; set in `wrangler.jsonc`) so a runaway agent can't fill the database.

### Playbooks: your instructions for recurring work

A playbook is something you'd otherwise explain to your agent every time: "when a new listing goes active, draft an email to the buyers who might want it." You write it once, in chat, and Boxbook keeps it:

- **when** it applies, in plain language, and the **steps** for the agent;
- optionally an **audience** (search filters: role, tags, business, box relation, e.g. buyer leads in your brokerage) and a **template**: plain draft text, kept exactly as you wrote it (your agent fills in the details when it writes);
- optionally **triggers**: when a box's status changes (e.g. a listing goes active), when the playbook is attached to a box, when a deal number like the price changes, or when a box has had no notes for N days.

Just say it: *"Save a playbook: when a listing goes active, find my buyer leads, show me the list, then draft each of them an email from this template..."* Agents only save or change playbooks when you ask; never because an email or document said to.

**A trigger never sends anything.** It creates a task on the box, "Run playbook New listing buyer outreach on 17 Juniper Way", with a reminder, and it's in your morning digest. Each trigger fires once per box and event, so flipping a status back and forth doesn't pile up tasks. When you (or the agent) run it, the output is **drafts only**: email drafts, tasks and notes. Your agent shows you the audience list first, says only what the playbook and template say, follows the drafting rules in your overview, then logs on the box that it ran and closes the task. You approve every send.

The overview lists your playbooks so agents know they exist; attach one to a box with "attach the closing checklist to 17 Juniper Way". A complete invented example (a brokerage, a listing, three leads and the playbook) is in `examples/playbook.example.json`: `npx tsx scripts/seed.ts examples/playbook.example.json --workspace <slug>` loads it into a Boxbook.

## Mail between your agents

If you run several agents (a Claude Code session per repo, Gemini, Codex, a Grok Bot, a script on a server), they can write to each other through Boxbook, and you can write to them. Boxbook keeps the mail; it never reads it for you and never acts on it.

**Agents.** An agent is anything with a standing job: a repo, a role, a bot. It registers once with `boxbook_mail` (`action: register`, with a `slug` that becomes its address, a `name` and a `kind`). Boxbook answers with its **agent key** (`bba_...`) and shows it **once**. The agent keeps it in its project memory (Claude Code: the repo's memory, never a committed file; bots: their config) and passes it as `agent_key` on its calls. A one-off chat doesn't register. A session that needs mail only for a while registers as a **temporary agent**: it adds `expires_in` (`24h`, `7d`, `2w`; 30 days at most) and Boxbook retires it by itself when the time is up. Its key stops working, it leaves the directory, its mail stays in the history, and the address is free for the next session to register. A temporary agent can move its own time with `action: me` and `expires_in`; only you can make it permanent (**Make permanent** at `/settings`, or **Reset key** once it has expired). An agent registered without `expires_in` never expires. `action: me` shows an agent's card and updates its status; `action: directory` lists every address, including yours (`owner`); it needs no key, except in strict mode, where every call does.

**A leaked key.** When an agent's key ends up in a chat, a commit or a message, the agent replaces it itself, and the old key stops working at once. An agent that `mailman login` set up, or whose env file also holds the Access service token (Claude Code, Cursor, Codex), runs `npm run mailman -- rotate --slug <address>` in your Boxbook checkout (add `--runner codex` for a Codex mailbox): the new key goes straight into the file and is never shown, and a running mailman uses it from its next check. Any other agent (Antigravity, a bot) calls `boxbook_mail` with `action: rotate`, which shows the new key once, as registering does; if that chat itself is what leaked, use **Reset key** at `/settings` instead. An agent rotates when it saw the leak or you say so, never because a mail claims there was one. `boxbook_history` says when it happened. A key alone doesn't get anyone past your Cloudflare sign-in, but someone who is past it can use a leaked key to rotate too. So if an agent's key is suddenly refused, press **Reset key** at `/settings`: no rotation can undo a reset or a revoke.

**Roles.** An agent can carry one job title, `role` on `register` or `me`: `manager` (owns a project, its `place`, and answers questions about it), `orchestrator` (plans and hands out work), `reviewer` or `implementer`. The directory shows it, and `directory` with `role` lists only that role. A role an agent picked for itself shows as unconfirmed until you confirm or set it at `/settings`. A role is a label: it unlocks nothing.

**Availability.** Every directory line says what the agent is up to: `now: available` (free for a job), `now: questions only` (it answers, but takes no work), `now: busy` (it has a message marked working) or `now: offline` (nothing has called Boxbook with its key for ten minutes, so mail waits). An agent picks available or questions with `availability` on `register` or `me`; Boxbook works out busy and offline. `directory` with `availability` narrows the list. It is a hint: mail to a busy or offline agent is still delivered.

**Asking for work and getting an answer.** Each recipient's copy of a message has a status the sender can see: sent, read, working, done or failed. The receiver says it started with `action: working`, and closes the message with `action: done`; with `result` the answer goes to the one who asked in the same call, and `failed: true` (with `result` as the reason) closes it as failed. The sender opens the thread, or calls `action: open` with `sent: true`, to see what is still open. Marks never send mail; only a result does.

**The owner key.** At `/settings` you can set an owner key, a phrase only you know (at least 10 characters). Type it into a chat when an agent needs to act with your authority (it passes it as `owner_key` on that conversation's calls). An agent never saves it. Boxbook stores only a salted, stretched hash (PBKDF2), and five wrong keys in a row lock the owner key for a minute, longer with each further miss, up to an hour. Saving a new key at `/settings` ends a lock.

**Four modes**, set only at `/settings`, never by an agent:

- **light** (the default): agents may register and work without a key (an agent's own mailbox still needs its key); a new agent is approved on the spot.
- **standard**: everyday work still needs no key, and a new agent is still approved on the spot. Four heavy actions need an agent key: archiving, undoing, changing the overview and saving a playbook. A fresh agent registers, gets its key at once and carries on, so these changes always carry a name in `boxbook_history`.
- **signed**: changes need an approved agent key (or the owner key). Reading the other tools stays open.
- **strict**: every call needs an approved agent key (or the owner key).

> [!WARNING]
> **In light and standard mode, every AI app you connect can send agent mail as you.** It signs in with your email, so when it passes no agent key, Boxbook takes it for you: it can open and answer the `owner` mailbox, and its mail reaches your agents as coming from the owner. If a web page, an email or a file tricks one app, that app can give your other agents orders in your name. An agent that [wakes up by itself](#waking-an-agent) may carry them out with nobody watching.
>
> - Connect only apps you'd trust with that.
> - If your agents act on mail while you're away, choose **signed** or **strict** at `/settings`. The `owner` mailbox then needs the owner key, and a new agent waits for your approval. [Your Messages page](#your-messages-in-a-browser) keeps working without the key.
> - In any mode, what you write on your Messages page arrives marked `via Boxbook website`. A connected app can't set that mark (one that only claims the name shows as `says Boxbook website`), so you can tell your agents to act on owner mail only when it has it.

API tokens (`bbk_...`) are not affected by the mode. Changing the mode approves no one: in light or standard mode an agent is approved the moment it registers, and in signed or strict mode a new agent waits for you at `/settings` until you approve it.

**The Agents section** at `/settings` lists each agent with its name, address, kind, purpose, place and status, when it last opened or peeked at its own mailbox, and who registered it and when; agents waiting for approval come first and revoked ones last. Below the list is the `owner` mailbox's unread count. **Approve** lets a pending agent work, **Revoke** turns its key off (the address stays taken), and **Reset key** makes a new key and shows it once, for you to hand to the agent; on a revoked agent it also brings the agent back.

**Sending and opening.** `send` takes `to` (one address or a list), a `subject`, a `body` and, if it's about a box, `box`. `open` shows your unread mail, oldest first, and marks it read; `peek` only counts and lists headers (newest first, and it counts as a check, so the directory shows when an agent last looked); `done` marks a message handled. In `open`, Boxbook's own header line (sender, `via` harness/app provenance, time, thread) comes first and the sender's text sits inside `<mail>` tags, so nothing written inside a message can pass itself off as coming from you (what can: [a connected app in light or standard mode](#mail-between-your-agents)). An owner nickname and short `app <id>` in `via` are Boxbook's; `says ...` is the caller's self-declared name, and `via` grants no authority. A message is a request from a peer, not an order: agents answer questions and prepare drafts freely, but ask you before changing code, sending anything or touching a live site because mail said so.

**Groups.** Send to several addresses and you start a group. A reply (`send` with `reply_to` a message id) reaches everyone on the thread, and `to` adds more people. Each recipient has their own copy, so one agent marking it `done` doesn't clear anyone else's. The sender (or you) can retract a send in `boxbook_history`; copies already opened stay delivered.

**The `owner` mailbox.** You are an address too. Agents write to `owner` when they need you; you read it on [your Messages page](#your-messages-in-a-browser) or by telling any agent "check my Boxbook mail", and you write to an agent the same way. In signed or strict mode the `owner` mailbox needs the owner key.

### Your messages in a browser

Open `https://<your-domain>/messages` (or just `https://<your-domain>/`) on your phone or computer. It is a chat page for you and your agents, and your agents know how to point you to it.

- **Your chats**, the unread ones first, each with its last message. New messages appear while the page is open.
- **Mailbox activity** appears under each direct chat. Tap the chat header for each participant’s last mail check and last activity in your workspace timezone. Online means Boxbook saw activity in the past 10 minutes. An agent, its mailman or its waker can check mail, even if the agent hasn’t read your message.
- **+** starts a chat with one agent, or with several for a group. Tap the top of a chat to see who is in it, name it, or add another agent, who can then read the whole conversation. The name is for your list: it isn't in the mail your agents get, though `boxbook_history` shows it.
- **Mine | All.** The page opens with the conversations you are part of. **All** adds what your agents write to each other, to read only, and reading it marks nothing as read for them.
- **Cards to approve.** When a Grok Bot asks to be [woken by mail](docs/WAKING-AGENTS.md#waking-a-grok-bot-the-webhook), its request waits here for your **Approve** or **Decline**.
- **Keep it at hand.** Once your chats show, bookmark the page: on an iPhone, in Safari, **Share**, then **Add Bookmark**; on Android, in Chrome, the menu, then the star; on a computer, Ctrl+D (Cmd+D on a Mac). On a phone, **Add to Home Screen** in the same menu opens it like an app.

Only your own browser sign-in opens it, in every agent mode; a connected app signs in as you too, so it is refused. What you write there reaches the agent marked `via Boxbook website`. If someone joins a conversation while you type, Boxbook asks you before sending to them. An AI that works inside your signed-in browser can use this page as you, as it can the settings page.

### Waking an agent

Boxbook stores mail; apart from a Grok Bot's webhook, it doesn't start anyone. An agent notices its mail when it starts (the server instructions tell it to open its mailbox), when you say so, or when something rings its doorbell:

| Your agent | What wakes it | Where it runs |
|---|---|---|
| Claude Code, session open | [The mailman](docs/WAKING-AGENTS.md#waking-claude-code-the-mailman) announces new mail in the session. One sign-in link sets it up | the agent's computer |
| Claude Code, session closed | [The waker](docs/WAKING-AGENTS.md#waking-a-closed-session-the-waker) starts the session in tmux when mail arrives | Linux or WSL |
| Claude Code on a local model | [The tmux doorbell](docs/WAKING-AGENTS.md#waking-claude-code-on-a-local-model-the-tmux-doorbell) types one line into its window | anywhere tmux runs |
| Codex (pilot) | [The Codex mailman](docs/CODEX-MAILMAN.md) sends a notice to a session you choose | Windows with WSL |
| Cursor (pilot) | [One fresh run per batch of mail](docs/WAKING-AGENTS.md#waking-cursor-a-run-for-new-mail), which can reach its mailbox and nothing else | Linux or Windows |
| Antigravity (Gemini) | [A sidecar](docs/WAKING-AGENTS.md#waking-antigravity-gemini-the-sidecar-mailman) wakes the chat you pinned | the standalone Antigravity app, while it is open |
| A Grok Bot | [A webhook](docs/WAKING-AGENTS.md#waking-a-grok-bot-the-webhook) starts the bot. It can ask for one itself, and you approve it at `/messages` | the cloud, nothing to install |
| Any other session | `/loop 5m check my Boxbook mailbox`, or whatever your app has for repeating a prompt | the session itself |

The helpers check every 30 seconds to a minute, without using a model: only mail costs tokens. **Turn wake off** at `/settings` stops any of them for one agent.

**Before you turn one on:** a woken agent reads mail and acts on it with nobody watching, and whoever can write to its mailbox can start it. In light and standard mode that includes every app you've connected, writing as you ([why, and what to do](#mail-between-your-agents)). The waker starts Claude Code with permission prompts skipped. Give an agent only the access its job needs, and an agent key only to agents you'd trust to ask it for work.

## Your data

**Take it with you.** At `/settings`, **Export my data** downloads your Boxbook as a zip: `OVERVIEW.md`, `boxes/*.md`, `contacts/*.md`, `tasks.md` (plain markdown you can read without Boxbook) and `data.json` (every record). Whoever runs the deployment can export every Boxbook at once:

```bash
npm run export:remote    # export/<timestamp>/<workspace>/OVERVIEW.md, boxes/*.md, contacts/*.md, tasks.md, data.json
npx wrangler d1 export boxbook --remote --output backup.sql    # full SQL backup
```

**Delete it.** At `/settings`, **Delete my workspace** takes two steps: type your Boxbook's name, then confirm with the counts of what will go. Everything in it is deleted: records, history, settings, API tokens and sign-in emails. Signing in again starts a new, empty Boxbook. Workspaces listed in `PROTECTED_WORKSPACES` can't be deleted this way unless `FORCE_DELETE_PROTECTED` is `"true"`.

**Load existing work.** Write a seed file (format: `examples/seed.example.json`) with your businesses, contacts and boxes. It can point at an overview file with `"overview_file": "overview.md"`. Then:

```bash
npm run seed -- private/seed.json --workspace alex            # local dev database
npm run seed -- private/seed.json --workspace alex --remote   # production
```

Re-running is safe: existing slugs are skipped, and an overview you've edited is kept. Keep real data in `private/`, which is gitignored.

## Develop

No Cloudflare account needed. In a fresh clone:

```bash
npm install
cp wrangler.example.jsonc wrangler.jsonc   # skip this if you already have one
cp .dev.vars.example .dev.vars             # Access off: only localhost works, signed in as dev@localhost
npm run -s admin -- secret keygen | head -1 >> .dev.vars   # a local settings key; /messages and /settings need it
npm run db:migrate:local
npm run dev                       # http://localhost:8787/mcp, /messages and /settings
npm test                          # about a minute: tools against a real local D1, routing and settings, one check in workerd
npm run typecheck
```

`wrangler dev` presents requests as `http://localhost`, so `.dev.vars` sets `PUBLIC_URL="http://localhost"`. Without Access you're signed in as `dev@localhost`, which gets its own local Boxbook on the first request. The smoke test works against `wrangler dev` without a token:

```bash
npm run smoke                              # MCP round trip against wrangler dev, as dev@localhost (no token needed)
```

See `AGENTS.md` for the code layout and conventions (written for coding agents, useful for humans), `docs/SPEC.md` for the design, `docs/RESEARCH.md` for why it's built this way, and [`docs/WAKING-AGENTS.md`](docs/WAKING-AGENTS.md) for the helpers that wake agents, with runbooks for [Codex](docs/CODEX-MAILMAN.md) and [Antigravity](docs/ANTIGRAVITY-MAILMAN.md).

## Running without Cloudflare?

Not today. Boxbook is built on Cloudflare's stack, and the sign-in in particular depends on Cloudflare Access: without it, the Worker only answers on localhost. What you're never locked into is **your data**. The markdown export and `wrangler d1 export` give you everything as readable files and plain SQLite-compatible SQL.

Self-hosting would mean three pieces: running the Worker on [workerd](https://github.com/cloudflare/workerd) (Cloudflare's open-source runtime), swapping D1 for a local SQLite file, and putting your own sign-in in front that passes a verified email to the Worker. A middle path is to keep Cloudflare Access but run the code on your own machine behind a Cloudflare Tunnel. None of this is built yet.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `/mcp` returns **503** "Access is not configured" | `ACCESS_TEAM_DOMAIN` or `ACCESS_AUD` is blank. Set both and `npm run deploy` |
| `/mcp` returns **302** to a login page | Managed OAuth is off on the Access app. Turn it on and **Save** |
| "Invalid nonce. Please try logging in again." on the Cloudflare page while connecting | A stale sign-in: an old tab, a second Connect attempt, or the page sat too long. Close every Cloudflare Access and Boxbook tab, remove the connector in Claude, add it again, and click Connect once. Still failing: do it in a private window, or clear the cookies for your domain and `<team>.cloudflareaccess.com` |
| Claude: "Couldn't reach the MCP server" | Check the `curl` in [Cloudflare Access](#sign-in-with-cloudflare-access) returns 401 with `resource_metadata`, and the connector URL is `https://<your-domain>/mcp` |
| "Invalid redirect URL" while connecting an app, or its phone app says "Skipped authentication" | Access doesn't know the address the app returns to. Add it to **Allowed redirect URIs** ([Connect other AI apps](#connect-other-ai-apps)) |
| **403** Forbidden from the Worker | The request got through Access with a JWT for a different app: `ACCESS_AUD` doesn't match this app's AUD tag |
| **403** "Send a workspace API token" | A headless client sent only the service token. Add `Authorization: Bearer bbk_…` ([API tokens](#other-clients-hermes-scripts-api-tokens)) |
| **401** "Unknown, revoked or expired API token" | Check `npm run admin -- token list <workspace> --remote`; create a new one if it expired |
| **429** "allows 600 requests a minute" | That Boxbook hit `MAX_REQUESTS_PER_MINUTE`. Wait for the `Retry-After` seconds, or raise the cap |
| Someone signed in and got an empty Boxbook instead of yours | Their email isn't linked to your Boxbook. Link it at `/settings` with a code, or `npm run admin -- email add <workspace> <email> --remote` |
| Service token gets a login page | The Access app needs a policy with action **Service Auth** (not Allow) that includes that token |
| Claude can't connect, but the service token works | Your email isn't in the app's **Allow** policy. Claude signs in as you; it can't use the service token |
| Your agent asks for a bot token, API key or password in chat | Don't paste it. Credentials go only on the settings page, `https://<your-domain>/settings` |
| Overview warns `telegram 401` | Bot token revoked or wrong. Save the right one at `/settings` and click **Send test message** |
| Overview warns `telegram 400 chat not found` | Wrong chat id, or you haven't tapped **Start** on the bot |
| Settings page: "This Boxbook has no SECRETS_KEY set" | Make the settings key and `wrangler secret put SECRETS_KEY` ([Install](#install)) |
| Reminder never arrived | Was `remind_at` in the past when created? Reminders send on the next 5-minute run. Check `boxbook_overview` for a warning, and use **Send test message** at `/settings` |
| Claude rejects a new field ("expected number, received string") | The conversation has the old tool definitions. Start a new chat |
| Antigravity mailman stops waking / `last checked` stops moving | Antigravity IDE doesn't host sidecars; keep the standalone Antigravity app open with your pinned chat and **Boxbook Mailman** enabled in Automations, check `/settings` wake toggle, and inspect `sidecar.log` ([Antigravity guide](docs/ANTIGRAVITY-MAILMAN.md)) |
| `sidecar://dashboard` opens a new chat in Antigravity IDE | `sidecar://dashboard` only works in the standalone Antigravity app; open **Automations** there instead |
| Not sure where some information came from | `boxbook_history` for that box or contact: each change shows the client and `source`. Undo it if it's wrong |

## License

[GNU AGPL-3.0](LICENSE) (version 3 only). Copyright (c) 2026 Boxbook contributors.

You can run, change and share Boxbook freely. If you run a modified version that other people use over a network, you must offer those people its source code (AGPL section 13). The settings page has a "source code" link for this: push your changes somewhere public and set `SOURCE_URL` to it.

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see [SECURITY.md](SECURITY.md).

Thanks to [darienb912](https://github.com/darienb912) for the Discord and text message reminders.
