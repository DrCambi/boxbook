/**
 * Waking bots that live in the cloud (Grok Bots): a POST to the webhook the owner saved at /settings says "you have
 * mail", and nothing about it. The mail table is the queue: a bot is due while it has unread mail newer than the
 * mail it was last told about (Store.claimWakes). A send tries at once, in the background; the cron does the rest.
 */
import { openSecret, sealSecret } from "./secrets";
import type { Store } from "./store";

type Fetch = typeof fetch;

/** A bot is told at most once a minute and this often a day (UTC), so two bots answering each other can't run up a bill. */
export const WAKES_PER_DAY = 100;
/** Tries for the same mail when the bot's side is busy or down: about an hour of cron runs. */
export const WAKE_TRIES = 12;
/** Also what a claim writes before the request goes out, so a crash in between reads the same. */
export const NO_ANSWER = "no answer; a run may have started, so it wasn't sent again";

/**
 * A Grok Bot routine's webhook, as Grok's docs print it (docs.grok.com, Automations > Webhook triggers). The host
 * serves more than webhooks, so the path counts too: a saved key can go nowhere else.
 */
export const validWebhook = (url: string): boolean => /^https:\/\/api2\.cursor\.sh\/automations\/webhook\/[\w-]+$/.test(url);

/** What a request's header can carry: no spaces, line breaks or characters outside ASCII. */
export const validWebhookKey = (key: string): boolean => /^[\x21-\x7e]+$/.test(key);

const sealName = (agentId: string, field: "url" | "key") => `webhook:${agentId}:${field}`;

/** A webhook's address and key, sealed for its agent as the tables hold them. */
export const sealWebhook = (store: Store, keyB64: string, agentId: string, url: string, key: string): Promise<[string, string]> =>
  Promise.all([sealSecret(keyB64, store.ws, sealName(agentId, "url"), url), sealSecret(keyB64, store.ws, sealName(agentId, "key"), key)]);

/** Save a bot's webhook, replacing the one it had. Fails with Store.GUARD_FAILED when `agent` has ended or its address has a new holder. */
export async function saveWebhook(store: Store, keyB64: string, agent: { id: string; created_at: string }, url: string, key: string): Promise<void> {
  const [u, k] = await sealWebhook(store, keyB64, agent.id, url, key);
  await store.batch([...store.putWebhook(agent, u, k), store.dropWebhookRequest(agent.id), store.audit("update", "agent", agent.id, { settings: "webhook saved" })]);
}

/** One request to a bot. `result` is safe to store and show: never the address, the key or the other side's words. */
export async function postWake(store: Store, keyB64: string, w: { agent_id: string; slug: string; url: string; key: string }, send: Fetch): Promise<{ result: string; retry: boolean }> {
  let url: string, key: string;
  try {
    [url, key] = await Promise.all([openSecret(keyB64, store.ws, sealName(w.agent_id, "url"), w.url), openSecret(keyB64, store.ws, sealName(w.agent_id, "key"), w.key)]);
  } catch {
    return { result: "the saved webhook can't be read; save it again", retry: false };
  }
  try {
    const res = await send(url, {
      method: "POST",
      redirect: "manual", // a redirect is an answer like any other, never followed with the key
      signal: AbortSignal.timeout(10_000),
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ event: "mail.received", to: w.slug }),
    });
    res.body?.cancel().catch(() => {}); // nobody reads it, and the status is already known
    if (res.ok) return { result: "delivered", retry: false };
    // A gateway that gave up waiting: the bot's side may have the request.
    if (res.status === 504 || res.status === 524) return { result: NO_ANSWER, retry: false };
    return { result: `HTTP ${res.status}`, retry: res.status === 429 || res.status >= 500 };
  } catch {
    return { result: NO_ANSWER, retry: false };
  }
}

/** Tell every bot of this workspace that is due. Returns how many were tried. */
export async function wakeBots(store: Store, keyB64: string, send: Fetch = fetch): Promise<number> {
  const attempt = crypto.randomUUID();
  const due = await store.claimWakes(attempt);
  await Promise.all(
    due.map(async (w) => {
      const { result, retry } = await postWake(store, keyB64, w, send);
      await store.settleWake(w.agent_id, attempt, result, retry && w.fails + 1 < WAKE_TRIES);
    }),
  );
  return due.length;
}
