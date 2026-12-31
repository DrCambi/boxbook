import { createMcpHandler } from "@modelcontextprotocol/server";
import { appId, clientLabel, clientSignals, resolveTransport, sanitizeSignal } from "./client";
import { agentExpired } from "./db";
import type { Env, ToolContext } from "./env";
import { buildServer } from "./server";
import type { Caller } from "./identity";
import { type OAuthAppRow, Store } from "./store";
import { wakeBots } from "./wake";
import { setupWebhook } from "./webhook-setup";

/**
 * What a tool calls when mail went out: it wakes the bots the mail is for, in the background. The tool only says so;
 * the bots' webhooks and keys stay here. What this misses, the cron picks up.
 */
export function mailSentOf(env: Env, workspace: string, exec?: Pick<ExecutionContext, "waitUntil">): (() => void) | undefined {
  const key = env.SECRETS_KEY;
  if (!exec || !key) return undefined;
  const store = new Store(env.DB, workspace, { user: "system", now: () => new Date() });
  return () => exec.waitUntil(wakeBots(store, key).catch((err) => console.error("waking bots failed:", err instanceof Error ? err.message : String(err))));
}

/**
 * Serve one MCP request for a signed-in user of a workspace. Every tool gets a Store scoped to
 * that workspace, so nothing it does can reach another workspace's rows.
 */
export async function serveMcp(request: Request, env: Env, caller: Caller, exec?: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  const { workspace, user, signals } = caller;
  const body = request.method === "POST" ? await request.clone().json().catch(() => undefined) : undefined;
  const product = request.headers.get("x-anthropic-client") ?? undefined;
  const userAgent = request.headers.get("user-agent") ?? undefined;
  const rpcSignals = clientSignals(body);
  const now = () => new Date();
  const { DB, SECRETS_KEY: key, ACCESS_JWKS: _jwks, ...toolEnv } = env;
  const store = new Store(DB, workspace.slug, { user, now });
  // A bba_ bearer names its agent. store.agent() includes agents that ended: one revoked or expired since identify is no agent.
  const row = caller.agent ? await store.agent(caller.agent.slug) : null;
  const agent = row && !row.revoked_at && !agentExpired(row, now().toISOString()) ? row : undefined;

  let appRow: OAuthAppRow | null = null;
  if (signals?.oauthClientId && !signals.mailman) {
    try {
      const existing = await store.oauthApp(signals.oauthClientId);
      appRow = await store.recordOAuthApp({
        oauthClientId: signals.oauthClientId,
        appId: appId(signals.oauthClientId),
        clientName: sanitizeSignal(rpcSignals.clientName, 80),
        clientTitle: sanitizeSignal(rpcSignals.clientTitle, 80),
        product: sanitizeSignal(product, 80),
        userAgent: sanitizeSignal(userAgent, 120),
        oauthRedirect: sanitizeSignal(signals.oauthRedirect, 200),
        now: now().toISOString(),
        existing,
      });
    } catch (err) {
      console.error("oauth_apps bookkeeping failed:", err instanceof Error ? err.message : String(err));
      appRow = null;
    }
  }

  const allSignals = {
    ...rpcSignals,
    product,
    ...signals,
    ...(appRow
      ? {
          appLabel: appRow.label || undefined,
          appClientName: appRow.client_name || undefined,
          appClientTitle: appRow.client_title || undefined,
        }
      : {}),
    bearerAgent: Boolean(caller.agent && !signals?.mailman),
    isApiToken: user.startsWith("token:"),
    localhost: !signals?.oauthClientId && !caller.agent && !user.startsWith("token:") && user === "dev@localhost",
    accessSignIn: !caller.agent && !user.startsWith("token:") && user.includes("@") && user !== "dev@localhost",
  };

  const transport = resolveTransport(allSignals, env.ACTOR_LABELS);
  const client = clientLabel({ ...allSignals, agent }, env.ACTOR_LABELS);
  store.who.client = client;
  if (signals?.oauthClientId) store.who.app = appId(signals.oauthClientId);
  if (caller.agent) store.who.agent = caller.agent.slug;
  // Tools get the workspace's Store, never the database binding or keys.
  const ctx: ToolContext = { env: toolEnv, workspace, user, client, transport, now, store, agent, agentKeyHash: agent && caller.agentKeyHash, bearerAgent: !!caller.agent, mailSent: mailSentOf(env, workspace.slug, exec), registerOnly: caller.registerOnly,
    webhookSetup: key ? (a, url, locked) => setupWebhook(store, key, env.PUBLIC_URL, a, url, locked) : undefined };
  // A fresh server per request (stateless, per MCP SDK v2); the body was already parsed above.
  return createMcpHandler(() => buildServer(ctx)).fetch(request, { parsedBody: body });
}
