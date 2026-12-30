/**
 * Per-workspace notification settings (Telegram, Resend, Discord, Twilio), stored in workspace_secrets
 * encrypted with AES-GCM under the SECRETS_KEY Worker secret. The workspace and setting name are the
 * additional data, so a value can't be copied to another workspace or setting and still decrypt.
 * scripts/admin.ts seals values with the same functions, so plaintext never reaches D1. A bot's webhook
 * (agent_webhooks, src/wake.ts) is sealed the same way.
 */
import type { Store } from "./store";

export const SECRET_NAMES = [
  "telegram_bot_token",
  "telegram_chat_id",
  "resend_api_key",
  "reminder_email_to",
  "reminder_email_from",
  "discord_webhook_url",
  "twilio_account_sid",
  "twilio_auth_token",
  "twilio_from",
  "twilio_to",
] as const;
export type SecretName = (typeof SECRET_NAMES)[number];
export type Channels = Partial<Record<SecretName, string>>;

export const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
export function unb64url(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(s.length / 4) * 4, "="));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function aesKey(keyB64: string): Promise<CryptoKey> {
  const raw = unb64url(keyB64);
  if (raw.length !== 32) throw new Error("SECRETS_KEY must be 32 bytes, base64url (npm run admin -- secret keygen).");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

const aad = (workspace: string, name: string) => new TextEncoder().encode(`${workspace}:${name}`);

/** "v1:<iv>:<ciphertext>" for storing. */
export async function sealSecret(keyB64: string, workspace: string, name: string, value: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(workspace, name) }, await aesKey(keyB64), new TextEncoder().encode(value));
  return `v1:${b64url(iv)}:${b64url(new Uint8Array(ct))}`;
}

export async function openSecret(keyB64: string, workspace: string, name: string, sealed: string): Promise<string> {
  const [v, iv, ct] = sealed.split(":");
  if (v !== "v1" || !iv || !ct) throw new Error(`Unreadable secret ${name}`);
  const key = await aesKey(keyB64);
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64url(iv), additionalData: aad(workspace, name) }, key, unb64url(ct));
    return new TextDecoder().decode(pt);
  } catch {
    throw new Error(`Can't decrypt ${workspace}/${name}: it was sealed with another SECRETS_KEY, or for another workspace.`);
  }
}

/** The workspace's notification settings, decrypted. Throws when some are stored but SECRETS_KEY is missing. */
export async function loadChannels(store: Store, keyB64: string | undefined): Promise<Channels> {
  const rows = await store.secrets();
  if (!rows.length) return {};
  if (!keyB64) throw new Error("SECRETS_KEY is not set, so this workspace's notification settings can't be read.");
  const out: Channels = {};
  for (const r of rows) out[r.name as SecretName] = await openSecret(keyB64, store.ws, r.name, r.value);
  return out;
}

export function randomKey(): string {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}
