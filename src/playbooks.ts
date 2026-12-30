/**
 * Playbooks: reusable instructions the owner writes for agents. Triggers never send anything: when
 * one fires it creates a "Run playbook" task on the box (with a reminder, so it shows in the digest),
 * once per playbook + box + event + value (the playbook_fires key; see Store.fireStatements).
 *
 * Triggers:
 *   {on: "status", to: "active", kind?: "listing"}   the box's status changes to `to` (or it's created with it)
 *   {on: "attached"}                                  the box gets this playbook attached
 *   {on: "number", field: "price"}                    a deal number changes to a new value
 *   {on: "quiet", days: 14, status: "active"}        no notes for `days` days while the status is `status` (cron)
 * A playbook with a business only fires for boxes of that business (attaching it explicitly always counts).
 */
import { z } from "zod";
import { type BoxRow, ROLES, newId } from "./db";
import { localDate, localHour, zonedToUtc } from "./format";
import type { Store } from "./store";

export const DEAL_FIELDS = ["price", "price_label", "commission_pct", "commission_amount", "close_date", "system_kw"] as const;

export const TriggerSchema = z.discriminatedUnion("on", [
  z.object({ on: z.literal("status"), to: z.string().min(1).max(40), kind: z.string().max(40).optional() }),
  z.object({ on: z.literal("attached") }),
  z.object({ on: z.literal("number"), field: z.enum(DEAL_FIELDS) }),
  z.object({ on: z.literal("quiet"), days: z.number().int().min(1).max(365), status: z.string().min(1).max(40) }),
]);
export type Trigger = z.infer<typeof TriggerSchema>;

export const AudienceSchema = z.object({
  role: z.enum(ROLES).optional(),
  tags: z.array(z.string().min(1).max(40)).max(10).optional().describe("All of these tags"),
  business: z.string().max(60).optional(),
  relation: z.string().max(40).optional().describe("Their relation on some live box, e.g. buyer"),
});
export type Audience = z.infer<typeof AudienceSchema>;

export interface PlaybookRow {
  id: string;
  slug: string;
  title: string;
  business: string | null;
  when_text: string;
  steps: string;
  audience: string | null; // JSON Audience
  template: string | null;
  triggers: string; // JSON Trigger[]
  enabled: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

/** Columns an update can change; undo restores only these. */
export const PLAYBOOK_FIELDS = ["title", "business", "when_text", "steps", "audience", "template", "triggers", "enabled"] as const;

export function parseTriggers(json: string): Trigger[] {
  try {
    return z.array(TriggerSchema).parse(JSON.parse(json));
  } catch {
    return [];
  }
}

export function parseAudience(json: string | null): Audience | null {
  if (!json) return null;
  try {
    return AudienceSchema.parse(JSON.parse(json));
  } catch {
    return null;
  }
}

export interface Fire {
  playbook: PlaybookRow;
  event: "status" | "attached" | "number" | "quiet";
  value: string;
  why: string;
}

const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);

/**
 * What a box write fires: `before` is null for a new box, `attached` the ids of playbooks attached
 * in this write. At most one fire per playbook per write (its first matching trigger).
 */
export function firesForBoxWrite(playbooks: PlaybookRow[], before: BoxRow | null, after: BoxRow, attached: string[]): Fire[] {
  const out: Fire[] = [];
  for (const pb of playbooks) {
    if (!pb.enabled || pb.archived_at) continue;
    const inBusiness = !pb.business || pb.business === after.business;
    for (const t of parseTriggers(pb.triggers)) {
      let fire: Fire | null = null;
      if (t.on === "attached" && attached.includes(pb.id)) fire = { playbook: pb, event: "attached", value: "", why: "attached" };
      else if (t.on === "status" && inBusiness && after.status === t.to && before?.status !== t.to && (!t.kind || t.kind === after.kind)) {
        fire = { playbook: pb, event: "status", value: t.to, why: `status ${before ? `${before.status} → ` : ""}${t.to}` };
      } else if (t.on === "number" && inBusiness && after[t.field] !== null && !same(before?.[t.field], after[t.field])) {
        fire = { playbook: pb, event: "number", value: `${t.field}=${after[t.field]}`, why: `${t.field} → ${after[t.field]}` };
      }
      if (fire) {
        out.push(fire);
        break;
      }
    }
  }
  return out;
}

/** When a fired task reminds: now during the day, else 9:00 AM local (no 3 AM pings from the cron). */
export function remindTime(now: Date, tz: string): string {
  const hour = localHour(now, tz);
  if (hour >= 8 && hour < 20) return now.toISOString();
  const day = hour >= 20 ? localDate(new Date(now.getTime() + 12 * 3_600_000), tz) : localDate(now, tz);
  return zonedToUtc(`${day}T09:00:00`, tz).toISOString();
}

export const fireTaskTitle = (pb: Pick<PlaybookRow, "title">, box: Pick<BoxRow, "title">) => `Run playbook "${pb.title}" on ${box.title}`;

/**
 * The statements for some fires on a box (put them in the same batch as the change that caused them),
 * and for each fire the index of its task insert within them: that statement changed a row only if
 * the fire was new.
 */
export function fireStatements(store: Store, fires: Fire[], box: Pick<BoxRow, "id" | "slug" | "title">, tz: string) {
  const now = store.who.now();
  const stmts: D1PreparedStatement[] = [];
  const fired: Array<{ fire: Fire; taskId: string; index: number }> = [];
  for (const fire of fires) {
    const taskId = newId("task");
    fired.push({ fire, taskId, index: stmts.length });
    stmts.push(
      ...store.fireStatements({
        playbookId: fire.playbook.id,
        boxId: box.id,
        event: fire.event,
        value: fire.value,
        taskId,
        title: fireTaskTitle(fire.playbook, box),
        dueAt: now.toISOString(),
        remindAt: remindTime(now, tz),
        data: { box: box.slug, box_id: box.id, event: fire.event, value: fire.value, why: fire.why, task: taskId },
      }),
    );
  }
  return { stmts, fired };
}

/** The cron's check for quiet triggers in one workspace; returns how many fired. */
export async function fireQuietPlaybooks(store: Store, tz: string): Promise<number> {
  const now = store.who.now();
  let count = 0;
  for (const pb of await store.playbooks()) {
    for (const t of parseTriggers(pb.triggers)) {
      if (t.on !== "quiet") continue;
      const before = new Date(now.getTime() - t.days * 86_400_000).toISOString();
      for (const box of await store.quietBoxes(t.status, before, pb.id, pb.business)) {
        const fire: Fire = { playbook: pb, event: "quiet", value: `${t.status}@${box.last_activity}`, why: `no notes for ${t.days}+ days while ${t.status}` };
        const { stmts, fired } = fireStatements(store, [fire], box, tz);
        const results = await store.batch(stmts);
        count += fired.filter((f) => results[f.index]?.meta.changes).length;
      }
    }
  }
  return count;
}

/** Audience as one readable line: "role lead · business realty · tags buyer · relation buyer". */
export function audienceLine(a: Audience | null): string {
  if (!a) return "";
  return [a.role && `role ${a.role}`, a.business && `business ${a.business}`, a.tags?.length && `tags ${a.tags.join(", ")}`, a.relation && `relation ${a.relation}`].filter(Boolean).join(" · ");
}

export function triggerLine(t: Trigger): string {
  switch (t.on) {
    case "status":
      return `status changes to ${t.to}${t.kind ? ` (kind ${t.kind})` : ""}`;
    case "attached":
      return "attached to a box";
    case "number":
      return `${t.field} changes`;
    case "quiet":
      return `no notes for ${t.days} days while ${t.status}`;
  }
}
