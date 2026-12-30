import { accessIdentity } from "./access";
import { mailmanRedirect } from "./client";
import { runCron } from "./cron";
import type { Env } from "./env";
import { identify } from "./identity";
import { limits } from "./limits";
import { loginPage } from "./login-page";
import { serveMcp } from "./mcp";
import { handleMessages } from "./messages";
import { handleSettings } from "./settings";
import { countRequest } from "./store";

/**
 * Cloudflare Access (Managed OAuth) is in front of the whole hostname and signs everyone in.
 * Everyone uses one MCP address, /mcp, and one settings page, /settings; the signed-in identity picks
 * the workspace (src/identity.ts).
 */
export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/") return Response.redirect(new URL("/messages", request.url).href, 302);
    if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
      const caller = await identify(request, env);
      if (caller instanceof Response) return caller;
      const limited = await rateLimit(env, caller.workspace.slug);
      if (limited) return limited;
      return serveMcp(request, env, caller, ctx);
    }
    if (pathname === "/settings" || pathname.startsWith("/settings/")) {
      const caller = await identify(request, env);
      if (caller instanceof Response) return caller;
      return handleSettings(request, env, caller);
    }
    if (pathname === "/messages" || pathname.startsWith("/messages/")) {
      const caller = await identify(request, env);
      if (caller instanceof Response) return caller;
      return handleMessages(request, env, caller, ctx);
    }
    if (pathname.startsWith("/mailman-login/")) {
      // Where a `mailman login` sign-in lands. Access already signed the person in; no workspace is touched.
      const who = await accessIdentity(request, env);
      if (who instanceof Response) return who;
      const at = mailmanRedirect(`${new URL(env.PUBLIC_URL).origin}${pathname}`, env.PUBLIC_URL);
      if (!at || at === "invalid") return new Response("Not found", { status: 404 });
      const { slug } = at;
      if (request.method !== "GET") return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
      return loginPage(slug);
    }
    return new Response("Not found", { status: 404 });
  },
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(runCron(env));
  },
} satisfies ExportedHandler<Env>;

/** MAX_REQUESTS_PER_MINUTE per workspace: a 429 with Retry-After once a minute's budget is spent. */
async function rateLimit(env: Env, workspace: string): Promise<Response | null> {
  const now = new Date();
  const max = limits(env).requestsPerMinute;
  if ((await countRequest(env.DB, workspace, now.toISOString().slice(0, 16))) <= max) return null;
  const wait = String(60 - now.getUTCSeconds());
  return Response.json(
    { error: "rate_limited", error_description: `This Boxbook allows ${max} requests a minute (MAX_REQUESTS_PER_MINUTE). Try again in ${wait} seconds.` },
    { status: 429, headers: { "Retry-After": wait } },
  );
}
