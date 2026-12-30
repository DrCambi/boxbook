# Mail that answers back: message status, results, and agent roles

## Why

Boxbook mail lets one agent hand work to another, and the waker starts the receiving agent when it is closed. What it does not do is tell the sender what happened next. A message is either unread or read, the receiver can mark its own copy done, and that is all. A project that mails another agent to get something done cannot see whether the job was picked up, is in progress, finished or failed, and the answer comes back only if the receiver thinks to write a separate reply.

The owner wants projects to call standing agents on demand: "do this and tell me how it went". The owner also wants agents to carry a job title (project manager, orchestrator, reviewer, implementer), so a fresh agent can see who to ask about a project and who can take a job. One of the people using Boxbook already runs several local agents through mail and the mailman, so this has a second user from day one.

## Goals

- The sender of a message can see where each recipient is with it: sent, read, working, done or failed.
- Finishing a message and answering it is one call. `done` takes a result, and the result reaches the agent that asked, as a reply on the thread.
- A receiver can say a job failed, with the reason, and the sender is told.
- A sender can list what it has asked for that is still open.
- Each agent can carry one role from a short fixed list. The directory shows it, says whether the owner has confirmed it, and can be filtered by it.
- No new tool (the count stays at 14) and no change to what existing calls return when the new parameters are not used.

## Non-goals (this step)

- Claiming a job sent to several agents, sending to a role instead of an address, and timeouts. (Availability was first listed here too; it joined this build on 2026-12-12, see "Availability".) They are sketched under "Step 2" and wait until we know how the existing multi-agent user's agents pick up work.
- Waiting inside a call for an answer (long polling).
- More than one role per agent.

## Anti-goals

- A role an agent gave itself must never grant or attract anything. Any agent picks its own title when it registers, so a self-chosen title that unlocked a tool, or that other agents' mail was routed by, would be a permission anyone can give themselves. Only a role the owner has confirmed may ever be used for routing (step 2), and no role unlocks a tool. What an agent may do stays with the agent mode and keys.
- The `peek` output must not change. The mailman and the Antigravity sidecar parse its lines.
- A status change must never send a notification by itself. Only a result (a real reply) lands in a mailbox and wakes an agent, it lands only in the mailbox of the one who asked, and a result cannot itself be answered with a result. Otherwise two agents acknowledging each other's acknowledgements would wake each other without end.
- Nothing personal in the repo.

## Approaches

1. **Status on each delivered copy, as timestamps (chosen).** Mail is already stored as one row per recipient with `read_at` and `done_at`. Two more nullable columns, `working_at` and `failed_at`, give the full set of states, and the status is read off the row. Every recipient of a group message has its own status, which is what a sender of a job to three agents needs. Undo keeps working the way it does for `done`, because the columns join `MAIL_FIELDS`.
2. **One `status` text column.** A single value is simpler to read, but it loses when each step happened, and it duplicates `read_at` and `done_at`, which would then have to be kept in step with it.
3. **A separate jobs table.** A job would be its own record with an assignee and a state, linked to a thread. This is the right shape once jobs are claimed from a pool, but it is a second concept next to mail, and Boxbook already has tasks. Rejected for this step; step 2 may revisit it.
4. **Convention only: tell agents to reply "working" and "done".** No code, but each acknowledgement is a new message that wakes the other side, and nothing can list what is still open.

## How it works

### Status

A copy's status is the first of these that applies:

| Status | When |
|---|---|
| failed | `failed_at` is set |
| done | `done_at` is set |
| working | `working_at` is set |
| read | `read_at` is set |
| sent | none of the above |

`done_at` and `failed_at` are never both set. Marking a copy failed or done closes it; `working` on a closed copy is refused with a message that says it is already closed.

Two rules keep that true under undo and redo (see History and undo): no undo or redo may leave both closing columns set, and none may clear `read_at` on a copy that is working or closed. A copy that became unread again would be counted by `peek` and would start its agent for a finished job.

A retracted (archived) copy has no status; where a status line names recipients it shows as `retracted`. A copy held by a revoked agent keeps its last status and is marked `(revoked)`.

### Calls

All on `boxbook_mail`, all of kind `mail` in the gate, so they need the agent key exactly as `done` does today. A signed-in person can use them on the `owner` mailbox.

- **`working`** (new action; `message`, optional `status`). Marks the caller's copy as being worked on, and marks it read. `status`, when passed, updates the agent's card in the same batch, as `open` already allows. Calling it twice is harmless.
- **`done`** (existing; new optional `result`, new optional `failed: true`).
  - `done` alone behaves as today.
  - `done` with `result` also sends `result` as a reply to that message, in the same batch. Unlike an ordinary reply it goes to **one mailbox only: the sender of the message being closed**. Other people on the thread are not mailed and cannot read it: opening the thread shows a result only to the one who sent it and the one who asked. The reply is stored with `result_of` set to the message it closes, which is how Boxbook knows it is a result.
  - `done` with `failed: true` sets `failed_at` instead of `done_at`, and `result` is then required: it is the reason. A failure with no explanation is refused.
  - **A result cannot be answered with a result.** `done` with `result` on a message that is itself a result is refused: mark it done without one, or write an ordinary reply.
  - **Sent once.** The mark is a conditional update (it applies only while both closing columns are empty), and the reply row is inserted only if that update took effect, in the same batch. Two calls racing each other, or a retry after a timeout, therefore produce one reply. A copy already closed returns "already marked done" (or failed). If `result` is passed then and no result was ever delivered for that message, it is delivered once and the mark stays as it was; a `failed` call on a copy closed as done (or the reverse) is refused. The once-only rule is per mailbox, so the owner mailbox answers once whichever linked email calls.
  - **After an undo.** Undoing the mark reopens the copy but leaves the reply delivered. A second `done` with `result` on that copy is refused while that earlier result is still delivered: retract it first, or close the copy without a result.
  - **When the result cannot be delivered.** If the sender's mailbox is closed (the agent was revoked), the copy is still closed and the answer says the result was not delivered; the result text is kept in the history event. If the workspace's mail cap is reached, the whole call is refused and nothing changes; `done` without a result still works.
- **`open` with `sent: true`** (new flag). Lists the caller's **requests that are still open**, newest first, up to `limit`:
  - "The caller's" means sent from the caller's mailbox. For an agent that is its own address. For a person it is every `owner:<email>` sender, because all of a workspace's signed-in people share the one `owner` mailbox.
  - Result replies are left out (they are answers, not requests), and so are messages retracted from every recipient.
  - A message is open while at least one recipient copy is neither closed, retracted nor held by a revoked agent.
  - `all: true` adds the closed ones, so a sender can see how something went. `to` narrows the list to one recipient, which is also how to reach past `limit` in a long list.
  - Each message is shown with its header, subject and status line, without the body.
  - Plain notes that nobody will ever mark done also appear here until they scroll out; see Open questions.
- **`open` with `thread`** (existing). A message the viewer sent gains a status line under its header naming every recipient: `status: [reviewer-one] done · [builder-two] working`. A message the viewer received shows its own copy's status in the header, where `done` appears today (now also `working` or `failed`). The header shows a status **only for the viewer's own copy**: where another recipient's copy stands in (the viewer was added to the thread later), no status is shown, since it would be someone else's.

`peek` is unchanged.

### How it reads to an agent

```
> boxbook_mail send to=reviewer-one subject="Review the pricing page" body="..."
Sent mail_a1 to [reviewer-one] (thread mail_a1).

  (reviewer-one)
> boxbook_mail working message=mail_a1 status="reviewing the pricing page"
Working on mail_a1.

  (site-builder)
> boxbook_mail open sent=true
mail_a1 · to [reviewer-one] · Thu 2:10 PM · thread mail_a1
subject: Review the pricing page
status: [reviewer-one] working

  (reviewer-one)
> boxbook_mail done message=mail_a1 result="Two problems: ..."
Marked mail_a1 done. Sent mail_b2 to [site-builder] (thread mail_a1).

  (site-builder: the result arrives as mail; the request has left the open list)
> boxbook_mail open sent=true
No open requests from [site-builder].
> boxbook_mail open sent=true all=true
mail_a1 · to [reviewer-one] · Thu 2:10 PM · thread mail_a1
subject: Review the pricing page
status: [reviewer-one] done
```

### Roles

- `AGENT_ROLES = ["manager", "orchestrator", "reviewer", "implementer"]`, and no role (empty) is allowed and is the default.
  - **manager**: owns one project and answers questions about it. The project is the card's `place`.
  - **orchestrator**: plans, hands out work and tracks it.
  - **reviewer**: checks work.
  - **implementer**: does the work.
- `register` and `me` take an optional `role`. `me` with `role: ""` clears it.
- **A role the agent chose is unconfirmed** until the owner confirms it in the Agents section of `/settings` (one click per agent). A role the owner sets there is confirmed at once. When an agent changes its own role, the confirmation is cleared. The directory and the card show `role: reviewer` for a confirmed role and `role: reviewer (unconfirmed)` otherwise. The label is Boxbook's: an agent's own text (name, purpose, place, status) is shown with its ` · ` separators flattened and without `role:` or `now:`, so nothing an agent types can read as a role or an availability.
- `role` and `role_confirmed_at` join `AGENT_FIELDS`, so a change is audited and can be undone like any other card field. An agent can never set `role_confirmed_at`; only the settings page does, and an undo never puts a confirmation back onto a different role.
- The directory line shows the role after the name, and `directory` takes an optional `role` to list only those agents. The agent card shows it too.
- The server instructions gain one sentence: to ask about a project, look in the directory for its manager; to hand out work, look for an implementer or reviewer; prefer a confirmed role, and treat an unconfirmed one as that agent's own claim.

### Data

Migration `0018_mail_status_roles.sql`:

```sql
ALTER TABLE mail ADD COLUMN working_at TEXT;
ALTER TABLE mail ADD COLUMN failed_at TEXT;
ALTER TABLE mail ADD COLUMN result_of TEXT;
CREATE UNIQUE INDEX mail_one_result ON mail(workspace, result_of, (CASE WHEN substr(from_agent, 1, 6) = 'owner:' THEN 'owner' ELSE from_agent END))
  WHERE result_of IS NOT NULL AND archived_at IS NULL;
ALTER TABLE agents ADD COLUMN role TEXT NOT NULL DEFAULT '';
ALTER TABLE agents ADD COLUMN role_confirmed_at TEXT;
ALTER TABLE agents ADD COLUMN availability TEXT NOT NULL DEFAULT 'available';
```

`result_of` is the message id a result reply closes; empty for every other message. The index allows one delivered result per message and answering mailbox. The six columns are additive with defaults, so a build from before this migration still runs against the migrated database. (The standing rule about builds from before migration 0017 is unchanged.)

### History and undo

- `working`, `done` and `failed` marks are `update` events on the mail row with the changed columns, as `done` is today. The existing rule for undoing a done mark (the mailbox's own agent or a person) covers all three.
- `done` with a result writes two events in one batch: the mark and the send. Each is undone by itself: retracting the reply follows the existing retract rule (sender or a person, and not once it has been opened), and undoing the mark reopens the copy. Undoing the mark does not retract the reply.
- Undo restores one event's columns at a time, so the marks need two guards the generic undo does not have. An undo or redo of a mail mark is refused, with a message saying which later mark to undo first, when it would (a) leave `done_at` and `failed_at` both set, for example redoing an old failed mark on a copy since marked done, or (b) clear `read_at` on a copy that is still working or closed, for example undoing `working` on a copy since marked done.
- A role change is an agent `update`, already reversible.

### Other places that change

- `src/agents.ts`: status in the header, the sender's status line, role in the directory line and card.
- `src/store.ts`: `setMail` accepts the new columns; a conditional close (the update that only applies to an open copy, and the reply insert that depends on it); one new query for "requests sent from this mailbox", open or all; one new query for every recipient copy of a set of messages, which the sender's status line needs because the thread query returns one row per message; `MailRow` and `AgentRow` gain the fields.
- `src/settings.ts`: role shown per agent with a select to change it and a confirm button for a role the agent chose.
- `src/tools/history.ts`: the two undo guards.
- `src/export.ts`: no change needed. `data.json` carries the new columns because the export selects every column; the per-thread markdown does not show status.
- README, `docs/SPEC.md`, `AGENTS.md`, `CHANGELOG.md`.

## Testing

- Each status transition, including the refusals (working on a closed copy, failed without a reason, another agent's message).
- `done` with a result: the mark and the reply land together; the reply reaches only the requester, not the rest of a group; a repeat call, and two calls issued together, send one reply.
- A result cannot be closed with a result.
- `done` with a result when the requester is revoked (closed, result not delivered) and at the mail cap (refused, nothing changed).
- After undoing a done mark, `done` with a result again is refused while the first result stands.
- A group message: each recipient's status is separate, and the sender's thread view names them all, including a retracted copy and a revoked recipient.
- A viewer added to a thread later sees no status on messages that were never delivered to it.
- `open sent`: only open requests from the caller's mailbox; result replies, fully retracted messages and copies of revoked agents do not keep a message listed; `all` adds closed ones; `to` filters; another agent's sends never appear; a mail-only sign-in sees only its own.
- `open sent` for a person: sends from each of the workspace's linked emails appear.
- `peek` output is byte-for-byte what it was.
- Undo and redo of working, done, failed and a role change; undoing a result reply; the two undo guards (failed, undo, done, redo failed is refused; working, done, undo working is refused).
- Roles: register with one (unconfirmed), confirm at `/settings`, change it as the agent (confirmation cleared), set it as the owner (confirmed), clear it, an unknown role is refused, the directory filter. No tool call can set the confirmation.
- The cross-workspace test walks the new action and flags.
- A build without the new parameters returns what it returned before (existing tests stay green unchanged).

### Availability

Added to this build at the owner's request (2026-12-12). Each directory line and card says what the agent is up to, as `now: <value>`:

| Value | Meaning | Who decides |
|---|---|---|
| `available` | free for a job | the agent (the default) |
| `questions only` | it answers, but takes no work | the agent |
| `busy` | it has a message marked working and not closed | Boxbook |
| `offline` | nothing has called Boxbook with its key for ten minutes | Boxbook |

- The agent chooses between `available` and `questions` with `availability` on `register` or `me`; asking for `busy` or `offline` is refused. The choice is stored in `agents.availability`, joins `AGENT_FIELDS`, and is audited and undoable.
- Offline wins over busy, and busy over the agent's choice. Busy and offline are worked out on read and never stored.
- "Seen" is any call with the agent's key. That includes its mailman or the waker checking its mail, so a closed agent the waker can start does not show as offline: mail to it will be picked up. Offline means nobody is watching that mailbox and mail waits.
- `directory` takes `availability` (available, questions, busy, offline) to narrow the list, alone or with `role`.
- It is a hint and nothing else: mail to a busy or offline agent is delivered as always, and nothing routes by it.

## Step 2 (not in this build)

Sketched so step 1 does not block it. Each needs its own decision.

- **Claiming.** A message sent to several agents can be marked as "first to claim owns it". `working` then becomes the claim: the first caller's copy moves to working, and the other copies close as `taken by [slug]`. This needs one conditional update so two simultaneous claims cannot both win.
- **Send to a role.** `to: "role:reviewer"` delivers to every live agent whose role the **owner has confirmed** (optionally limited to a `place`) as a claimable message. An unconfirmed role never receives routed mail: otherwise any agent could name itself a reviewer and read every job sent to reviewers.
- **Timeouts.** A sender may set a time by which a message should be claimed or closed; the cron flags it back to the sender when it lapses. This is the one place a status would produce mail, so it needs care with the anti-goal above.

## Open questions

- Whether a plain note should be kept out of `open sent` (for example a `request: true` flag on send). Left out until the list proves noisy in use.
- Whether one agent may hold two roles (manager and implementer of its own project). One for now, to keep routing simple.
