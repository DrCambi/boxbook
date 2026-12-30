export type Entity = "box" | "contact" | "task" | "note" | "link" | "doc" | "business" | "workspace" | "playbook" | "agent" | "mail";

const PREFIX: Record<Entity, string> = {
  box: "box",
  contact: "con",
  task: "tsk",
  note: "not",
  link: "lnk",
  doc: "doc",
  business: "biz",
  workspace: "wsp",
  playbook: "pbk",
  agent: "agt",
  mail: "msg",
};

export const AGENT_KINDS = ["claude-code", "antigravity", "codex", "cowork", "duet", "hermes", "bot", "other"] as const;
/** Local agent runners the waker can start for a mailbox. */
export const RUNNERS = ["claude-code", "antigravity", "codex"] as const;
export type Runner = (typeof RUNNERS)[number];
/** Per-mailbox wake setting stored in D1 (`off` disables waking; any runner value means enabled). */
export const WAKE_RUNNERS = ["off", ...RUNNERS] as const;
export type WakeRunner = (typeof WAKE_RUNNERS)[number];
/** Which local runner wakes an agent of this `kind`. */
export const runnerForKind = (kind: string): Runner => kind === "codex" || kind === "antigravity" ? kind : "claude-code";
/** The agent columns history records and undo restores (the key hash and timestamps of use are not changes). */
export const AGENT_FIELDS = ["name", "kind", "purpose", "place", "status", "approved_at", "revoked_at", "wake_runner", "role", "role_confirmed_at", "availability", "expires_at"] as const;
/**
 * A temporary agent that ended by itself: its time has passed and nobody revoked it before that (closing
 * an expired agent sets `revoked_at` to its `expires_at`). Only such an agent's address is free again.
 */
export const agentExpired = (a: { expires_at: string | null; revoked_at: string | null }, now: string): boolean =>
  !!a.expires_at && a.expires_at <= now && (!a.revoked_at || a.revoked_at === a.expires_at);
/** An agent's job title; "" is none. A label only: it unlocks nothing. */
/** What an agent can say about itself (`available`, `questions`), then what Boxbook works out (`busy`, `offline`). */
export const AGENT_AVAILABILITY = ["available", "questions", "busy", "offline"] as const;
export type Availability = (typeof AGENT_AVAILABILITY)[number];
export const AGENT_ROLES = ["manager", "orchestrator", "reviewer", "implementer"] as const;

export function newId(entity: Entity): string {
  const raw = crypto.randomUUID().replace(/-/g, "");
  return `${PREFIX[entity]}_${raw.slice(0, 12)}`;
}

export function slugify(input: string): string {
  return input
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "item";
}

export const ROLES = ["customer", "vendor", "coworker", "partner", "lead", "other"] as const;

/** A signed-in member (an email from Access), never a bbk_ API token, even one labelled like an email. */
export const isMember = (user: string) => user.includes("@") && !user.startsWith("token:");

/** How emails are compared and stored: Unicode-normalized, trimmed, lowercase. */
export const normalizeEmail = (email: string) => email.normalize("NFKC").trim().toLowerCase();

/**
 * Text to find inside a column: ASCII-lowercased, to pair with `instr(lower(col), ?) > 0` in SQL (which
 * folds case like LIKE did). Not LIKE: D1 refuses LIKE patterns over 50 bytes, and instr needs no escaping.
 */
export const needle = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** A JSON object from a string, or the fallback when it's empty, invalid or not an object. */
export function jsonOr<T extends object>(json: string | null | undefined, fallback: T): T {
  try {
    const v: unknown = json ? JSON.parse(json) : null;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as T) : fallback;
  } catch {
    return fallback;
  }
}

/** Thrown for problems the agent can fix; the message is shown to the model verbatim. */
export class UserError extends Error {}

export interface BoxRow {
  id: string;
  slug: string;
  title: string;
  business: string | null;
  kind: string;
  status: string;
  priority: number;
  summary: string | null;
  next_step: string | null;
  due_at: string | null;
  body: string;
  address: string | null;
  price: number | null;
  price_label: string | null;
  commission_pct: number | null;
  commission_amount: number | null;
  close_date: string | null;
  system_kw: number | null;
  value_notes: string | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface ContactRow {
  id: string;
  slug: string;
  name: string;
  role: string;
  company: string | null;
  title: string | null;
  email: string | null;
  email_alt: string | null;
  phone_cell: string | null;
  phone_office: string | null;
  phone_other: string | null;
  address: string | null;
  website: string | null;
  preferred_contact: string | null;
  business: string | null;
  tags: string;
  summary: string | null;
  body: string;
  last_contact_at: string | null;
  followup_days: number | null;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface TaskRow {
  id: string;
  box_id: string | null;
  contact_id: string | null;
  title: string;
  status: string;
  due_at: string | null;
  remind_at: string | null;
  reminded_at: string | null;
  repeat: string | null;
  created_at: string;
  completed_at: string | null;
}

/** Columns an update can change, in display order. Undo restores only these. */
export const BOX_FIELDS = [
  "title",
  "business",
  "kind",
  "status",
  "priority",
  "summary",
  "next_step",
  "due_at",
  "body",
  "address",
  "price",
  "price_label",
  "commission_pct",
  "commission_amount",
  "close_date",
  "system_kw",
  "value_notes",
] as const;
export const CONTACT_FIELDS = [
  "name",
  "role",
  "company",
  "title",
  "email",
  "email_alt",
  "phone_cell",
  "phone_office",
  "phone_other",
  "address",
  "website",
  "preferred_contact",
  "business",
  "tags",
  "summary",
  "body",
  "followup_days",
] as const;
export const MAIL_FIELDS = ["read_at", "done_at", "working_at", "failed_at"] as const;
export const TASK_FIELDS = ["title", "box_id", "contact_id", "status", "due_at", "remind_at", "reminded_at", "completed_at", "repeat"] as const;
export const LINK_FIELDS = ["title", "summary", "checked_at", "archived_at"] as const;

/** Audit payload for an update: every changed column's old and new value, so undo can restore it. */
export function changes(fields: readonly string[], before: object, after: object) {
  const b = before as Record<string, unknown>;
  const a = after as Record<string, unknown>;
  const out = { v: 2 as const, before: {} as Record<string, unknown>, after: {} as Record<string, unknown> };
  for (const f of fields) {
    if ((b[f] ?? null) === (a[f] ?? null)) continue;
    out.before[f] = b[f] ?? null;
    out.after[f] = a[f] ?? null;
  }
  return out;
}
