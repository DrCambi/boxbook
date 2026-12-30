# `mailman login`: set up an agent's mailbox with one sign-in link

## Why

Setting up the mailman on a new machine takes a person about a dozen manual steps: create a Cloudflare Access service token in the dashboard, add it to the Service Auth policy, copy its ID and secret into an env file, register the agent in a chat, copy the agent key into the same file, write `.mcp.json`. The secrets pass through the owner's hands, and often through a chat on the way. The owner wants the agent to do it alone: the agent runs one command, shows the owner a link, the owner signs in, and the files are written on that machine without any secret appearing in chat.

## Goals

- One command, run by the agent from its project folder, is the whole setup. It prints a link; the owner signs in with their email the way they do for a chat connector, on any device; the script writes the credentials and `.mcp.json` and says how to start the session.
- No Cloudflare dashboard work per machine or per agent.
- No secret is printed, logged or returned to the agent's conversation. The link and the address pasted back (below) are safe to show.
- The files a sign-in leaves on disk open **that one agent's mailbox and nothing else**: the same reach as today's service token plus agent key.
- Existing setups (service token + agent key in `mailman-<agent>.env`) keep working unchanged.

## Non-goals

- One sign-in for a whole machine. A sign-in belongs to one agent (see Approaches), so a second agent on the machine is a second link.
- Installing without the repo. Until Boxbook is public the machine still clones it; an `npx` entry point can come later.
- Antigravity agents. The sidecar keeps its own split key and token files.
- Resetting a lost agent key. That stays at `/settings`.

## Anti-goals

- A sign-in token on disk must never work as the owner for boxes, contacts, tasks, history or `/settings`, and must never reveal their names through an error message.
- If the Worker can't tell what kind of sign-in a token is, it refuses. The restriction never depends on a field being present.
- No Cloudflare API credential in the Worker.
- Nothing personal in the repo.

## Approaches

1. **Sign in through Access Managed OAuth, one sign-in per agent (chosen).** Access is already the OAuth server, so there is no second sign-in system. The script registers an OAuth client whose redirect address is a Boxbook page that names the agent (one wildcard entry in the Access app's allowlist, added once), runs the code flow with PKCE, and keeps the tokens in a file only the user can read. The Worker holds that sign-in to that agent's mail. Cost: one link per agent, and the owner signs in again when the grant session ends.
2. **One sign-in per machine, shared by its agents.** Fewer links, but the file could register any new agent and its refresh token (replaced on every use) would be shared by every mailman and the waker, so one interrupted refresh would sign out the whole machine. Rejected for those two reasons.
3. **Sign in once, then the Worker hands out a service token.** Either one shared service token stored as a Worker secret, or a new one minted per machine through the Cloudflare API. No re-sign-in, but the first puts one Access credential on every machine and the second gives the Worker the power to create Access credentials. Kept as the fallback if a long grant session turns out not to hold in practice.
4. **Keep today's manual service tokens and write a better guide.** No code, and it stays a dozen steps with secrets in hand.

## How it works

### The command

`mailman` is a script in the Boxbook checkout, so from another project it is run with `--prefix`, and npm then moves the working directory to the checkout. The agent's folder therefore comes from `--dir`, else `INIT_CWD` (npm sets it to where the command was typed), never from `process.cwd()`:

```
npm --prefix <boxbook checkout> run mailman -- login [--dir <project folder>] [--slug <address>] [--name <display name>] [--url <boxbook url>]
```

An agent's shell tool shows no output until a command exits, has no terminal for the owner to type into, and kills long commands. So login is two short commands, and neither waits for a person:

1. **`login`** (returns in seconds):
   - Work out the slug before anything else. From `--slug`, else the folder name made into an address: lowercase, every character outside `a-z0-9` becomes a dash, runs of dashes collapse, leading and trailing dashes go, cut to 40. If the result is under 2 characters or is `owner`, stop and ask for `--slug`. This is the same shape `boxbook_mail` register and the waker's env-file check accept.
   - If `mailman-<slug>.login.json` already holds a sign-in that refreshes, skip to step 3 (nothing for the owner to do).
   - Read the URL's OAuth metadata, register a client named `Boxbook mailman: <slug>` with redirect `<boxbook url>/mailman-login/<slug>`, and build the authorization link (PKCE S256, `state` = a random value plus the listener's port, `resource` = the `/mcp` address).
   - Write `~/.config/boxbook/mailman-<slug>.pending.json` (mode 600): client ID, verifier, `state`, folder, name, URL, created time. It is deleted on finish or after 15 minutes.
   - Start a detached listener on `127.0.0.1:<port>` that lives for 15 minutes, for an owner whose browser is on this machine. When the sign-in page (below) hands it the code it runs the same code as `--finish`.
   - Print the link, and: "Give this link to your user. If the page they end on shows a code to copy, ask them to paste it, then run `... login --finish '<code>'`. Otherwise run `... login --finish` to check."
2. **`login --finish ['<code>']`**:
   - With a pasted code: check its `state` part against the pending file, exchange the code. It is one-time and useless without the verifier in the pending file, so it is safe in chat.
   - Without one: report whether the listener already finished ("signed in", "still waiting", or "the link lapsed, run login again").
3. **After the exchange** (listener or `--finish`):
   - Write `mailman-<slug>.login.json` (mode 600): URL, client ID, tokens, expiry.
   - **Check the restriction before trusting the sign-in:** call a non-mail tool with the new token. It must be refused. If it succeeds, revoke the token, delete the file and stop with an error. The mailman repeats this check each time it starts.
   - If `mailman-<slug>.env` has a key that works, keep it and set the card's `place` to the folder (`boxbook_mail` me). Otherwise register (`place` = the folder) and write the key to the file. The key is never printed. If the address is taken, say so and stop: the owner resets the key at `/settings` or picks another slug.
   - `mailman-<slug>.env` (mode 600) always ends up with `BOXBOOK_URL`, `BOXBOOK_AGENT_KEY` and `BOXBOOK_AGENT_DIR`, which is what the mailman and the waker need to announce mail and to start the session in the right folder.
   - Add the `boxbook-mail` server to the folder's `.mcp.json` (merge, never overwrite other servers) and print the one command that starts the session with the channel.

### The sign-in page

After the owner signs in, Access sends the browser to `<boxbook url>/mailman-login/<slug>?code=...&state=...`, a plain page served by the Worker (owner's request: no browser error page). The Worker stores nothing and does nothing with the code; the page's script:

1. Tries to hand `code` and `state` to `http://127.0.0.1:<port>/boxbook-mailman/callback` (the port is in `state`). The listener answers with the CORS and private-network headers a browser needs for a call from an `https` page to the local machine.
2. If that works (the browser is on the agent's machine): "Signed in. Go back to your agent."
3. If it fails (a phone, another computer): "Copy this and paste it to your agent", with the code and `state` as one short line and a Copy button.

The page is sent with `Cache-Control: no-store` and `Referrer-Policy: no-referrer`, loads nothing from other sites, and shows the agent's address so the owner can see what they signed in for.

`... login --logout --slug <address>` revokes the tokens at Access's revocation endpoint and deletes the login file.

### What the mailman and the waker send

`mail-client.ts` picks the way through Access from what is on disk for the agent:

- `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` in the env file: as today (service token headers, `Authorization: Bearer bba_...`).
- Otherwise `mailman-<slug>.login.json`: `Authorization: Bearer <access token>`, and the agent key in an `X-Boxbook-Agent-Key` header, because `Authorization` is taken by the sign-in.

One function owns the login file. Access replaces the refresh token on every refresh, so:

- It refreshes when the access token is within a minute of expiry, under a lock file (the agent's mailman and the waker can both be running), and writes the response to disk atomically before using it.
- A network error is retried once, then left for the next poll. Only an explicit `invalid_grant` from Access means the sign-in ended.
- A crash between Access answering and the write loses the new token. Whether Access then refuses the old one is tested before the build (below); either way the damage is one agent, and the cure is one link.

When the sign-in has ended, the mailman emits one channel event in the open session with the full command it was started from: "Boxbook sign-in ended. Ask your user to sign in again: run `npm --prefix <checkout> run mailman -- login --dir <folder> --slug <slug>`." The waker logs the same line once and skips that agent until the file changes.

### What the Worker enforces

An Access JWT from an OAuth sign-in has an `oauth` claim with the client's ID and redirect address (`src/client.ts` already reads both). `src/identity.ts` classifies every caller once:

- **No `oauth` claim:** a browser session or a service token. As today.
- **`oauth` claim, redirect address present, not a mailman address:** a chat connector. As today.
- **`oauth` claim, redirect exactly `PUBLIC_URL` + `/mailman-login/<slug>`:** a **mailman sign-in for `<slug>`**.
- **`oauth` claim without a readable redirect address:** refused (403, "Boxbook can't tell which app signed in"). The restriction fails closed.

A mailman sign-in for `<slug>`:

- **With an `X-Boxbook-Agent-Key` that belongs to `<slug>`:** it becomes exactly what a `bba_` bearer is today (`ctx.bearerAgent`). Every existing check on that flag applies without a second code path: `gate()` allows only the `mail` kind, the `box` parameter of a send is not resolved through the owner's boxes, `directory` works, history is closed. A key for a different agent is refused.
- **Without a key:** only `boxbook_mail` register, and only for `<slug>`. The workspace's mode decides approval as it does from a chat. An address that exists is "taken", so a stolen file cannot create agents: its one slug is already registered.
- **`/settings` and the export:** 403.

There is no table, no migration, and no window between signing in and being restricted. The claim is set by Access from the client's registration and cannot be changed by whoever holds the token. An agent could register some other client and ask the owner to sign in to that, but any program on the machine can already do so; the owner's tap on a link is that gate, and the consent page names the client.

The audit event of a registration records the owner's email as the actor and the client label "Boxbook mailman".

### Access settings

The redirect page needs one entry in the Access app's allowed redirect addresses, added once per deployment: `<boxbook url>/mailman-login/*`.

`oauth_configuration.grant.session_duration` on the Access app decides how long a refresh token lives. It applies to **every** OAuth client of the app, chat connectors included, and those are full sign-ins. Whoever runs the deployment picks it knowing that; the access token can stay at 15 minutes. `wrangler.example.jsonc` and the README name the setting and say it is app-wide.

Access's documentation says policies are re-checked at every refresh, so removing an email from the Allow policy should cut off its sign-ins within 15 minutes. That is tested before the build.

## Sign-in test (against the live deployment, 2026-12-10)

- A script can register a `localhost` client with no allowlist change (HTTP 201).
- The paste-back path works from a phone: the owner signed in on a phone, the browser showed "localhost is unreachable", and the pasted address was exchanged on the machine that held the verifier.
- The token response has a 15-minute access token and a refresh token; `resource` is the `/mcp` address. The access token as `Authorization: Bearer` reaches `/mcp` (all 14 tools listed, which is why the Worker rule above is required).
- A refresh returns a new refresh token every time. The previous access token keeps working until it expires.
- Revoking the refresh token also ends the access token at once (`/mcp` answered 401 straight after).
- The API accepted a ten-year `grant.session_duration`, so the setting has no short cap.
- A refresh token that was already used still worked straight afterwards, and using it did not end the sign-in. So an interrupted refresh is not fatal at once; how long a used token stays good is unknown, so the write-before-use rule stays.
- A custom request header reaches the Worker, so `X-Boxbook-Agent-Key` works. Access removes the `Authorization` header of an OAuth sign-in before the Worker sees it, which is why the key cannot travel there.
- The `oauth` claim could not be read from outside: `wrangler tail` redacts the JWT header. It needs a look from inside a Worker (below).

## To test before the build

Each needs one sign-in by the owner. A result that breaks an assumption changes the design before any code is written.

1. **The claim.** From inside a Worker on the same hostname, read the `oauth` claim for a token from the code exchange and for one from a refresh. Both must carry the redirect address. If a refreshed token doesn't, the fail-closed rule would lock out every mailman after 15 minutes, and the design moves to approach 3. **Checked 2026-12-10: both carry `oauth.client_id` and `oauth.client_redirect_uri`, on a path under `/mcp` and on one outside it.** The temporary Worker used for the check is deleted.
2. **Policy re-check.** With a test email: sign in, remove the email from the Allow policy, and confirm the next refresh fails.
3. **The page to the local machine.** That a browser lets the `https` sign-in page call the local listener (Chrome, Safari and Firefox differ on private-network calls). Where one doesn't, the page falls back to the copy line, so this decides polish, not whether it works.
4. **A long grant in practice.** A sign-in made after the one-year setting has to be seen refreshing past the old default before approach 3 is ruled out. It takes weeks and does not block the build.

## Testing

- Pure logic in `src/mailman.ts` with tests: folder name to slug (`boxBook`, `my_site`, `site.com`, a one-letter folder, `owner`), the authorization link, parsing a pasted address (wrong `state` refused, lapsed pending file refused), service token or sign-in, when to refresh, network error against `invalid_grant`, the `.mcp.json` merge, the env file's three values, the "sign-in ended" event text.
- Worker tests: the four caller classes; a mailman sign-in with its key gets the `mail` kind only across every tool (the cross-tool walk isolation already uses); a send with a partial box name names no box; another agent's key is refused; register works only without a key and only for its slug; `/settings` and the export refuse it; a claude.ai or localhost redirect is unaffected; a `/mailman-login/` path on another host is not a mailman sign-in; an `oauth` claim with no redirect is refused.
- The sign-in page: it renders the code only into the copy line, sets the two headers, and names the agent.
- A local round trip with a fake token endpoint: `login` returns at once with only the link, `--finish` writes the files with mode 600, and neither prints a token or key (the test greps the output). `login` run from another folder through `--prefix` writes `.mcp.json` into that folder, not the checkout.

## Left to the builder

- The port (fixed with a fallback, or random) and the lock mechanism.
- Whether `login` should offer to remove a now-unused service token from an env file. Default: leave it.
