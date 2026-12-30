import { QUIET_MAX, UNDATED_MAX, boxDeadlines, endOfLocalDay, dueBuckets, goneQuiet, isStale, quietLine, undatedTasks, type TaskWithRefs } from "./agenda";
import type { Env } from "./env";
import { localDate, localHour } from "./format";
import { notify, reminderChannels, scrub, tokenWarnings } from "./reminders";
import type { Channels } from "./secrets";
import type { Store, Workspace } from "./store";

type Fetch = typeof fetch;
export type DigestResult = "disabled" | "no-channel" | "before-hour" | "already-sent" | "sent" | "partial" | "failed";

const PER_SECTION = 8;

/**
 * Called by the 5-minute cron after the workspace's reminder sweep. Cron is UTC, so the hour is
 * checked on the workspace's clock every run, which also handles DST. The local date is claimed in
 * meta.last_digest_date before sending, so overlapping runs can't double-send; a failed send
 * releases the claim and the next run retries.
 */
export async function maybeSendDigest(store: Store, ws: Workspace, env: Pick<Env, "FOLLOWUP_DEFAULTS">, channels: Channels, now = new Date(), send: Fetch = fetch): Promise<DigestResult> {
  if (!ws.digest_enabled) return "disabled";
  if (!reminderChannels(channels).length) return "no-channel";
  const tz = ws.timezone;
  if (localHour(now, tz) < ws.digest_hour) return "before-hour";

  const today = localDate(now, tz);
  const prev = await store.meta("last_digest_date");
  if (!(await store.claimMeta("last_digest_date", today))) return "already-sent";

  try {
    const result = await notify(channels, "Boxbook: today", await buildDigest(store, tz, env, now), send);
    if (result.failed.length) {
      const failures = scrub(channels, result.failed.map(({ channel, error }) => `${channel}: ${error}`).join("; "));
      console.error("digest channel delivery failed", store.ws, failures);
      if (!result.delivered.length) {
        await store.releaseMeta("last_digest_date", today, prev);
        return "failed";
      }
      return "partial";
    }
    return "sent";
  } catch (err) {
    console.error("digest send failed", store.ws, scrub(channels, err instanceof Error ? err.message : String(err)));
    await store.releaseMeta("last_digest_date", today, prev);
    return "failed";
  }
}

/** Short, phone-friendly text: overdue, today, the next 3 days, box deadlines this week, waiting count, expiring tokens. */
export async function buildDigest(store: Store, tz: string, env: Pick<Env, "FOLLOWUP_DEFAULTS">, now: Date): Promise<string> {
  const { overdue, today, upcoming } = await dueBuckets(store, tz, now, 3);
  const deadlines = await boxDeadlines(store, endOfLocalDay(now, 7, tz));
  const quiet = await goneQuiet(store, env, now);
  const undated = await undatedTasks(store);
  const tokens = await tokenWarnings(store, tz);
  const nothingDue = !overdue.length && !today.length && !upcoming.length && !deadlines.length;
  if (nothingDue && !quiet.length && !undated.length && !tokens.length) return "Nothing due today.";

  const day = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric" }).format(new Date(iso));
  const time = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(new Date(iso));
  const line = (t: TaskWithRefs, when: string) => `- ${t.title} · ${when}${t.box_slug ? ` · ${t.box_slug}` : ""}`;
  // Gone quiet shows its total in the header only (more = false), per the spec.
  const section = (title: string, lines: string[], max = PER_SECTION, more = true) =>
    lines.length ? [`${title} (${lines.length})`, ...lines.slice(0, max), ...(more && lines.length > max ? [`+${lines.length - max} more`] : [])] : [];

  const out = [`Boxbook · ${day(now.toISOString())}`];
  if (nothingDue) out.push("Nothing due today.");
  out.push(...section("Overdue", overdue.map((t) => line(t, day(t.due_at!)))));
  out.push(...section("Today", today.map((t) => line(t, time(t.due_at!)))));
  out.push(...section("Next 3 days", upcoming.map((t) => line(t, day(t.due_at!)))));
  out.push(...section("Box deadlines this week", deadlines.map((b) => `- ${b.title} · ${day(b.due_at!)}`)));
  out.push(...section("No date", undated.map((t) => `- ${t.title}${t.box_slug ? ` · ${t.box_slug}` : ""}${isStale(t, now) ? " (stale)" : ""}`), UNDATED_MAX));
  out.push(...section("Gone quiet", quiet.map((q) => `- ${quietLine(q)}`), QUIET_MAX, false));
  const waiting = await store.waitingBoxCount();
  if (waiting) out.push(`Waiting: ${waiting} ${waiting === 1 ? "box" : "boxes"}`);
  out.push(...tokens);
  return out.join("\n");
}
