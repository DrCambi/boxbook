/** How an agent is shown: pure text helpers, no SQL. */
import { KIND_LABELS } from "./client";
import { runnerForKind } from "./db";
import type { Availability } from "./db";
import type { AgentRow, MailRow } from "./store";
import { human } from "./format";

export const kindLabel = (kind: string) => KIND_LABELS[kind] ?? kind;

export const WAKE_LABELS: Record<string, string> = {
  off: "Off",
  codex: "Codex",
  "claude-code": "Claude Code",
  antigravity: "Antigravity (Gemini)",
};
export const runnerLabel = (runner: string) => WAKE_LABELS[runner] ?? runner;

/**
 * An agent's own text (name, purpose, place, status) as shown in a line. Its " · " can't stand in for the
 * field separator and it can't write the `role:` or `now:` label, so nothing an agent types reads as a role or an availability.
 */
const shownName = (text: string) =>
  text
    .replace(/\s*[·•∙‧・]\s*/g, " - ")
    .replace(/\b(role|now)(?:\s*[:：﹕∶꞉])+/gi, "$1");

/** Clean a harness name or owner nickname for Boxbook's header line: no line breaks, field dots, header labels, or parentheses. */
export const shownHarness = (text: string): string =>
  shownName(text.replace(/[\x00-\x1f\x7f]+/g, " "))
    .replace(/\b(via)(?:\s*[:：﹕∶꞉])+/gi, "$1")
    .replace(/[()（）﹙﹚]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Boxbook's `via ...` segment for a mail header (omitted for pre-0019 rows where all three columns are null). */
export function viaSegment(m: Pick<MailRow, "from_client" | "from_declared" | "from_app">, appLabels?: Record<string, string>): string {
  const app = m.from_app ? shownHarness(m.from_app) : "";
  const liveNick = app && appLabels && Object.hasOwn(appLabels, app) ? shownHarness(appLabels[app]) : "";
  const verified = liveNick || (m.from_client ? shownHarness(m.from_client) : "");
  const rawDeclared = m.from_declared ? shownHarness(m.from_declared) : "";
  const declared = rawDeclared && rawDeclared.toLowerCase() !== verified.toLowerCase() ? rawDeclared : "";

  if (app) {
    if (verified && declared) return `via ${verified} (app ${app}, says ${declared})`;
    if (verified) return `via ${verified} (app ${app})`;
    if (declared) return `via app ${app} (says ${declared})`;
    return `via app ${app}`;
  }
  if (verified && declared) return `via ${verified} (says ${declared})`;
  if (verified) return `via ${verified}`;
  if (declared) return `via (says ${declared})`;
  return "";
}

/** An agent's role as shown: `role: reviewer`, or `role: reviewer (unconfirmed)` until the owner confirms it at /settings; "" when it has none. */
export const roleLabel = (a: Pick<AgentRow, "role" | "role_confirmed_at">) => (a.role ? `role: ${a.role}${a.role_confirmed_at ? "" : " (unconfirmed)"}` : "");

/** An agent counts as offline when nothing has called Boxbook with its key (its own session, or a mailman or waker checking its mail) for this long. */
export const OFFLINE_AFTER_MS = 10 * 60_000;

export function isOnline(a: Pick<AgentRow, "last_seen_at" | "created_at">, now: Date): boolean {
  return now.getTime() - Date.parse(a.last_seen_at ?? a.created_at) <= OFFLINE_AFTER_MS;
}

/**
 * What an agent is up to, as shown: offline when it hasn't been seen lately, busy while it has a message
 * marked working, else its own choice (available, or questions: it answers but takes no work). A label
 * only: nothing routes or holds mail by it.
 */
export function availabilityOf(a: Pick<AgentRow, "slug" | "availability" | "last_seen_at" | "created_at">, working: ReadonlySet<string>, now: Date): Availability {
  if (!isOnline(a, now)) return "offline";
  if (working.has(a.slug)) return "busy";
  return a.availability === "questions" ? "questions" : "available";
}
export const availabilityLabel = (v: Availability) => `now: ${v === "questions" ? "questions only" : v}`;

/** One directory line: `[slug] name · role · kind · now · place · last checked <x> · <n> unread`, plus a pending marker. */
/** "expires Fri, Oct 2, 9:00 AM" for a temporary agent; nothing for one that never expires. */
export const expiryLabel = (a: Pick<AgentRow, "expires_at">, tz: string) => (a.expires_at ? `expires ${human(a.expires_at, tz)}` : "");

export function agentLine(a: AgentRow, unread: number, tz: string, now: Availability): string {
  const bits = [shownName(a.name), roleLabel(a), kindLabel(a.kind), availabilityLabel(now), expiryLabel(a, tz), shownName(a.place), `last checked ${a.last_checked_at ? human(a.last_checked_at, tz) : "never"}`, `${unread} unread`].filter(Boolean);
  return `- [${a.slug}] ${bits.join(" · ")}${a.approved_at ? "" : " (pending approval)"}`;
}

/** The agent's full card, one line. The trailing `wake` field reflects the owner's /settings toggle and the agent's kind. */
export function agentCard(a: AgentRow, tz: string, now: Availability): string {
  const wake = a.wake_runner === "off" ? "off" : runnerForKind(a.kind);
  const bits = [
    shownName(a.name),
    roleLabel(a),
    kindLabel(a.kind),
    availabilityLabel(now),
    expiryLabel(a, tz),
    shownName(a.purpose),
    shownName(a.place),
    shownName(a.status),
    `registered ${human(a.created_at, tz)}${a.created_by ? ` by ${a.created_by}` : ""}`,
    a.approved_at ? "approved" : "pending",
    `last checked ${a.last_checked_at ? human(a.last_checked_at, tz) : "never"}`,
    `last seen ${a.last_seen_at ? human(a.last_seen_at, tz) : "never"}`,
    `wake ${wake}`,
  ].filter(Boolean);
  return `[${a.slug}] ${bits.join(" · ")}`;
}

/** The mailbox an address names: `owner:<email>` (a person sending) is the `owner` mailbox. */
export const mailboxOf = (address: string) => (address.startsWith("owner:") ? "owner" : address);

/**
 * One `peek` line: `<message_id> · from <from> · <time> · thread <thread_id>`. The mailman parses
 * exactly this (after a first line `<n> unread`), so keep it as is.
 */
export function peekLine(m: MailRow | Pick<MailRow, "message_id" | "from_agent" | "created_at" | "thread_id">, tz: string): string {
  return `${m.message_id} · from ${m.from_agent} · ${human(m.created_at, tz)} · thread ${m.thread_id}`;
}

/** Where a recipient's copy stands: the first of failed, done, working, read that applies, else sent. */
export const mailStatus = (m: Pick<MailRow, "read_at" | "done_at" | "working_at" | "failed_at">): "failed" | "done" | "working" | "read" | "sent" =>
  m.failed_at ? "failed" : m.done_at ? "done" : m.working_at ? "working" : m.read_at ? "read" : "sent";

/** A sender's status line: `status: [a] done · [b] working`, a retracted copy as `retracted`, a revoked recipient marked `(revoked)`. */
export function statusLine(copies: MailRow[], revoked: Set<string>): string {
  return `status: ${copies.map((c) => `[${c.to_agent}] ${c.archived_at ? "retracted" : mailStatus(c)}${revoked.has(c.to_agent) ? " (revoked)" : ""}`).join(" · ")}`;
}

/** One request as `open sent` lists it: header, subject and status line, no body. */
export function sentLines(copies: MailRow[], revoked: Set<string>, tz: string): string {
  const m = copies[0];
  const to = copies.filter((c) => !c.archived_at).map((c) => `[${c.to_agent}]`).join(", ");
  return `${m.message_id} · to ${to} · ${human(m.created_at, tz)} · thread ${m.thread_id}\nsubject: ${m.subject}\n${statusLine(copies, revoked)}`;
}

/**
 * Messages as `open` shows them: a header (`<id> · from <from> (<kind>) · <time> · thread <id> · with
 * [others] · re: box [slug]`, plus the viewer's own copy's status once it is working, done or failed), the subject, for a message
 * the viewer sent a status line naming every recipient (`copies`), then the body fenced in
 * `<mail id="<id>" from="<from>">` ... `</mail>`, a blank line. The header lines are Boxbook's; the
 * fence holds the sender's own text, with any `</mail` inside it neutralised so it can't close the
 * fence early. Subjects can't hold line breaks, so they can't fake a header line either.
 * `with` names the thread's other participants: not the viewer, not the sender. `kinds` maps a
 * sender address to its label.
 */
export function mailLines(
  rows: MailRow[],
  o: { viewer: string; participants: Record<string, string[]>; kinds: Record<string, string>; tz: string; copies?: Record<string, MailRow[]>; revoked?: Set<string>; appLabels?: Record<string, string> },
): string {
  return rows
    .map((m) => {
      const from = mailboxOf(m.from_agent);
      const others = (o.participants[m.thread_id] ?? []).filter((p) => p !== o.viewer && p !== from);
      const header = [
        m.message_id,
        `from ${m.from_agent} (${from === "owner" ? "owner" : (o.kinds[m.from_agent] ?? "agent")})`,
        viaSegment(m, o.appLabels),
        human(m.created_at, o.tz),
        `thread ${m.thread_id}`,
        others.length ? `with ${others.map((p) => `[${p}]`).join(", ")}` : "",
        m.box ? `re: box [${m.box}]` : "",
        // Only the viewer's own copy: another recipient's copy standing in would show someone else's status.
        m.to_agent === o.viewer && ["working", "done", "failed"].includes(mailStatus(m)) ? mailStatus(m) : "",
      ].filter(Boolean);
      const copies = from === o.viewer ? o.copies?.[m.message_id] : undefined;
      const status = copies?.length ? `\n${statusLine(copies, o.revoked ?? new Set())}` : "";
      const body = m.body.replace(/<\/(mail)/gi, "<\\/$1");
      return `${header.join(" · ")}\nsubject: ${m.subject}${status}\n<mail id="${m.message_id}" from="${m.from_agent}">\n${body}\n</mail>\n`;
    })
    .join("\n")
    .trimEnd();
}
