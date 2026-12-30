/**
 * The pure logic behind `mailman login` (no network, no files): the agent's address from its folder,
 * the sign-in link, what the owner pastes back, when to refresh, and the text of the files it writes.
 * scripts/mailman-login.ts and scripts/login-file.ts do the I/O.
 */

/** The phrase both Worker refusals of a mailman sign-in carry (src/tools/gate.ts); login checks for it. */
export const REFUSAL = "opens only boxbook_mail";

export const PENDING_MINUTES = 15;

/** What `login` keeps between printing the link and finishing: nothing in it works without the owner's sign-in. */
export type Pending = { codex?: boolean; slug: string; client_id: string; verifier: string; state: string; folder: string; name?: string; url: string; created: string };

/** A sign-in on disk (mailman-<slug>.login.json). */
export type Login = { url: string; client_id: string; access_token: string; refresh_token: string; expires_at: string };

/** A folder's name as an agent address (what boxbook_mail register accepts), or null when it needs --slug. */
export function slugFromFolder(folder: string): string | null {
  const name = folder.split(/[\\/]+/).filter(Boolean).pop() ?? "";
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "");
  return slug.length >= 2 && slug !== "owner" ? slug : null;
}

export const validSlug = (slug: string) => /^[a-z0-9][a-z0-9-]{1,39}$/.test(slug) && slug !== "owner";

export const newState = (random: string, port: number) => `${random}.${port}`;

/** The local listener's port, carried at the end of `state`. */
export function portOf(state: string): number | null {
  const port = Number(/\.(\d{4,5})$/.exec(state)?.[1]);
  return port >= 1024 && port <= 65535 ? port : null;
}

export const redirectFor = (url: string, slug: string) => `${url.replace(/\/+$/, "")}/mailman-login/${slug}`;

export function authLink(o: { authorizationEndpoint: string; clientId: string; redirect: string; challenge: string; state: string; resource: string }): string {
  const q = new URLSearchParams({
    response_type: "code", client_id: o.clientId, redirect_uri: o.redirect,
    code_challenge: o.challenge, code_challenge_method: "S256", state: o.state, resource: o.resource,
  });
  return `${o.authorizationEndpoint}?${q}`;
}

export const lapsed = (pending: Pending, now: Date) => now.getTime() - Date.parse(pending.created) > PENDING_MINUTES * 60_000;

/** The code from the sign-in page's copy line (`<state>:<code>`) or from the whole address it ended on. */
export function parsePaste(text: string, pending: Pending, now: Date): { code: string } | { error: string } {
  if (lapsed(pending, now)) return { error: "The link lapsed (it is good for 15 minutes). Run login again." };
  const line = text.trim().replace(/^(["'`])([\s\S]*)\1$/, "$2").trim();
  let state: string | null;
  let code: string | null;
  if (/[?&]code=/.test(line)) {
    const q = new URLSearchParams(line.slice(line.indexOf("?") + 1));
    [state, code] = [q.get("state"), q.get("code")];
  } else {
    const at = line.indexOf(":");
    [state, code] = at < 0 ? [null, null] : [line.slice(0, at), line.slice(at + 1)];
  }
  if (!code || state !== pending.state) return { error: "That line doesn't match the link this machine made. Run login again and use the new link." };
  return { code };
}

/** Refresh when the access token is within a minute of expiry (or its expiry can't be read). */
export function needsRefresh(login: Login, now: Date): boolean {
  const at = Date.parse(login.expires_at);
  return !(at - now.getTime() > 60_000);
}

/** What a refresh answer means. `status` null is a network error. Only Access saying the grant or its client is gone ends the sign-in. */
export function refreshOutcome(status: number | null, body: unknown): "ok" | "ended" | "retry" {
  const b = (body ?? {}) as { access_token?: unknown; error?: unknown };
  if (status === 200 && typeof b.access_token === "string" && b.access_token) return "ok";
  if (status !== null && status >= 400 && status < 500 && (b.error === "invalid_grant" || b.error === "invalid_client")) return "ended";
  return "retry";
}

/** The folder's .mcp.json with the boxbook-mail server added; other servers and keys are kept. */
export function mergeMcpJson(existing: string | null, o: { tsx: string; script: string; envFile: string }): { text: string } | { error: string } {
  let doc: Record<string, unknown> = {};
  if (existing !== null && existing.trim()) {
    try {
      doc = JSON.parse(existing);
    } catch {
      return { error: "isn't valid JSON" };
    }
    const servers = doc?.mcpServers;
    if (!doc || typeof doc !== "object" || Array.isArray(doc) || (servers !== undefined && (typeof servers !== "object" || servers === null || Array.isArray(servers)))) {
      return { error: "isn't an .mcp.json object" };
    }
  }
  const server = { command: o.tsx, args: [o.script], env: { MAILMAN_ENV_FILE: o.envFile, MCP_PROTOCOL_NEGOTIATION: "legacy" } };
  doc.mcpServers = { ...(doc.mcpServers as Record<string, unknown> | undefined), "boxbook-mail": server };
  return { text: `${JSON.stringify(doc, null, 2)}\n` };
}

/** The env file with the three values set: an existing line is replaced where it stands, the rest is kept. */
export function envFileText(existing: string, set: { BOXBOOK_URL: string; BOXBOOK_AGENT_KEY: string; BOXBOOK_AGENT_DIR: string }): string {
  const left = new Map(Object.entries(set));
  const lines = existing.replace(/\s+$/, "").split(/\r?\n/).filter((l, i, all) => l !== "" || all.length > 1);
  const out = lines.flatMap((line) => {
    const name = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line)?.[1];
    if (!name || !(name in set)) return [line];
    if (!left.has(name)) return []; // a second line for the same name
    const value = left.get(name)!;
    left.delete(name);
    return [`${name}=${value}`];
  });
  for (const [name, value] of left) out.push(`${name}=${value}`);
  return `${out.join("\n")}\n`;
}

/** Two addresses of the same Boxbook (scheme, host and port). */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** How a mail call gets through Access: a service token in the env file (as before), else a sign-in file, else nothing (wrangler dev). */
export function authMode(env: Record<string, string | undefined>, hasLogin: boolean): "service" | "login" | "plain" {
  if (env.CF_ACCESS_CLIENT_ID && env.CF_ACCESS_CLIENT_SECRET) return "service";
  return hasLogin ? "login" : "plain";
}

export const sh = (s: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`);

/** The full command that signs this agent in (again), runnable from any folder. */
export function loginCommand(o: { checkout: string; folder: string; slug: string }): string {
  return `npm --prefix ${sh(o.checkout)} run mailman -- login --dir ${sh(o.folder)} --slug ${o.slug}`;
}

export const signInEndedText = (command: string) => `Boxbook sign-in ended. Ask your user to sign in again: run \`${command}\``;
