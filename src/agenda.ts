import { type BoxRow, type TaskRow, jsonOr } from "./db";
import type { Env } from "./env";
import { expectedCommission, isRatePriced, localDate, money, zonedToUtc } from "./format";
import type { Store, TaskWithRefs } from "./store";

/**
 * Due-date bucketing shared by boxbook_agenda, boxbook_overview and the morning digest, all in
 * the workspace's timezone. Rows come from the Store; this file only decides what they mean.
 */

export type { TaskWithRefs };

/** The last instant of the owner's local calendar day `days` days from now. */
export function endOfLocalDay(now: Date, days: number, tz: string): Date {
  const last = localDate(new Date(now.getTime() + days * 86_400_000), tz);
  const next = new Date(Date.parse(`${last}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return new Date(zonedToUtc(`${next}T00:00:00`, tz).getTime() - 1);
}

/** Open tasks that are overdue, due today, or due in the next `days` local days. */
export async function dueBuckets(store: Store, tz: string, now: Date, days: number, business?: string) {
  const horizon = new Date(now.getTime() + (days + 1) * 86_400_000).toISOString();
  const rows = await store.dueTasks(horizon, business);
  const today = localDate(now, tz);
  const lastDay = localDate(new Date(now.getTime() + days * 86_400_000), tz);
  const overdue: TaskWithRefs[] = [];
  const dueToday: TaskWithRefs[] = [];
  const upcoming: TaskWithRefs[] = [];
  for (const t of rows) {
    const d = localDate(new Date(t.due_at!), tz);
    if (d < today || (d === today && new Date(t.due_at!) < now && !isMorningDefault(t.due_at!, tz))) overdue.push(t);
    else if (d === today) dueToday.push(t);
    else if (d <= lastDay) upcoming.push(t);
  }
  return { overdue, today: dueToday, upcoming };
}

/**
 * One line per business: open deal/listing boxes (and any box with a price), the total price and
 * the expected commission. Rate-priced boxes ("PPA rate") are counted but not totaled.
 */
export async function pipelineSummary(store: Store, business?: string): Promise<string[]> {
  const rows = await store.pipelineRows(business);
  const groups = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = r.business ?? "(no business)";
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups].map(([biz, boxes]) => {
    let total = 0;
    let commission = 0;
    let unpriced = 0;
    let rated = 0;
    for (const b of boxes) {
      if (b.price === null) unpriced++;
      else if (isRatePriced(b)) rated++;
      else total += b.price;
      commission += expectedCommission(b) ?? 0; // null for a rate x pct; an explicit amount always counts
    }
    const money_ = [total && money(total), commission && `${money(commission)} expected commission`].filter(Boolean);
    const notes = [unpriced && `${unpriced} without a price`, rated && `${rated} priced by rate, not totaled`].filter(Boolean);
    return `- ${biz}: ${boxes.length} in pipeline${money_.map((m) => ` · ${m}`).join("")}${notes.length ? ` (${notes.join(", ")})` : ""}`;
  });
}

export const FOCUS_MAX = 8;

/**
 * Boxes that need attention: the box or one of its open tasks is overdue or due within 7 days,
 * it's high priority, it's waiting, or it was touched in the last 48 hours. Most urgent first.
 */
export async function focusBoxes(store: Store, now: Date, business?: string): Promise<{ boxes: BoxRow[]; active: number }> {
  const rows = await store.activeBoxes(business);
  const horizon = new Date(now.getTime() + 7 * 86_400_000).toISOString();
  const recent = new Date(now.getTime() - 2 * 86_400_000).toISOString();
  const scored = rows
    .map((b) => {
      const dates = [b.due_at, b.task_due].filter((d): d is string => !!d).sort();
      return { b, soon: dates[0] && dates[0] <= horizon ? dates[0] : null };
    })
    .filter(({ b, soon }) => soon || b.priority === 1 || b.status === "waiting" || b.updated_at >= recent)
    .sort(
      (x, y) =>
        (x.soon ? 0 : 1) - (y.soon ? 0 : 1) ||
        (x.soon ?? "").localeCompare(y.soon ?? "") ||
        x.b.priority - y.b.priority ||
        (x.b.status === "waiting" ? 0 : 1) - (y.b.status === "waiting" ? 0 : 1) ||
        y.b.updated_at.localeCompare(x.b.updated_at),
    );
  return { boxes: scored.slice(0, FOCUS_MAX).map(({ b }) => b), active: rows.length };
}

export const UNDATED_MAX = 10;
const STALE_MS = 14 * 86_400_000;

/** Open tasks with no due date, oldest first, so they don't get lost. */
export function undatedTasks(store: Store, business?: string): Promise<TaskWithRefs[]> {
  return store.undatedTasks(business);
}

/** Undated and open for more than 14 days. */
export function isStale(t: TaskRow, now: Date): boolean {
  return !t.due_at && now.getTime() - new Date(t.created_at).getTime() > STALE_MS;
}

/** Active boxes with a deadline on or before `until` (overdue deadlines included). */
export function boxDeadlines(store: Store, until: Date, business?: string): Promise<BoxRow[]> {
  return store.boxDeadlines(until.toISOString(), business);
}

const BUILTIN_FOLLOWUP: Record<string, number> = { customer: 10, lead: 10, partner: 21 };

/** Follow-up window in days by role, from FOLLOWUP_DEFAULTS (JSON). A missing role or 0 means no nudge. */
export function followupDefaults(env: Pick<Env, "FOLLOWUP_DEFAULTS">): Record<string, number> {
  return jsonOr(env.FOLLOWUP_DEFAULTS, BUILTIN_FOLLOWUP);
}

export interface QuietContact {
  slug: string;
  name: string;
  box_title: string | null;
  days: number;
  never_logged: boolean;
}

/**
 * Contacts you haven't logged anything with for longer than their window (followup_days, else the
 * role default). Only contacts on an active box, or customers and leads, are nudged. Oldest first.
 */
export async function goneQuiet(store: Store, env: Pick<Env, "FOLLOWUP_DEFAULTS">, now: Date, business?: string): Promise<QuietContact[]> {
  const defaults = followupDefaults(env);
  const out: QuietContact[] = [];
  for (const c of await store.quietCandidates(business)) {
    const window = c.followup_days ?? defaults[c.role] ?? 0;
    if (!(window > 0)) continue;
    if (!c.box_title && c.role !== "customer" && c.role !== "lead") continue;
    const days = Math.floor((now.getTime() - new Date(c.last_contact_at ?? c.created_at).getTime()) / 86_400_000);
    if (days < window) continue;
    out.push({ slug: c.slug, name: c.name, box_title: c.box_title, days, never_logged: !c.last_contact_at });
  }
  return out.sort((a, b) => b.days - a.days);
}

/** "Gwen Buyer (18 Elm St listing) · 12 days" */
export function quietLine(q: QuietContact): string {
  return `${q.name}${q.box_title ? ` (${q.box_title})` : ""} · ${q.days} ${q.days === 1 ? "day" : "days"}${q.never_logged ? " (nothing logged yet)" : ""}`;
}

export const QUIET_MAX = 5;

/** A bare date is stored as 9:00 AM local; don't call it overdue at 9:01 the same day. */
function isMorningDefault(iso: string, tz: string): boolean {
  const hm = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
  return hm === "09:00";
}
