/**
 * Who is calling, and which workspace they get. Cloudflare Access is in front of the whole
 * hostname and signs everyone in; we take the identity only from its verified JWT (src/access.ts),
 * never from a header the client could set.
 *
 * - A person: their email (normalized) picks their workspace, through workspace_emails. A new email
 *   gets its own workspace on its first request (src/onboarding.ts); the Access policy is the only gate.
 * - A headless caller (Hermes, the smoke test): an Access service token gets it through Access, and a
 *   workspace API token (Authorization: Bearer bbk_..., src/tokens.ts) says which workspace.
 * - A `mailman login` sign-in (an OAuth sign-in whose redirect is PUBLIC_URL/mailman-login/<slug>): with
 *   that agent's key in X-Boxbook-Agent-Key it is the agent, mail only, exactly like a bba_ bearer;
 *   without one it can only register <slug>. An OAuth sign-in we can't classify is refused.
 */
import { accessIdentity } from "./access";
import { type ClientSignals, accessSignals, mailmanRedirect } from "./client";
import type { Env } from "./env";
import { normalizeEmail } from "./db";
import { STARTER_OVERVIEW, nameFromEmail, slugFromEmail } from "./onboarding";
import { type Workspace, agentByKey, apiToken, getWorkspace, markEmailVerified, provisionWorkspace, touchApiToken, workspaceOfEmail } from "./store";
import { hashToken } from "./tokens";

export interface Caller {
  workspace: Workspace;
  user: string; // the member's email, token:<label>, or agent:<slug>
  /** Set when the caller holds an agent key (bba_...): it may only use mail (the gate in src/tools/gate.ts decides). */
  agent?: { slug: string; mailOnly: true };
  agentKeyHash?: string; // the hash of the key that proved `agent`
  /** Set for a mailman sign-in that sent no agent key: it may only register this address. */
  registerOnly?: string;
  signals: Omit<ClientSignals, "clientName" | "clientTitle">;
}

const deny = (status: number, error: string, description: string) => Response.json({ error, error_description: description }, { status });

/** The caller and their workspace, or the Response to send instead. */
export async function identify(request: Request, env: Env): Promise<Caller | Response> {
  const who = await accessIdentity(request, env);
  if (who instanceof Response) return who;

  // An OAuth sign-in says which app it is through its redirect address. One that doesn't is refused,
  // so the mailman restriction below never depends on a field being present.
  const oauth = who.claims.oauth as { client_redirect_uri?: unknown } | undefined;
  if (oauth !== undefined && (typeof oauth?.client_redirect_uri !== "string" || !oauth.client_redirect_uri)) {
    return deny(403, "forbidden", "Boxbook can't tell which app signed in. Sign in again.");
  }
  const mailman = oauth ? mailmanRedirect(oauth.client_redirect_uri as string, env.PUBLIC_URL) : null;
  if (mailman === "invalid") return deny(403, "forbidden", "That sign-in's address isn't one agent's mailman address. Run mailman login again.");
  if (mailman) return mailmanCaller(request, env, who, mailman.slug);

  const bearer = request.headers.get("authorization")?.match(/^Bearer\s+(bbk_\S+)$/i)?.[1];
  if (bearer) {
    const now = new Date().toISOString();
    const t = await apiToken(env.DB, await hashToken(bearer), now);
    const workspace = t && (await getWorkspace(env.DB, t.workspace));
    if (!t || !workspace) return deny(401, "invalid_token", "Unknown, revoked or expired API token.");
    await touchApiToken(env.DB, t.id, now);
    return { workspace, user: `token:${t.label}`, signals: { tokenLabel: t.label } };
  }
  const agentKey = request.headers.get("authorization")?.match(/^Bearer\s+(bba_\S+)$/i)?.[1];
  if (agentKey) {
    const agentKeyHash = await hashToken(agentKey);
    const a = await agentByKey(env.DB, agentKeyHash);
    const workspace = a && (await getWorkspace(env.DB, a.workspace));
    if (!a || !workspace) return deny(401, "invalid_token", "Unknown, revoked or expired agent key.");
    return { workspace, user: `agent:${a.slug}`, agent: { slug: a.slug, mailOnly: true }, agentKeyHash, signals: { tokenLabel: a.slug } };
  }
  if (who.actor.startsWith("service:")) return deny(403, "forbidden", "Send a workspace API token (Authorization: Bearer bbk_...) with the service token.");

  const member = await memberWorkspace(env, who.actor);
  if (member instanceof Response) return member;
  return { workspace: member.workspace, user: member.email, signals: accessSignals(who.claims) };
}

/** A sign-in made by `mailman login` for `slug`: the agent with its key, else only allowed to register that address. */
async function mailmanCaller(request: Request, env: Env, who: { actor: string; claims: Record<string, unknown> }, slug: string): Promise<Caller | Response> {
  if (who.actor.startsWith("service:")) return deny(403, "forbidden", "A mailman sign-in needs a person's sign-in.");
  const member = await memberWorkspace(env, who.actor);
  if (member instanceof Response) return member;
  const { workspace, email } = member;
  const key = request.headers.get("x-boxbook-agent-key")?.trim();
  if (!key) return { workspace, user: email, registerOnly: slug, signals: { ...accessSignals(who.claims), mailman: true } };
  const agentKeyHash = await hashToken(key);
  const a = await agentByKey(env.DB, agentKeyHash);
  if (!a || a.workspace !== workspace.slug || a.slug !== slug) return deny(403, "forbidden", "That agent key doesn't belong to this sign-in.");
  return { workspace, user: `agent:${a.slug}`, agent: { slug: a.slug, mailOnly: true }, agentKeyHash, signals: { ...accessSignals(who.claims), mailman: true, tokenLabel: a.slug } };
}

/** Anyone the Access policy lets in gets a Boxbook: a new email gets its own workspace on its first request. */
async function memberWorkspace(env: Env, actor: string): Promise<{ workspace: Workspace; email: string } | Response> {
  const email = normalizeEmail(actor);
  const now = new Date().toISOString();
  const row = await workspaceOfEmail(env.DB, email);
  if (row && !row.verified_at) await markEmailVerified(env.DB, email, now);
  const slug = row?.workspace ?? (await provisionWorkspace(env.DB, { email, slugBase: slugFromEmail(email), name: nameFromEmail(email), overview: STARTER_OVERVIEW, now }));
  const workspace = await getWorkspace(env.DB, slug);
  if (!workspace) return deny(500, "server_error", `Workspace ${slug} is missing.`);
  return { workspace, email };
}
