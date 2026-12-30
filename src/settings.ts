/**
 * /settings: a small plain-HTML page, behind Cloudflare Access like everything else, for what must
 * never go through an AI chat: Telegram and Resend credentials, plus timezone, the morning digest,
 * which emails sign in to this Boxbook, and exporting or deleting it. The signed-in Access identity picks the workspace
 * (src/identity.ts); API tokens can't use it.
 *
 * Every form is protected against cross-site requests twice: the Origin (or Referer) must be
 * PUBLIC_URL, and the form carries an HMAC token bound to the signed-in email and its issue time.
 * Saved credentials are encrypted per workspace (src/secrets.ts) and shown only by their last 4.
 */
import { AGENT_FIELDS, AGENT_ROLES, type WakeRunner, agentExpired, changes, normalizeEmail, runnerForKind } from "./db";
import type { AgentRow, OAuthAppRow } from "./store";
import type { Env } from "./env";
import { sourceUrl } from "./env";
import { kindLabel, roleLabel, runnerLabel } from "./agents";
import { human } from "./format";
import type { Caller } from "./identity";
import { STARTER_OVERVIEW } from "./onboarding";
import { notify, reminderChannels, scrub, validDiscordWebhook, validE164, validTwilioSid } from "./reminders";
import { type Channels, SECRET_NAMES, type SecretName, loadChannels, sealSecret } from "./secrets";
import { Store, getWorkspace, linkCodeWorkspace, redeemLinkCode, type WebhookRow } from "./store";
import { postWake, saveWebhook, validWebhook, validWebhookKey } from "./wake";
import { hashOwnerKey, hashToken, newAgentKey } from "./tokens";
import { renderWorkspace } from "./export";
import { zip } from "./zip";

type Fetch = typeof fetch;
const CSRF_TTL_MS = 4 * 3_600_000;
const LINK_CODE_MS = 10 * 60_000;
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L

export const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

async function hmac(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(`csrf:${key}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(data))));
}

export async function csrfToken(key: string, email: string, now = Date.now()): Promise<string> {
  return `${now}.${await hmac(key, `${email}|${now}`)}`;
}

async function csrfOk(key: string, email: string, token: string, now = Date.now()): Promise<boolean> {
  const [ts, mac] = token.split(".");
  const issued = Number(ts);
  if (!mac || !Number.isFinite(issued) || now - issued > CSRF_TTL_MS || issued > now + 60_000) return false;
  return mac === (await hmac(key, `${email}|${issued}`));
}

/** POSTs must come from our own pages: same origin, and a valid form token. */
export async function crossSite(request: Request, env: Env, email: string, form: FormData): Promise<boolean> {
  const origin = new URL(env.PUBLIC_URL).origin;
  const from = request.headers.get("origin") ?? (request.headers.get("referer") ? new URL(request.headers.get("referer")!).origin : null);
  if (from !== origin) return true;
  return !(await csrfOk(env.SECRETS_KEY!, email, String(form.get("csrf") ?? "")));
}

export function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return tz.length > 0;
  } catch {
    return false;
  }
}

function linkCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const chars = [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}
const normalizeCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, "");

/**
 * Someone signed in with a browser: not an API token, an agent key or a mailman sign-in, and not a connected app,
 * which signs in as the same email but always through OAuth.
 */
export const isPerson = (caller: Caller) => !caller.agent && !caller.registerOnly && !caller.user.startsWith("token:") && caller.user.includes("@") && !caller.signals.oauthRedirect;

/** /settings and its forms. `send` is the fetch used for the test message. */
export async function handleSettings(request: Request, env: Env, caller: Caller, send: Fetch = fetch): Promise<Response> {
  if (!isPerson(caller)) return new Response("Settings are for people signed in with a browser, not API tokens or agent keys, and not connected apps.", { status: 403 });
  if (!env.SECRETS_KEY) return page(env, caller, [], { error: "This Boxbook has no SECRETS_KEY set, so settings can't be saved. Ask whoever runs it." }, 503);
  const email = caller.user;
  const store = new Store(env.DB, caller.workspace.slug, { user: email, client: "settings", now: () => new Date() });
  const path = new URL(request.url).pathname;

  if (request.method === "GET" && (path === "/settings" || path === "/settings/")) return page(env, caller, await store.emails(), {}, 200, await channelsFor(store, env), await agentsFor(store), await store.oauthApps());
  if (request.method === "GET" && path === "/settings/export") return exportZip(store, caller);
  if (request.method === "GET" && path === "/settings/delete") return deletePage(env, caller, await csrfToken(env.SECRETS_KEY, email), {});
  if (request.method !== "POST") return new Response("Not found", { status: 404 });

  const form = await request.formData();
  if (await crossSite(request, env, email, form)) return new Response("This form expired or came from another site. Reload /settings and try again.", { status: 403 });
  const say = async (flash: Flash) => page(env, { ...caller, workspace: (await getWorkspace(env.DB, store.ws)) ?? caller.workspace }, await store.emails(), flash, flash.error ? 400 : 200, await channelsFor(store, env), await agentsFor(store), await store.oauthApps());
  const field = (n: string) => String(form.get(n) ?? "").trim();

  switch (path) {
    case "/settings/notifications": {
      const clearMap: Record<string, { names: SecretName[]; label: string }> = {
        telegram: { names: ["telegram_bot_token", "telegram_chat_id"], label: "Telegram" },
        resend: { names: ["resend_api_key", "reminder_email_to", "reminder_email_from"], label: "Email reminders" },
        discord: { names: ["discord_webhook_url"], label: "Discord" },
        twilio: { names: ["twilio_account_sid", "twilio_auth_token", "twilio_from", "twilio_to"], label: "SMS reminders" },
      };
      const clear = field("clear");
      // hasOwn: a plain object also answers to "constructor", "toString" and other inherited names.
      const clearing = Object.hasOwn(clearMap, clear) ? clearMap[clear] : undefined;
      if (clearing) {
        await store.deleteSecrets(clearing.names);
        await store.batch([store.audit("update", "workspace", store.ws, { settings: `removed ${clear}` })]);
        return say({ ok: `${clearing.label} removed.` });
      }
      const discordUrl = field("discord_webhook_url");
      if (discordUrl && !validDiscordWebhook(discordUrl)) {
        return say({ error: "That doesn't look like a Discord webhook URL (expected https://discord.com/api/webhooks/<id>/<token>)." });
      }
      const twilioSid = field("twilio_account_sid");
      if (twilioSid && !validTwilioSid(twilioSid)) {
        return say({ error: "That doesn't look like a Twilio Account SID (starts with AC followed by 32 hex characters)." });
      }
      for (const [name, label] of [["twilio_from", "from"], ["twilio_to", "to"]] as const) {
        const phone = field(name);
        if (phone && !validE164(phone)) {
          return say({ error: `The SMS ${label} number needs to be digits only with the country code, like +15550100199.` });
        }
      }
      const saved: string[] = [];
      for (const name of SECRET_NAMES) {
        const value = field(name);
        if (!value) continue; // empty = keep what's saved
        await store.putSecret(name, await sealSecret(env.SECRETS_KEY, store.ws, name, value));
        saved.push(name);
      }
      if (!saved.length) return say({ error: "Nothing to save: fill in the fields you want to change." });
      await store.batch([store.audit("update", "workspace", store.ws, { settings: `saved ${saved.join(", ")}` })]);
      return say({ ok: `Saved ${saved.map((n) => n.replaceAll("_", " ")).join(", ")}.` });
    }
    case "/settings/test": {
      const channels = await loadChannels(store, env.SECRETS_KEY);
      if (!reminderChannels(channels).length) return say({ error: "Set up Telegram, email, Discord or SMS first." });
      try {
        const result = await notify(channels, "Boxbook test", `Test from ${caller.workspace.name}'s Boxbook settings: reminders and the morning digest will arrive here.`, send);
        if (result.failed.length) {
          const label = (channel: string) => channel === "sms" ? "SMS" : channel[0].toUpperCase() + channel.slice(1);
          const failures = result.failed.map(({ channel, error }) => `${label(channel)} (${scrub(channels, error)})`);
          return say({
            error: result.delivered.length
              ? `The test message was delivered, but failed on ${failures.join("; ")}.`
              : `The test message failed on ${failures.join("; ")}.`,
          });
        }
        return say({ ok: "Test message sent." });
      } catch (err) {
        return say({ error: `The test message failed: ${scrub(channels, err instanceof Error ? err.message : String(err))}` });
      }
    }
    case "/settings/digest": {
      const name = field("name").slice(0, 80) || caller.workspace.name;
      const timezone = field("timezone");
      const hour = Number(field("digest_hour"));
      if (!validTimezone(timezone)) return say({ error: `"${timezone}" isn't a timezone. Use a name like America/New_York.` });
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) return say({ error: "The digest hour is 0-23." });
      await store.updateWorkspace({ name, timezone, digest_hour: hour, digest_enabled: form.get("digest_enabled") ? 1 : 0 });
      await store.batch([store.audit("update", "workspace", store.ws, { settings: "name, timezone, digest" })]);
      caller = { ...caller, workspace: (await getWorkspace(env.DB, store.ws)) ?? caller.workspace };
      return say({ ok: "Saved." });
    }
    case "/settings/link-code": {
      const code = linkCode();
      const expires = new Date(Date.now() + LINK_CODE_MS).toISOString();
      await store.createLinkCode(await hashToken(normalizeCode(code)), email, expires);
      return say({ code, codeExpires: expires });
    }
    case "/settings/link": {
      const codeHash = await hashToken(normalizeCode(field("code")));
      const now = new Date().toISOString();
      const target = await linkCodeWorkspace(env.DB, codeHash, now);
      if (!target) return say({ error: "That code is wrong, used or expired. Codes work once, for 10 minutes." });
      if (target === store.ws) return say({ error: "This email already signs in to that Boxbook." });
      // This email's own workspace: dropped if this was its only email and it holds nothing yet.
      const others = (await store.emails()).filter((e) => e.email !== email);
      if (!others.length && isProtected(env, store.ws)) {
        return say({ error: `${email} is the only email on ${store.ws}, which is protected, so it can't move to another Boxbook. Link a different email.` });
      }
      if (!others.length && (await store.hasData(STARTER_OVERVIEW))) {
        return say({ error: `${email} already has its own Boxbook with data (${store.ws}). Export and delete it first, or link a different email.` });
      }
      const joined = await redeemLinkCode(env.DB, { codeHash, email, now, extra: others.length ? [] : store.deleteEverything() });
      if (!joined) return say({ error: "That code is wrong, used or expired. Codes work once, for 10 minutes." });
      const workspace = (await getWorkspace(env.DB, joined))!;
      const next = new Store(env.DB, joined, { user: email, client: "settings", now: () => new Date() });
      await next.batch([next.audit("update", "workspace", joined, { settings: `linked ${email}` })]);
      return page(env, { ...caller, workspace }, await next.emails(), { ok: `${email} now signs in to ${workspace.name}'s Boxbook.` }, 200, await channelsFor(next, env), await agentsFor(next), await next.oauthApps());
    }
    case "/settings/delete": {
      const csrf = await csrfToken(env.SECRETS_KEY, email);
      if (isProtected(env, store.ws)) return deletePage(env, caller, csrf, {}, 403);
      if (field("slug") !== store.ws) return deletePage(env, caller, csrf, { error: `Type the workspace name exactly: ${store.ws}` }, 400);
      if (field("confirm") !== "yes") {
        const counts = { boxes: await store.count("boxes"), contacts: await store.count("contacts"), notes: await store.count("notes"), tasks: await store.count("tasks") };
        return deletePage(env, caller, csrf, { counts });
      }
      await store.batch(store.deleteEverything());
      return html(`<h1>Deleted</h1><p>${esc(caller.workspace.name)}'s Boxbook (${esc(store.ws)}) and everything in it are gone. Signing in again starts a new, empty Boxbook.</p>`);
    }
    case "/settings/agents": {
      const mode = field("agent_mode");
      if (mode !== "light" && mode !== "standard" && mode !== "signed" && mode !== "strict") return say({ error: "The agent mode is light, standard, signed or strict." });
      // Changing the mode approves no one: in standard mode agents are approved on registering, so any still pending were left that way on purpose.
      await store.batch([store.setAgentMode(mode), store.audit("update", "workspace", store.ws, { settings: `agent_mode ${mode}` })]);
      return say({ ok: `Agent mode: ${mode}.` });
    }
    case "/settings/agents/approve":
    case "/settings/agents/revoke":
    case "/settings/agents/reset":
    case "/settings/agents/codex":
    case "/settings/agents/keep":
    case "/settings/agents/role":
    case "/settings/agents/webhook":
    case "/settings/agents/wake": {
      const slug = field("slug");
      await store.expireAgents();
      const agent = await store.agent(slug);
      if (!agent) return say({ error: `No agent [${slug}] here.` });
      // The address may have a new holder since the page was loaded, and the button was meant for the old one.
      const changed = { error: `[${slug}] was registered again since this page was loaded. Check it below, then try again.` };
      const since = field("since");
      if (since ? since !== agent.created_at : path.endsWith("/webhook")) return say(changed);
      const lapsed = agentExpired(agent, new Date().toISOString());
      if (path.endsWith("/reset")) {
        // A new key; a revoked agent comes back with it, approved or not as it was.
        const key = newAgentKey();
        // It can't come back with a time that already passed (one the owner revoked early can have that too).
        const over = !!agent.expires_at && agent.expires_at <= new Date().toISOString();
        const restored = agent.revoked_at ? changes(AGENT_FIELDS, agent, { ...agent, revoked_at: null, expires_at: over ? null : agent.expires_at }) : {};
        await store.batch([store.setAgentKey(agent.id, await hashToken(key)), store.audit("update", "agent", agent.id, { settings: "key reset", ...restored })]);
        return say({ ok: `${agent.revoked_at ? `[${slug}] is live again${over ? " and no longer expires" : ""}. ` : ""}New key for [${slug}] (shown once): ${key}` });
      }
      if (agent.revoked_at) return say({ error: `[${slug}] ${lapsed ? "has expired" : "is revoked"}. Reset key gives it a new key and brings it back.` });
      if (path.endsWith("/keep")) {
        if (!agent.expires_at) return say({ ok: `[${slug}] already never expires.` });
        await store.batch([
          store.setColumns("agent", agent.id, { expires_at: null }, false),
          store.audit("update", "agent", agent.id, { settings: "made permanent", ...changes(AGENT_FIELDS, agent, { ...agent, expires_at: null }) }),
        ]);
        return say({ ok: `[${slug}] is now a permanent agent. It no longer expires.` });
      }
      if (path.endsWith("/codex")) {
        if (agent.kind !== "other") return say({ error: "Only agents registered as other can switch to Codex." });
        const fields = { kind: "codex", wake_runner: "off" };
        await store.batch([
          store.setColumns("agent", agent.id, fields, false),
          store.audit("update", "agent", agent.id, { settings: "convert to codex", ...changes(AGENT_FIELDS, agent, { ...agent, ...fields }) }),
        ]);
        return say({ ok: `[${slug}] now uses Codex. Wake is off until you turn it on.` });
      }
      if (path.endsWith("/role")) {
        // The owner's word: a role set here is confirmed, whether the agent chose it first or not.
        const role = field("role");
        if (role && !(AGENT_ROLES as readonly string[]).includes(role)) return say({ error: `The role is ${AGENT_ROLES.join(", ").replace(/, ([^,]+)$/, ", $1 or none")}.` });
        const next = { ...agent, role, role_confirmed_at: role ? new Date().toISOString() : null };
        await store.batch([
          store.setColumns("agent", agent.id, { role: next.role, role_confirmed_at: next.role_confirmed_at }, false),
          store.audit("update", "agent", agent.id, { settings: `role ${role || "none"}`, ...changes(AGENT_FIELDS, agent, next) }),
        ]);
        return say({ ok: role ? `[${slug}] is confirmed as ${role}.` : `[${slug}] has no role now.` });
      }
      if (path.endsWith("/webhook")) {
        if (agent.kind !== "bot") return say({ error: "Only a bot is woken by a webhook." });
        if (field("do") === "remove") {
          await store.batch([store.deleteWebhook(agent.id), store.dropWebhookRequest(agent.id), store.audit("update", "agent", agent.id, { settings: "webhook removed" })]);
          return say({ ok: `Webhook removed from [${slug}].` });
        }
        if (field("do") === "test") {
          const saved = (await store.webhooks()).find((w) => w.agent_id === agent.id);
          if (!saved) return say({ error: `[${slug}] has no webhook yet.` });
          const { result } = await postWake(store, env.SECRETS_KEY, { ...saved, slug }, send);
          return say(result === "delivered" ? { ok: `Test wake sent to [${slug}]. Its routine should start now.` } : { error: `The test wake for [${slug}] failed: ${result}.` });
        }
        const [url, key] = [field("url"), field("key")];
        if (!url || !key) return say({ error: "Paste both the webhook's address and its key." });
        if (!validWebhook(url)) return say({ error: `That doesn't look like a Grok Bot webhook address (expected https://api2.cursor.sh/automations/webhook/...).` });
        if (!validWebhookKey(key)) return say({ error: "That key has spaces or odd characters in it. Copy it again from the bot's webhook routine." });
        try {
          await saveWebhook(store, env.SECRETS_KEY, agent, url, key);
        } catch (err) {
          if (err instanceof Error && Store.GUARD_FAILED.test(err.message)) return say(changed); // it changed hands just now
          throw err;
        }
        const next = agent.wake_runner === "off" ? "Wake is off for it: turn it on below." : !agent.approved_at ? "Approve it below, and mail wakes it." : "New mail wakes it from now on. For mail it was already told about, send a test wake.";
        return say({ ok: `Webhook saved for [${slug}]. ${next}` });
      }
      if (path.endsWith("/wake")) {
        const wake = field("wake");
        if (wake !== "on" && wake !== "off") return say({ error: "Wake must be on or off." });
        const wake_runner: WakeRunner = wake === "off" ? "off" : runnerForKind(agent.kind);
        await store.batch([
          store.setColumns("agent", agent.id, { wake_runner }, false),
          store.audit("update", "agent", agent.id, { settings: `wake ${wake}`, ...changes(AGENT_FIELDS, agent, { ...agent, wake_runner }) }),
        ]);
        return say({ ok: wake === "off" ? `[${slug}] wake turned off.` : `[${slug}] wake turned on${agent.kind === "bot" ? "" : ` (${runnerLabel(wake_runner)})`}.` });
      }
      const now = new Date().toISOString();
      if (path.endsWith("/approve")) {
        await store.batch([store.setColumns("agent", agent.id, { approved_at: now }, false), store.audit("update", "agent", agent.id, { settings: "approved", ...changes(AGENT_FIELDS, agent, { ...agent, approved_at: now }) })]);
        return say({ ok: `[${slug}] approved.` });
      }
      await store.batch([store.setColumns("agent", agent.id, { revoked_at: now }, false), store.audit("update", "agent", agent.id, { settings: "revoked", ...changes(AGENT_FIELDS, agent, { ...agent, revoked_at: now }) })]);
      return say({ ok: `[${slug}] revoked. Its key no longer works.` });
    }
    case "/settings/owner-key": {
      if (field("clear")) {
        await store.batch([store.setOwnerKeyHash(null), store.clearOwnerKeyMisses(), store.audit("update", "workspace", store.ws, { settings: "owner key cleared" })]);
        return say({ ok: "Owner key cleared." });
      }
      const value = field("owner_key");
      if (!value) return say({ error: "Type the owner key you want, or clear it." });
      if (value.length < 10) return say({ error: "The owner key needs at least 10 characters." });
      await store.batch([store.setOwnerKeyHash(await hashOwnerKey(value)), store.clearOwnerKeyMisses(), store.audit("update", "workspace", store.ws, { settings: "owner key set" })]);
      return say({ ok: "Owner key saved." });
    }
    case "/settings/unlink": {
      const target = normalizeEmail(field("email"));
      if (!(await store.unlinkEmail(target))) return say({ error: "A Boxbook keeps at least one email, and that one isn't linked here." });
      await store.batch([store.audit("update", "workspace", store.ws, { settings: `unlinked ${target}` })]);
      if (target === email) return html(`<h1>Unlinked</h1><p>${esc(email)} no longer opens ${esc(caller.workspace.name)}'s Boxbook. Its next sign-in gets a new, empty one.</p>`);
      return say({ ok: `${target} no longer signs in here.` });
    }
    case "/settings/apps/label": {
      const id = field("oauth_client_id");
      const app = id ? await store.oauthApp(id) : null;
      if (!app) return say({ error: "Unknown app." });
      const raw = String(form.get("label") ?? "");
      if (/[\r\n\x00-\x1f\x7f]/.test(raw)) return say({ error: "App nickname must be one line." });
      const label = raw.trim();
      if (/[()（）﹙﹚]/.test(label)) return say({ error: "App nickname can't contain parentheses." });
      if (label.length > 60) return say({ error: "App nickname is at most 60 characters." });
      await store.batch([
        store.setOAuthAppLabel(app.oauth_client_id, label),
        store.audit("update", "workspace", store.ws, { settings: label ? `app ${app.app_id} label ${label}` : `app ${app.app_id} label cleared` }),
      ]);
      return say({ ok: label ? `Saved nickname for app ${app.app_id}.` : `Cleared nickname for app ${app.app_id}.` });
    }
    case "/settings/apps/forget": {
      const id = field("oauth_client_id");
      const app = id ? await store.oauthApp(id) : null;
      if (!app) return say({ error: "Unknown app." });
      await store.batch([
        store.deleteOAuthApp(app.oauth_client_id),
        store.audit("update", "workspace", store.ws, { settings: `app ${app.app_id} forgotten` }),
      ]);
      return say({ ok: `Forgot app ${app.app_id}.` });
    }
  }
  return new Response("Not found", { status: 404 });
}

const isProtected = (env: Env, slug: string) =>
  env.FORCE_DELETE_PROTECTED !== "true" && (env.PROTECTED_WORKSPACES ?? "").split(",").map((w) => w.trim()).includes(slug);

/** The workspace as a zip: markdown to read without the app, plus data.json (src/export.ts). */
async function exportZip(store: Store, caller: Caller): Promise<Response> {
  const files = renderWorkspace(await store.exportRows(), await store.chatNames());
  await store.batch([store.audit("export", "workspace", store.ws, { files: files.length })]);
  const day = new Date().toISOString().slice(0, 10);
  return new Response(zip(files.map((f) => ({ path: `boxbook-${store.ws}/${f.path}`, content: f.content }))), {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="boxbook-${caller.workspace.slug}-${day}.zip"`,
      "cache-control": "no-store",
    },
  });
}

/** Deleting takes two posts: type the workspace's name, then confirm with the counts in front of you. */
function deletePage(env: Env, caller: Caller, csrf: string, step: { error?: string; counts?: Record<string, number> }, status = 200): Response {
  const ws = caller.workspace;
  if (isProtected(env, ws.slug)) {
    return html(`<h1>Delete my workspace</h1><p class="err">${esc(ws.name)}'s Boxbook (${esc(ws.slug)}) is protected and can't be deleted here.</p><p><a href="/settings">Back to settings</a></p>`, 403);
  }
  const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const body = step.counts
    ? `<h1>Delete ${esc(ws.name)}'s Boxbook for good?</h1>
<p class="err">This deletes ${Object.entries(step.counts).map(([k, n]) => `${n} ${k}`).join(", ")}, plus links, history, reminder settings and API tokens. It can't be undone.</p>
<form method="post" action="/settings/delete">${hidden}<input type="hidden" name="slug" value="${esc(ws.slug)}"><input type="hidden" name="confirm" value="yes"><button>Delete forever</button></form>
<p><a href="/settings">Cancel</a></p>`
    : `<h1>Delete my workspace</h1>
${step.error ? `<p class="err">${esc(step.error)}</p>` : ""}
<p>This deletes everything in ${esc(ws.name)}'s Boxbook. <a href="/settings/export">Export your data</a> first if you want a copy.</p>
<form method="post" action="/settings/delete">${hidden}<label>Type the workspace name, <code>${esc(ws.slug)}</code>, to continue<input name="slug" autocomplete="off"></label><button>Continue</button></form>
<p><a href="/settings">Cancel</a></p>`;
  return html(body, status);
}

interface Flash {
  ok?: string;
  error?: string;
  code?: string;
  codeExpires?: string;
}

async function channelsFor(store: Store, env: Env): Promise<Channels> {
  try {
    return await loadChannels(store, env.SECRETS_KEY);
  } catch {
    return {};
  }
}

const masked = (v: string | undefined) => (v ? `saved, ends in ${v.slice(-4)}` : "not set");

/** The Agents section's data: every agent (revoked ones last) and the owner mailbox's unread count. */
interface AgentsView {
  rows: AgentRow[];
  ownerUnread: number;
  hooks: WebhookRow[];
}

async function agentsFor(store: Store): Promise<AgentsView> {
  await store.expireAgents();
  return { rows: await store.agents({ revoked: true }), ownerUnread: await store.unreadCount("owner"), hooks: await store.webhooks() };
}

const redirectHost = (u: string) => {
  try {
    return u ? new URL(u).host : "";
  } catch {
    return "";
  }
};

async function page(env: Env, caller: Caller, emails: Array<{ email: string; verified_at: string | null }>, flash: Flash, status = 200, channels: Channels = {}, agents: AgentsView = { rows: [], ownerUnread: 0, hooks: [] }, apps: OAuthAppRow[] = []): Promise<Response> {
  const ws = caller.workspace;
  const email = caller.user;
  const csrf = env.SECRETS_KEY ? await csrfToken(env.SECRETS_KEY, email) : "";
  const hidden = `<input type="hidden" name="csrf" value="${esc(csrf)}">`;
  const input = (name: SecretName, label: string, type = "text") =>
    `<label>${label}<input name="${name}" type="${type}" autocomplete="off" placeholder="${esc(masked(channels[name]))}"></label>`;
  const ready = reminderChannels(channels);
  const hours = Array.from({ length: 24 }, (_, h) => `<option value="${h}"${h === ws.digest_hour ? " selected" : ""}>${h}:00</option>`).join("");
  const emailRows = emails
    .map(
      (e) => `<li>${esc(e.email)}${e.email === email ? " (you)" : ""}${e.verified_at ? "" : " · not signed in yet"}${
        emails.length > 1 ? ` <form method="post" action="/settings/unlink" class="inline">${hidden}<input type="hidden" name="email" value="${esc(e.email)}"><button>Unlink</button></form>` : ""
      }</li>`,
    )
    .join("");
  const when = (at: string | null) => (at ? human(at, ws.timezone) : "never");
  const agentRows = agents.rows
    .map((a) => {
      const who = `${hidden}<input type="hidden" name="slug" value="${esc(a.slug)}"><input type="hidden" name="since" value="${esc(a.created_at)}">`;
      const f = (action: string, label: string) => `<form method="post" action="/settings/agents/${action}" class="inline">${who}<button>${label}</button></form>`;
      const lapsed = agentExpired(a, new Date().toISOString());
      const state = a.revoked_at ? (lapsed ? `expired ${when(a.expires_at)}` : "revoked") : `${a.approved_at ? "approved" : "waiting for approval"}${a.expires_at ? ` · temporary, expires ${when(a.expires_at)}` : ""}`;
      const about = [kindLabel(a.kind), a.purpose, a.place, state].filter(Boolean).map(esc).join(" · ");
      const seen = `Last checked ${when(a.last_checked_at)} · registered ${when(a.created_at)}${a.created_by ? ` by ${a.created_by}` : ""}`;
      const wakeOff = a.wake_runner === "off";
      const hook = agents.hooks.find((h) => h.agent_id === a.id);
      const isBot = a.kind === "bot";
      const how = isBot ? (hook ? "webhook" : "no webhook saved") : runnerLabel(runnerForKind(a.kind));
      const wakeInfo = `${wakeOff ? "Wake: off" : `Wake: on (${how})`}${hook?.tried_at ? ` · Last wake: ${hook.result}, ${when(hook.tried_at)}` : ""}`;
      const hookForm = !isBot || a.revoked_at
        ? ""
        : `<details><summary>Webhook</summary><form method="post" action="/settings/agents/webhook">${who}<label>Webhook address<input name="url" type="password" autocomplete="off" placeholder="${hook ? "saved" : "not set"}"></label><label>Webhook key<input name="key" type="password" autocomplete="off" placeholder="${hook ? "saved" : "not set"}"></label><button name="do" value="save">Save webhook</button>${hook ? ` <button name="do" value="test">Send a test wake</button> <button name="do" value="remove">Remove webhook</button>` : ""}</form></details>`;
      const wakeButton = a.revoked_at
        ? ""
        : `<form method="post" action="/settings/agents/wake" class="inline">${who}<input type="hidden" name="wake" value="${wakeOff ? "on" : "off"}"><button>${wakeOff ? "Turn wake on" : "Turn wake off"}</button></form>`;
      const roleForm = a.revoked_at
        ? ""
        : `<form method="post" action="/settings/agents/role" class="inline">${who}<select name="role"><option value=""${a.role ? "" : " selected"}>no role</option>${AGENT_ROLES.map((r) => `<option value="${r}"${a.role === r ? " selected" : ""}>${r}</option>`).join("")}</select><button>${a.role && !a.role_confirmed_at ? "Confirm role" : "Set role"}</button></form>`;
      const buttons = a.revoked_at ? f("reset", "Reset key") : `${a.approved_at ? "" : f("approve", "Approve")}${a.kind === "other" ? f("codex", "Switch to Codex and turn wake off") : ""}${a.expires_at ? f("keep", "Make permanent") : ""}${wakeButton}${roleForm}${f("revoke", "Revoke")}${f("reset", "Reset key")}`;
      return `<tr><td>[${esc(a.slug)}] ${esc(a.name)}<br><span class="muted">${about}${a.role ? `<br>${esc(roleLabel(a).replace(/^role/, "Role"))}` : ""}${a.status ? `<br>Status: ${esc(a.status)}` : ""}<br>${esc(seen)}</span>${a.revoked_at ? "" : `<div class="muted small">${esc(wakeInfo)} · <a href="/messages/new?to=${esc(a.slug)}">Message</a></div>${hookForm}`}</td><td>${buttons}</td></tr>`;
    })
    .join("");
  const modeOption = (m: string, text: string) => `<option value="${m}"${ws.agent_mode === m ? " selected" : ""}>${m}: ${text}</option>`;
  const appRows = apps
    .map((a) => {
      const title = a.client_title || a.client_name;
      const host = redirectHost(a.oauth_redirect);
      const hints = [title && `client: ${title}`, a.product && `product: ${a.product}`, host && `redirect: ${host}`, a.user_agent && `UA: ${a.user_agent}`].filter(Boolean).map(esc).join(" · ");
      const seen = `First seen ${when(a.first_seen_at)} · last seen ${when(a.last_seen_at)}`;
      const labelForm = `<form method="post" action="/settings/apps/label" class="inline">${hidden}<input type="hidden" name="oauth_client_id" value="${esc(a.oauth_client_id)}"><input name="label" value="${esc(a.label)}" maxlength="60" placeholder="Add a nickname, e.g. Desktop Antigravity" aria-label="Nickname for app ${esc(a.app_id)}"><button>Save</button></form>`;
      const forgetForm = `<form method="post" action="/settings/apps/forget" class="inline">${hidden}<input type="hidden" name="oauth_client_id" value="${esc(a.oauth_client_id)}"><button>Forget</button></form>`;
      return `<tr><td><code>app ${esc(a.app_id)}</code>${a.label ? ` · <strong>${esc(a.label)}</strong>` : ""}<br><span class="muted">${hints ? `${hints}<br>` : ""}${esc(seen)}</span>${labelForm} ${forgetForm}</td></tr>`;
    })
    .join("");
  const body = `
<h1>Boxbook settings</h1>
<p class="muted">${esc(ws.name)}'s Boxbook · workspace <code>${esc(ws.slug)}</code> · signed in as ${esc(email)} · <a href="/cdn-cgi/access/logout" title="Signs this email out of Boxbook on every device; your AI clients will need to sign in again">Sign out everywhere</a></p>
${flash.ok ? `<p class="ok">${esc(flash.ok)}</p>` : ""}${flash.error ? `<p class="err">${esc(flash.error)}</p>` : ""}
${flash.code ? `<p class="ok">Link code: <strong class="code">${esc(flash.code)}</strong> (works once, until ${esc(human(flash.codeExpires, ws.timezone))}). Sign in with the other email, open ${esc(env.PUBLIC_URL)}/settings, and enter it under "Have a code?".</p>` : ""}
<p>Connect your AI client to <code>${esc(env.PUBLIC_URL)}/mcp</code>.</p>

<h2>Phone reminders</h2>
<p class="muted">Reminders and the morning digest go to every channel set here. Leave a field empty to keep what's saved.${ready.length ? ` Active: ${ready.join(", ")}.` : " None set yet."}</p>
<form method="post" action="/settings/notifications">${hidden}
<fieldset><legend>Telegram</legend>${input("telegram_bot_token", "Bot token (from @BotFather)", "password")}${input("telegram_chat_id", "Chat id")}</fieldset>
<fieldset><legend>Email via Resend (optional)</legend>${input("resend_api_key", "Resend API key", "password")}${input("reminder_email_to", "Send to")}${input("reminder_email_from", "Send from (a verified Resend sender)")}</fieldset>
<fieldset><legend>Discord webhook (optional)</legend>${input("discord_webhook_url", "Webhook URL (from channel Integrations → Webhooks)", "password")}</fieldset>
<fieldset><legend>SMS via Twilio (optional)</legend>${input("twilio_account_sid", "Account SID (AC…)")}${input("twilio_auth_token", "Auth token", "password")}${input("twilio_from", "From number (E.164, e.g. +15550100100)")}${input("twilio_to", "Send to (E.164, e.g. +15550100199)")}</fieldset>
<button>Save</button></form>
<div class="row">
${ready.length ? `<form method="post" action="/settings/test">${hidden}<button>Send test message</button></form>` : ""}
${channels.telegram_bot_token || channels.telegram_chat_id ? `<form method="post" action="/settings/notifications">${hidden}<input type="hidden" name="clear" value="telegram"><button>Remove Telegram</button></form>` : ""}
${channels.resend_api_key || channels.reminder_email_to || channels.reminder_email_from ? `<form method="post" action="/settings/notifications">${hidden}<input type="hidden" name="clear" value="resend"><button>Remove email</button></form>` : ""}
${channels.discord_webhook_url ? `<form method="post" action="/settings/notifications">${hidden}<input type="hidden" name="clear" value="discord"><button>Remove Discord</button></form>` : ""}
${channels.twilio_account_sid || channels.twilio_auth_token || channels.twilio_from || channels.twilio_to ? `<form method="post" action="/settings/notifications">${hidden}<input type="hidden" name="clear" value="twilio"><button>Remove SMS</button></form>` : ""}
</div>

<h2>Name, timezone, morning digest</h2>
<form method="post" action="/settings/digest">${hidden}
<label>Boxbook name<input name="name" value="${esc(ws.name)}" maxlength="80"></label>
<label>Timezone<input name="timezone" value="${esc(ws.timezone)}" placeholder="America/New_York"></label>
<label>Digest hour<select name="digest_hour">${hours}</select></label>
<label class="check"><input type="checkbox" name="digest_enabled"${ws.digest_enabled ? " checked" : ""}> Send the morning digest</label>
<button>Save</button></form>

<h2>Sign-in emails</h2>
<p class="muted">Any of these emails opens this Boxbook. The Cloudflare Access policy must allow an email before it can sign in.</p>
<ul>${emailRows}</ul>
<form method="post" action="/settings/link-code">${hidden}<button>Link another email</button></form>
<form method="post" action="/settings/link">${hidden}<label>Have a code? Link this email to that Boxbook<input name="code" placeholder="ABCD-EFGH" autocomplete="off"></label><button>Link this email</button></form>

<h2>Agents</h2>
<p class="muted">Agents register themselves with boxbook_mail and get a key. Mode decides what a key is needed for.</p>
<form method="post" action="/settings/agents">${hidden}
<label>Agent mode<select name="agent_mode">${modeOption("light", "agents may register and work without a key")}${modeOption("standard", "everyday work needs no key; archiving, undoing, changing the overview and saving a playbook need an agent key")}${modeOption("signed", "changes need an approved agent key (or the owner key)")}${modeOption("strict", "every call needs an approved agent key (or the owner key)")}</select></label>
<button>Save mode</button></form>
${agents.rows.length ? `<table>${agentRows}</table>` : `<p class="muted">No agents yet.</p>`}
<p>Your messages: <a href="/messages">${agents.ownerUnread} unread</a>.</p>
<h3>Owner key</h3>
<p class="muted">A phrase only you know, at least 10 characters. Type it in a chat so that agent can make changes in signed or strict mode; never save it anywhere. Only its hash is stored.</p>
<form method="post" action="/settings/owner-key">${hidden}<label>Owner key<input name="owner_key" type="password" autocomplete="off" placeholder="${ws.owner_key_hash ? "set" : "not set"}"></label><button>Save owner key</button></form>
${ws.owner_key_hash ? `<form method="post" action="/settings/owner-key">${hidden}<input type="hidden" name="clear" value="1"><button>Clear owner key</button></form>` : ""}

<h2>Connected apps</h2>
<p class="muted">OAuth clients that have connected to this Boxbook. Naming one shows that name on its mail headers and in history. Forgetting an app clears only Boxbook&#39;s nickname and hints (if it connects again, its next call adds a fresh unnamed row); to revoke access, use Sign out everywhere above.</p>
${apps.length ? `<table>${appRows}</table>` : `<p class="muted">No OAuth apps seen yet.</p>`}

<h2>Your data</h2>
<p><a href="/settings/export">Export my data</a> (markdown and JSON, a zip) · <a href="/settings/delete">Delete my workspace</a></p>
<p class="muted">Boxbook is free software under the AGPL-3.0: <a href="${esc(sourceUrl(env))}">source code</a>.</p>`;
  return html(body, status);
}

const STYLE = `<style>
:root{color-scheme:light dark;--fg:#1d1d1f;--muted:#6e6e73;--bg:#fff;--line:#d2d2d7;--ok:#e8f5e9;--err:#fdecea}
@media(prefers-color-scheme:dark){:root{--fg:#f5f5f7;--muted:#a1a1a6;--bg:#1c1c1e;--line:#3a3a3c;--ok:#1e3a24;--err:#4a1f1c}}
body{font:16px/1.5 system-ui,sans-serif;max-width:38rem;margin:2rem auto;padding:0 1rem;color:var(--fg);background:var(--bg)}
h2{margin-top:2rem;border-top:1px solid var(--line);padding-top:1rem}.muted{color:var(--muted)}
label{display:block;margin:.5rem 0}input:not([type=checkbox]),select{display:block;width:100%;box-sizing:border-box;font:inherit;padding:.4rem;margin-top:.2rem}
label.check{display:flex;gap:.5rem;align-items:center}fieldset{border:1px solid var(--line);border-radius:.4rem;margin:.75rem 0}
button{font:inherit;padding:.4rem 1rem;margin:.5rem .5rem .5rem 0;border-radius:.4rem;border:1px solid var(--line);cursor:pointer}
.ok,.err{padding:.5rem .75rem;border-radius:.4rem}.ok{background:var(--ok)}.err{background:var(--err)}
.row{display:flex;flex-wrap:wrap;gap:.25rem}.inline{display:inline}.code{font-family:ui-monospace,monospace;font-size:1.2rem}
.small{font-size:.9rem}
table{width:100%;border-collapse:collapse}td{vertical-align:top;padding:.5rem .5rem .5rem 0;border-bottom:1px solid var(--line)}
</style>`;

export function html(body: string, status = 200, title = "Boxbook settings", csp = "frame-ancestors 'none'", viewport = "width=device-width,initial-scale=1"): Response {
  return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="${esc(viewport)}"><title>${esc(title)}</title>${STYLE}${body}</html>`, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "content-security-policy": csp, "cache-control": "no-store" },
  });
}
