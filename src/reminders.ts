import { human } from "./format";
import type { Channels } from "./secrets";
import type { Store } from "./store";

type Fetch = typeof fetch;

/** Tokens expiring within this many days are flagged in the overview and the digest. */
export const TOKEN_WARN_DAYS = 14;

/**
 * Cron sweep for one workspace. Cron is UTC, never retries, and never alerts, so:
 *  - it selects everything with remind_at <= now (catches up on missed runs),
 *  - it claims each row before sending (reminded_at set only if still NULL),
 *  - on send failure it releases the claim so the next run tries again,
 *  - it records the outcome in meta.last_reminder_sweep so boxbook_overview can warn.
 */
export async function sweepReminders(store: Store, channels: Channels, tz: string, now = new Date(), send: Fetch = fetch): Promise<{ sent: number; failed: number }> {
  const nowIso = now.toISOString();
  let sent = 0;
  let failed = 0;
  let partial = 0;
  const errors = new Set<string>();
  for (const r of await store.dueReminders(nowIso)) {
    if (!(await store.claimReminder(r.id, r.remind_at, nowIso))) continue; // changed or claimed since selection
    const context = [r.box_title, r.contact_name].filter(Boolean).join(" · ");
    const text = `Reminder: ${r.title}${context ? `\n${context}` : ""}${r.due_at ? `\nDue ${human(r.due_at, tz)}` : ""}`;
    try {
      const result = await notify(channels, `Boxbook: ${r.title}`, text, send);
      if (result.failed.length) {
        const failures = result.failed.map((failure) => `${failure.channel}: ${scrub(channels, failure.error)}`);
        failures.forEach((failure) => errors.add(failure));
        console.error("reminder channel delivery failed", store.ws, r.id, scrub(channels, failures.join("; ")));
      }
      if (!result.delivered.length) {
        await store.releaseReminder(r.id, r.remind_at, nowIso);
        failed++;
        continue;
      }
      sent++;
      if (result.failed.length) partial++;
    } catch (err) {
      const error = scrub(channels, err instanceof Error ? err.message : String(err));
      errors.add(error);
      console.error("reminder send failed", store.ws, r.id, error);
      await store.releaseReminder(r.id, r.remind_at, nowIso);
      failed++;
    }
  }
  const error = errors.size ? scrub(channels, [...errors].join("; ")) : undefined;
  await store.setMeta("last_reminder_sweep", JSON.stringify({ at: nowIso, sent, failed, partial, ...(error ? { error } : {}) }));
  return { sent, failed };
}

export type ReminderChannel = "telegram" | "email" | "discord" | "sms";

const DISCORD_HOSTS = new Set(["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"]);
const DISCORD_WEBHOOK_PATH = /^\/api\/webhooks\/\d+\/[A-Za-z0-9._-]+$/;
const TWILIO_SID = /^AC[a-fA-F0-9]{32}$/;
const GSM_EXTENSION_FALLBACK: Record<string, string> = { "[": "(", "]": ")", "{": "(", "}": ")", "\\": "/", "^": "-", "~": "-", "|": "/" };

/** Valid HTTPS Discord webhook URL (prevents SSRF to arbitrary hosts). */
export function validDiscordWebhook(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !u.username && !u.password && DISCORD_HOSTS.has(u.hostname) && DISCORD_WEBHOOK_PATH.test(u.pathname);
  } catch {
    return false;
  }
}

/** Valid Twilio Account SID ("AC" + 32 hex chars; prevents path injection in the Twilio API URL). */
export function validTwilioSid(sid: string): boolean {
  return TWILIO_SID.test(sid);
}

/** A phone number as Twilio wants it: "+" then the country code and number, digits only (E.164). */
export function validE164(phone: string): boolean {
  return /^\+[1-9]\d{6,14}$/.test(phone);
}

/** Cut text to at most `max` UTF-16 units, ending in "…", without leaving half an emoji (a lone surrogate). */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let head = text.slice(0, max - 1);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return `${head}…`;
}

function smsText(text: string): string {
  const ascii = Array.from(text
    .replaceAll("…", "...")
    .replaceAll("·", "-")
    .replace(/[–—]/g, "-")
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .normalize("NFKD")
    .replace(/\p{M}/gu, ""))
    .map((char) => {
      if (/[^\x20-\x7e\n\r]/.test(char)) return "?";
      return GSM_EXTENSION_FALLBACK[char] ?? char;
    })
    .join("");
  return ascii.length <= 450 ? ascii : `${ascii.slice(0, 447)}...`;
}

/** Reminder channels with complete settings. Works on setting names too (values not needed). */
export function reminderChannels(channels: Channels | readonly string[]): ReminderChannel[] {
  const has = (n: string) => (Array.isArray(channels) ? channels.includes(n) : !!(channels as Record<string, unknown>)[n]);
  const out: ReminderChannel[] = [];
  if (has("telegram_bot_token") && has("telegram_chat_id")) out.push("telegram");
  if (has("resend_api_key") && has("reminder_email_to") && has("reminder_email_from")) out.push("email");
  if (has("discord_webhook_url")) out.push("discord");
  if (has("twilio_account_sid") && has("twilio_auth_token") && has("twilio_from") && has("twilio_to")) out.push("sms");
  return out;
}

export type NotificationResult = {
  delivered: ReminderChannel[];
  failed: Array<{ channel: ReminderChannel; error: string }>;
};

/** Send through every configured channel and return each channel's outcome. */
export async function notify(channels: Channels, subject: string, text: string, send: Fetch = fetch): Promise<NotificationResult> {
  const ready = reminderChannels(channels);
  if (!ready.length) throw new Error("No reminder channel configured for this workspace (set one at /settings).");
  const attempts = ready.map((ch) => {
    switch (ch) {
      case "telegram":
        return sendTelegram(channels, text, send);
      case "email":
        return sendResend(channels, subject, text, send);
      case "discord":
        return sendDiscord(channels, text, send);
      case "sms":
        return sendTwilio(channels, text, send);
    }
  });
  const results = await Promise.allSettled(attempts);
  return {
    delivered: ready.filter((_, i) => results[i].status === "fulfilled"),
    failed: ready.flatMap((channel, i) => {
      const result = results[i];
      if (result.status === "fulfilled") return [];
      const reason = result.reason;
      return [{ channel, error: reason instanceof Error ? reason.message : String(reason) }];
    }),
  };
}

/**
 * Lines for boxbook_overview when reminders won't reach the owner: reminders set with no
 * channel configured, or the last sweep failed to send. Empty when all is well.
 */
export async function reminderWarnings(store: Store, tz: string, publicUrl: string): Promise<string[]> {
  if (!reminderChannels(await store.secretNames()).length) {
    const n = await store.pendingReminderCount();
    if (!n) return [];
    return [
      `Warning: ${n} open ${n === 1 ? "task has a reminder" : "tasks have reminders"} set, but no reminder channel is configured for this workspace, so ${n === 1 ? "it" : "they"} won't reach the owner. The owner connects Telegram, email, Discord or SMS at ${publicUrl}/settings; never ask for the credentials in chat.`,
    ];
  }
  const meta = await store.meta("last_reminder_sweep");
  if (!meta) return [];
  const last = JSON.parse(meta) as { at: string; failed: number; partial?: number; error?: string };
  if (!last.failed && !last.partial) return [];
  const completeFailures = last.failed
    ? `failed to send ${last.failed} ${last.failed === 1 ? "reminder" : "reminders"} completely`
    : "";
  const partialFailures = last.partial
    ? `partially delivered ${last.partial} ${last.partial === 1 ? "reminder" : "reminders"} to some channels`
    : "";
  return [
    `Warning: the last reminder sweep (${human(last.at, tz)}) ${[completeFailures, partialFailures].filter(Boolean).join(" and ")}${last.error ? `: ${last.error}` : ""}.${last.failed ? " Fully failed reminders retry every 5 minutes." : ""}`,
  ];
}

/** API tokens (Hermes, the smoke test...) that stop working within TOKEN_WARN_DAYS days. */
export async function tokenWarnings(store: Store, tz: string): Promise<string[]> {
  const now = store.who.now().getTime();
  return (await store.expiringTokens(TOKEN_WARN_DAYS)).map((t) => {
    const days = Math.ceil((new Date(t.expires_at).getTime() - now) / 86_400_000);
    return `Warning: API token "${t.label}" expires ${human(t.expires_at, tz)} (in ${days} ${days === 1 ? "day" : "days"}). Replace it with npm run admin -- token create.`;
  });
}

/** Keep secrets out of stored and logged errors (the Telegram token, Discord webhook and Twilio Account SID are part of their URLs). */
export function scrub(channels: Channels, msg: string): string {
  let out = msg;
  const secrets: Array<string | undefined> = [
    channels.telegram_bot_token,
    channels.resend_api_key,
    channels.discord_webhook_url,
    channels.twilio_auth_token,
    channels.twilio_account_sid,
  ];
  if (channels.discord_webhook_url) {
    const token = channels.discord_webhook_url.split(/[?#]/, 1)[0]!.split("/").pop();
    if (token) secrets.push(token);
  }
  for (const secret of secrets) if (secret) out = out.replaceAll(secret, "***");
  return out.length > 200 ? `${out.slice(0, 199)}…` : out;
}

async function sendTelegram(c: Channels, text: string, send: Fetch): Promise<void> {
  const res = await send(`https://api.telegram.org/bot${c.telegram_bot_token}/sendMessage`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: c.telegram_chat_id, text, disable_web_page_preview: true }),
  });
  if (!res.ok) throw new Error(`telegram ${res.status}: ${await res.text()}`);
}

async function sendResend(c: Channels, subject: string, text: string, send: Fetch): Promise<void> {
  const res = await send("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${c.resend_api_key}`, "content-type": "application/json" },
    body: JSON.stringify({ from: c.reminder_email_from, to: [c.reminder_email_to], subject, text }),
  });
  if (!res.ok) throw new Error(`resend ${res.status}: ${await res.text()}`);
}

async function sendDiscord(c: Channels, text: string, send: Fetch): Promise<void> {
  const url = c.discord_webhook_url!;
  if (!validDiscordWebhook(url)) throw new Error("discord: invalid webhook URL");
  const content = clip(text, 2000);
  const res = await send(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // Titles and names often come from third-party email: never let them ping @everyone, a role or a user.
    body: JSON.stringify({ content, allowed_mentions: { parse: [] } }),
  });
  if (!res.ok) throw new Error(`discord ${res.status}: ${await res.text()}`);
}

async function sendTwilio(c: Channels, text: string, send: Fetch): Promise<void> {
  const sid = c.twilio_account_sid!;
  if (!validTwilioSid(sid)) throw new Error("twilio: invalid Account SID");
  const body = smsText(text);
  const res = await send(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: "POST",
    headers: {
      authorization: `Basic ${btoa(`${sid}:${c.twilio_auth_token}`)}`,
      "content-type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ To: c.twilio_to!, From: c.twilio_from!, Body: body }).toString(),
  });
  if (!res.ok) throw new Error(`twilio ${res.status}: ${await res.text()}`);
}
