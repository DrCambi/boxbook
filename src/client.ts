/**
 * Which client is calling, in human terms, for the audit log and verified vs. self-declared mail
 * provenance. Sign-in tells us *who* (a member's email or an API token); this resolves both what
 * Boxbook verified (OAuth client_id / app nickname, Access redirect, API token label, mailman login,
 * bare agent key) and what the client declared (x-anthropic-client, MCP clientInfo).
 */

import { jsonOr } from "./db";

export interface Transport {
  verified?: string;
  declared?: string;
  app?: string;
}

export interface ClientSignals {
  clientName?: string; // MCP clientInfo.name
  clientTitle?: string; // MCP clientInfo.title
  oauthClientId?: string;
  oauthRedirect?: string; // Access Managed OAuth's redirect claim
  tokenLabel?: string; // Boxbook API token label, an Access service token's id, or agent slug on bearer
  agent?: { slug: string; name: string; kind: string }; // an agent key holder: its own name, address and kind
  mailman?: boolean; // a `mailman login` sign-in (its redirect is this Boxbook's /mailman-login/<slug>)
  product?: string; // x-anthropic-client, set by Anthropic's connector proxy per app (e.g. ClaudeCode)
  appLabel?: string; // Owner-set nickname on oauth_apps for this workspace + oauthClientId
  appClientName?: string; // Remembered clientInfo.name from oauth_apps
  appClientTitle?: string; // Remembered clientInfo.title from oauth_apps
  bearerAgent?: boolean; // Direct Authorization: Bearer bba_... (not mailman login)
  isApiToken?: boolean; // Direct Authorization: Bearer bbk_...
  localhost?: boolean; // Localhost dev without Access (dev@localhost)
  accessSignIn?: boolean; // Access-verified person JWT without an OAuth client_id (e.g. browser session)
}

type Rpc = { method?: string; params?: { clientInfo?: Info; _meta?: Record<string, unknown> } };
type Info = { name?: string; title?: string };

/** Strip line breaks and ASCII control chars so client strings fit safely on one header or hint line. */
export function sanitizeSignal(text: string | null | undefined, max: number): string {
  return (text ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim();
}

export const formatProduct = (product: string): string => sanitizeSignal(product, 80).replace(/([a-z])([A-Z])/g, "$1 $2");

const isClaudeRedirect = (redirect?: string) => Boolean(redirect && /^https:\/\/claude\.(ai|com)\//.test(redirect));

/** What the MCP request itself says about the client. */
export function clientSignals(body: unknown): Pick<ClientSignals, "clientName" | "clientTitle"> {
  const rpc = (Array.isArray(body) ? body[0] : body) as Rpc | undefined;
  const info = (rpc?.params?._meta?.["io.modelcontextprotocol/clientInfo"] ??
    (rpc?.method === "initialize" ? rpc.params?.clientInfo : undefined)) as Info | undefined;
  return { clientName: info?.name, clientTitle: info?.title };
}

/** What the Cloudflare Access JWT says about the client. */
export function accessSignals(claims: Record<string, unknown>): Pick<ClientSignals, "oauthClientId" | "oauthRedirect" | "tokenLabel"> {
  const oauth = claims.oauth as { client_id?: string; client_redirect_uri?: string } | undefined;
  return {
    oauthClientId: oauth?.client_id,
    oauthRedirect: oauth?.client_redirect_uri,
    tokenLabel: typeof claims.common_name === "string" ? claims.common_name : undefined,
  };
}

/**
 * Whether an OAuth sign-in was made by `mailman login`, from its redirect address. Access sets that
 * claim from the client's registration, so the holder of the token can't change it.
 * - `{ slug }`: exactly PUBLIC_URL/mailman-login/<slug>, the sign-in of that agent's mailman.
 * - "invalid": an address on this Boxbook under /mailman-login that isn't exactly that. It must be
 *   refused, never treated as an ordinary sign-in.
 * - null: some other app's address (a chat connector).
 */
export function mailmanRedirect(redirect: string, publicUrl: string): { slug: string } | "invalid" | null {
  let u: URL;
  let origin: string;
  try {
    origin = new URL(publicUrl).origin;
    u = new URL(redirect);
  } catch {
    return "invalid";
  }
  if (u.origin !== origin || !/^\/mailman-login(\/|$)/i.test(u.pathname)) return null;
  const slug = /^\/mailman-login\/([a-z0-9][a-z0-9-]{1,39})$/.exec(u.pathname)?.[1];
  if (!slug || slug === "owner" || u.search || u.hash || redirect !== redirect.trim() || /[?#]/.test(redirect)) return "invalid";
  return { slug };
}

/** A short, stable name for one app install: the start of its Access OAuth client ID. For the audit log. */
export const appId = (oauthClientId: string): string => oauthClientId.replace(/[^A-Za-z0-9]/g, "").slice(0, 8);

export const KIND_LABELS: Record<string, string> = { codex: "Codex", "claude-code": "Claude Code", antigravity: "Antigravity", cowork: "Cowork", duet: "Duet", hermes: "Hermes", bot: "bot", other: "agent" };

function actorLabel(labels: Record<string, string>, keys: Array<string | undefined>): string | undefined {
  for (const key of keys) {
    if (key && Object.hasOwn(labels, key) && labels[key]) return labels[key];
  }
  return undefined;
}

/**
 * Transport provenance for mail: Boxbook-verified transport (`verified` + short OAuth `app`) kept
 * separate from client-declared claims (`declared`). `product` comes strictly from the current HTTP
 * request (shared OAuth registrations carry multiple Anthropic surfaces); `User-Agent` never appears.
 */
export function resolveTransport(s: ClientSignals, labelsJson?: string): Transport {
  const app = s.oauthClientId ? appId(s.oauthClientId) || undefined : undefined;
  const product = s.product ? formatProduct(s.product) : "";
  const declared = product || sanitizeSignal(s.clientTitle || s.clientName || s.appClientTitle || s.appClientName, 80) || undefined;
  if (s.mailman) return { verified: "Boxbook mailman", ...(app ? { app } : {}) };
  if (s.bearerAgent) return { verified: "agent key", ...(declared ? { declared } : {}) };
  if (s.isApiToken) {
    const tok = sanitizeSignal(s.tokenLabel, 80);
    return { verified: tok ? `token:${tok}` : "API token", ...(declared ? { declared } : {}) };
  }
  if (s.oauthClientId && app) {
    const nick = sanitizeSignal(s.appLabel, 60);
    const labels = jsonOr<Record<string, string>>(labelsJson, {});
    const verifiedOp = sanitizeSignal(actorLabel(labels, [s.oauthClientId, app]), 80);
    const verified = nick || verifiedOp || (isClaudeRedirect(s.oauthRedirect) ? "Claude" : undefined);
    return { ...(verified ? { verified } : {}), ...(declared ? { declared } : {}), app };
  }
  if (s.localhost) return { verified: "localhost", ...(declared ? { declared } : {}) };
  if (s.accessSignIn) return { verified: "Access sign-in", ...(declared ? { declared } : {}) };
  return { ...(declared ? { declared } : {}) };
}

/** Label for `events.client` in `boxbook_history`. Keeps existing strings intact; adds owner nicknames and remembered clientInfo. */
export function clientLabel(s: ClientSignals, labelsJson?: string): string | undefined {
  if (s.agent) return `${s.agent.name} [${s.agent.slug}] (${KIND_LABELS[s.agent.kind] ?? s.agent.kind})`;
  if (s.mailman) return "Boxbook mailman";
  const nick = sanitizeSignal(s.appLabel, 60);
  const product = s.product ? formatProduct(s.product) : "";
  if (nick) return product && product.toLowerCase() !== nick.toLowerCase() ? `${product}, ${nick}` : nick;
  const labels = jsonOr<Record<string, string>>(labelsJson, {});
  const shortApp = s.oauthClientId ? appId(s.oauthClientId) : undefined;
  const mapped = actorLabel(labels, [s.oauthClientId, shortApp, s.tokenLabel, s.product, s.clientName]);
  if (mapped) return mapped;
  if (product) return product;
  const title = sanitizeSignal(s.clientTitle, 80);
  if (title) return title;
  if (isClaudeRedirect(s.oauthRedirect)) return "Claude";
  const tokenOrName = sanitizeSignal(s.bearerAgent ? undefined : s.tokenLabel, 80) || sanitizeSignal(s.clientName, 80);
  if (tokenOrName) return tokenOrName;
  const remembered = sanitizeSignal(s.appClientTitle, 80) || sanitizeSignal(s.appClientName, 80);
  if (remembered) return remembered;
  return "agent";
}
