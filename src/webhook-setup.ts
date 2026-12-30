/**
 * A bot sets up its own webhook, and the owner turns it on with one tap. The bot asks boxbook_mail for a lock (a public
 * key made for this one request), locks its webhook's address and key in its own shell, and sends the locked copy. That
 * waits as a card at /messages; approving it saves the webhook as /settings does. The key is never in a chat or in mail,
 * and a waiting request wakes nobody. A lock works once, so an old copy can't come back.
 */
import { UserError } from "./db";
import { b64url, openSecret, sealSecret, unb64url } from "./secrets";
import { type AgentRow, Store } from "./store";
import { sealWebhook, validWebhook, validWebhookKey } from "./wake";

const LOCK_MINUTES = 15;
const LOCKS_PER_HOUR = 10;
const RSA = { name: "RSA-OAEP", hash: "SHA-256" };

const lockName = (agentId: string) => `webhook:${agentId}:setup`;
const again = "Call boxbook_mail action webhook without the other fields for a new lock.";

/** boxbook_mail action webhook: without `url` and `locked` it gives out a lock, with them it takes the request. */
export async function setupWebhook(store: Store, keyB64: string, site: string, agent: AgentRow, url?: string, locked?: string): Promise<string> {
  if (agent.kind !== "bot") throw new UserError("Only a bot (kind `bot`) is woken by a webhook.");
  if (!agent.approved_at) throw new UserError(`The owner must approve you at ${site}/settings first.`);
  if (!url !== !locked) throw new UserError("Pass `webhook_url` and `sealed_credential` together, or neither to get a lock.");
  return url && locked ? submit(store, keyB64, site, agent, url, locked) : giveLock(store, keyB64, agent);
}

async function giveLock(store: Store, keyB64: string, agent: AgentRow): Promise<string> {
  const now = store.who.now();
  const hour = now.toISOString().slice(0, 13);
  const cur = await store.webhookRequest(agent.id);
  if (cur?.hour === hour && cur.asks >= LOCKS_PER_HOUR) throw new UserError(`That's ${LOCKS_PER_HOUR} locks this hour. Try again in the next hour.`);
  const pair = (await crypto.subtle.generateKey({ ...RSA, modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["encrypt", "decrypt"])) as CryptoKeyPair;
  const [pub, priv] = await Promise.all([crypto.subtle.exportKey("spki", pair.publicKey), crypto.subtle.exportKey("pkcs8", pair.privateKey)]) as [ArrayBuffer, ArrayBuffer];
  const setup = await sealSecret(keyB64, store.ws, lockName(agent.id), b64url(new Uint8Array(priv)));
  const until = new Date(now.getTime() + LOCK_MINUTES * 60_000).toISOString();
  if (!(await store.putWebhookLock(agent, cur?.setup ?? null, setup, until, hour, LOCKS_PER_HOUR))) throw new UserError(`Another call got a lock just now, or your registration changed. ${again}`);
  const pem = btoa(String.fromCharCode(...new Uint8Array(pub))).replace(/.{64}(?=.)/g, "$&\n");
  return `Lock your webhook's address and key in your own shell, so the key is never in a chat or in mail:
1. Put them in the environment variables WEBHOOK_URL and WEBHOOK_KEY. Never print the key.
2. Run this. It prints the locked copy:
\`\`\`sh
p=$(mktemp) && cat > "$p" <<'PEM'
-----BEGIN PUBLIC KEY-----
${pem}
-----END PUBLIC KEY-----
PEM
printf '%s\\n%s' "$WEBHOOK_URL" "$WEBHOOK_KEY" | openssl pkeyutl -encrypt -pubin -inkey "$p" -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 | openssl base64 -A; rm -f "$p"
\`\`\`
3. Within ${LOCK_MINUTES} minutes, call boxbook_mail action webhook with \`webhook_url\` (the address) and \`sealed_credential\` (what it printed). This lock works once.`;
}

async function submit(store: Store, keyB64: string, site: string, agent: AgentRow, url: string, locked: string): Promise<string> {
  if (!validWebhook(url)) throw new UserError("That isn't a Grok Bot webhook address (https://api2.cursor.sh/automations/webhook/...).");
  const now = store.who.now().toISOString();
  const cur = await store.webhookRequest(agent.id);
  const waiting = `A request of yours is already waiting for the owner at ${site}/messages; nothing changed. To send a different one instead: ${again}`;
  if (!cur?.setup || cur.setup_until <= now) {
    if (cur && (await store.webhookRequests()).some((r) => r.request_id === cur.request_id)) return waiting;
    throw new UserError(`That lock was used already, or is over ${LOCK_MINUTES} minutes old. ${again}`);
  }
  const priv = await openSecret(keyB64, store.ws, lockName(agent.id), cur.setup);
  let parts: string[];
  try {
    const key = await crypto.subtle.importKey("pkcs8", unb64url(priv), RSA, false, ["decrypt"]);
    parts = new TextDecoder().decode(await crypto.subtle.decrypt(RSA, key, unb64url(locked.replace(/\s/g, "")))).split("\n");
  } catch {
    throw new UserError("`sealed_credential` doesn't open. Send exactly what the command printed, made with the newest lock you were given.");
  }
  if (parts.length !== 2 || parts[0] !== url) throw new UserError("`webhook_url` isn't the address you locked. Check WEBHOOK_URL and run the command again.");
  if (!validWebhookKey(parts[1])) throw new UserError("The key you locked is empty, or has spaces or odd characters in it. Check WEBHOOK_KEY and run the command again.");
  const [u, k] = await sealWebhook(store, keyB64, agent.id, url, parts[1]);
  try {
    await store.batch([
      ...store.putWebhookRequest(agent.id, cur.setup, { request_id: crypto.randomUUID(), url: u, key: k, tail: url.slice(-4) }),
      store.audit("update", "agent", agent.id, { settings: "webhook requested" }),
    ]);
  } catch (err) {
    if (Store.GUARD_FAILED.test(String(err))) throw new UserError(`Another call used that lock, or replaced it, just now. ${again}`);
    throw err;
  }
  return `Sent. Your webhook is off until the owner approves it at ${site}/messages (within 7 days): tell them. After that Boxbook sends one test wake, and new mail wakes you.`;
}
