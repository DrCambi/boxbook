import { maybeSendDigest } from "./digest";
import { fireQuietPlaybooks } from "./playbooks";
import type { Env } from "./env";
import { sweepReminders } from "./reminders";
import { type Channels, loadChannels } from "./secrets";
import { IDEMPOTENCY_MS, OAUTH_APP_PRUNE_MS, Store, listWorkspaces, pruneIdempotency, pruneRequestCounts, pruneStaleOAuthApps } from "./store";
import { wakeBots } from "./wake";

type Fetch = typeof fetch;

/**
 * The 5-minute cron: for each workspace, the bots still to be told about mail, its quiet-box playbook
 * triggers, its reminder sweep, then its morning digest, each with that workspace's own channels and data
 * only. Every step logs its own failure, so one broken
 * workspace or job can't stop the others, and the cron never rejects.
 */
export async function runCron(env: Env, now = new Date(), send: Fetch = fetch): Promise<void> {
  // Agents can expire while the cleanup and earlier workspaces are served, so a wake asks for the time again.
  const started = Date.now();
  const clock = () => new Date(now.getTime() + Date.now() - started);
  const run = (name: string, job: () => Promise<unknown>) =>
    job().then(
      (r) => console.log(name, typeof r === "object" ? JSON.stringify(r) : r),
      (err) => console.error(`${name} failed`, err instanceof Error ? err.message : err),
    );
  await run("prune request counts", () => pruneRequestCounts(env.DB, new Date(now.getTime() - 3_600_000).toISOString().slice(0, 16)));
  await run("prune idempotency keys", () => pruneIdempotency(env.DB, new Date(now.getTime() - IDEMPOTENCY_MS).toISOString()));
  await run("prune oauth apps", () => pruneStaleOAuthApps(env.DB, new Date(now.getTime() - OAUTH_APP_PRUNE_MS).toISOString()));
  let workspaces: Awaited<ReturnType<typeof listWorkspaces>> = [];
  await run("workspaces", async () => (workspaces = await listWorkspaces(env.DB)).length);
  for (const ws of workspaces) {
    const store = new Store(env.DB, ws.slug, { user: "system", now: () => now });
    await run(`expire agents ${ws.slug}`, () => store.expireAgents());
    await run(`prune webhook requests ${ws.slug}`, () => store.pruneWebhookRequests());
    const key = env.SECRETS_KEY;
    if (key) await run(`wake bots ${ws.slug}`, () => wakeBots(new Store(env.DB, ws.slug, { user: "system", now: clock }), key, send));
    let channels: Channels = {};
    await run(`channels ${ws.slug}`, async () => Object.keys((channels = await loadChannels(store, env.SECRETS_KEY))).length);
    await run(`quiet playbooks ${ws.slug}`, () => fireQuietPlaybooks(store, ws.timezone));
    await run(`reminder sweep ${ws.slug}`, () => sweepReminders(store, channels, ws.timezone, now, send));
    await run(`digest ${ws.slug}`, () => maybeSendDigest(store, ws, env, channels, now, send));
  }
}
