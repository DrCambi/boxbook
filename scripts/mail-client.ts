/**
 * One Boxbook tool call as an agent. How it gets through Cloudflare Access depends on what the agent
 * has on disk (authMode in src/mailman-login.ts):
 * - a service token in its env file: the service-token headers, and the agent key as the bearer;
 * - else a sign-in file from `mailman login`: the sign-in's token as the bearer (Access takes that
 *   header), and the agent key in X-Boxbook-Agent-Key;
 * - else (wrangler dev): the agent key as the bearer.
 * Used by the mailman, the waker and `mailman login`.
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { REFUSAL, authMode, sameOrigin } from "../src/mailman-login";
import { accessToken, readLogin } from "./login-file";

export type MailEnv = {
  BOXBOOK_URL: string;
  BOXBOOK_AGENT_KEY: string; // may be empty for a sign-in that has no key yet (it can only register)
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  /** The agent's address, which names its sign-in file. */
  slug?: string;
};
export type CallOptions = { fetch?: typeof fetch; now?: () => Date };

/** Thrown when the Boxbook lets a mailman sign-in use more than mail (a build without the mailman rule): nothing is sent on it. */
export class NotRestricted extends Error {
  constructor(url: string) {
    super(`${url} doesn't hold this sign-in to mail, so it isn't used. Update that Boxbook, or sign out with mailman login --logout.`);
    this.name = "NotRestricted";
  }
}

/** A sign-in file counts only for the Boxbook it was made for: its token is never sent anywhere else. */
function modeOf(env: MailEnv) {
  const login = env.slug ? readLogin(env.slug) : null;
  return authMode(env, !!login && sameOrigin(login.url, env.BOXBOOK_URL));
}

/** The headers for one call; refreshes the sign-in first when it is about to expire (may throw SignInEnded). */
export async function authHeaders(env: MailEnv, o: CallOptions = {}): Promise<Record<string, string>> {
  const mode = modeOf(env);
  if (mode === "login") {
    return { authorization: `Bearer ${await accessToken(env.slug!, o)}`, ...(env.BOXBOOK_AGENT_KEY ? { "X-Boxbook-Agent-Key": env.BOXBOOK_AGENT_KEY } : {}) };
  }
  return {
    authorization: `Bearer ${env.BOXBOOK_AGENT_KEY}`,
    ...(mode === "service" ? { "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID!, "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET! } : {}),
  };
}

/** Calls one tool and returns its text and whether the tool refused. */
export async function toolCall(env: MailEnv, name: string, args: Record<string, unknown>, o: CallOptions = {}): Promise<{ isError: boolean; text: string }> {
  const headers = await authHeaders(env, o);
  const client = new Client({ name: "boxbook-mailman", version: "0" });
  try {
    const url = new URL(`${env.BOXBOOK_URL.replace(/\/+$/, "")}/mcp`);
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers }, ...(o.fetch ? { fetch: o.fetch } : {}) }));
    const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    return { isError: !!res.isError, text: res.content.map((c) => c.text ?? "").join("\n") };
  } finally {
    await client.close().catch(() => {});
  }
}

/** The access token each agent's sign-in was last checked with (this process). */
const held = new Map<string, string>();

/**
 * Before a sign-in carries mail: the Boxbook must refuse it a non-mail tool. Checked once per access
 * token, so again after every refresh. The restriction lives in the server, and a sign-in is the
 * owner's identity: if a Boxbook ever stops holding it to mail, the mailman and the waker stop using it.
 */
async function ensureHeld(env: MailEnv, o: CallOptions): Promise<void> {
  if (modeOf(env) !== "login") return;
  const token = await accessToken(env.slug!, o);
  if (held.get(env.slug!) === token) return;
  const res = await toolCall(env, "boxbook_overview", {}, o);
  if (!(res.isError && res.text.includes(REFUSAL))) throw new NotRestricted(env.BOXBOOK_URL);
  held.set(env.slug!, token);
}

/** Calls boxbook_mail with `args`: its text, and whether Boxbook refused. */
export async function mailResult(env: MailEnv, args: Record<string, unknown>, o: CallOptions = {}): Promise<{ isError: boolean; text: string }> {
  await ensureHeld(env, o);
  return toolCall(env, "boxbook_mail", args, o);
}

/** The same call's text alone; throws the first line of an error result. */
export async function mailCall(env: MailEnv, args: Record<string, unknown>, o: CallOptions = {}): Promise<string> {
  const res = await mailResult(env, args, o);
  if (res.isError) throw new Error(res.text.split("\n")[0]);
  return res.text;
}
