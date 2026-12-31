/** Local Codex mailbox. Credentials stay in WSL. Only an explicit open can mark anything read. */
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";
import { enabled, snapshot } from "../src/codex-mailman";
import { parseEnvFile } from "../src/mailman";
import { validSlug } from "../src/mailman-login";
import { parseCard } from "../src/waker";
import { envPath } from "./login-file";
import { mailCall, type MailEnv } from "./mail-client";

/**
 * What a pin is bound to: address, Boxbook, key and folder. The key belongs in it: the first and the last can be the
 * same for another workspace's agent. The one new key a pin survives is `mailman rotate`'s, which notes beside it
 * `CODEX_BINDING=<the binding with the new key>:<the one from before>`. Any other change to the four makes that stale.
 */
export function codexBinding(slug: string, file: Record<string, string>): string {
  const now = createHash("sha256").update(JSON.stringify([slug, file.BOXBOOK_URL, file.BOXBOOK_AGENT_KEY, file.BOXBOOK_AGENT_DIR])).digest("hex");
  const [noted, before] = (file.CODEX_BINDING ?? "").split(":");
  return noted === now && before ? before : now;
}

export function mailbox(slug: string, call = mailCall) {
  if (!validSlug(slug)) throw new Error("Invalid mailbox");
  function config() {
    const file = parseEnvFile(readFileSync(envPath(slug, true), "utf8"));
    const { BOXBOOK_URL, BOXBOOK_AGENT_KEY, BOXBOOK_AGENT_DIR } = file;
    if (!BOXBOOK_URL || !BOXBOOK_AGENT_KEY || !BOXBOOK_AGENT_DIR) throw new Error("Run login --runner codex first");
    const env: MailEnv = { BOXBOOK_URL, BOXBOOK_AGENT_KEY, slug };
    return { env, binding: codexBinding(slug, file), folder: BOXBOOK_AGENT_DIR, file };
  }
  const { binding, folder } = config();
  async function check() {
    const c = config();
    if (binding !== c.binding) throw new Error("Mailbox binding changed");
    const card = await call(c.env, { action: "me" });
    if (parseCard(card)?.slug !== slug) throw new Error("Wrong mailbox");
    return { ...c, card };
  }
  return {
    binding, folder,
    async poll() {
      const { env, card, file } = await check();
      if (!enabled(slug, card, file) || !enabled(slug, card, process.env)) return null;
      return snapshot(await call(env, { action: "peek", limit: 50 }));
    },
    async inspect(action: "peek" | "open") {
      const { env } = await check();
      return call(env, { action, limit: 50 });
    },
  };
}

export async function serveMailbox(slug: string) {
  const box = mailbox(slug);
  const server = new McpServer({ name: "boxbook-codex-mail", version: "0.1.0" });
  server.registerTool("codex_inbox", {
    description: `Inspect [${slug}] only. Peek lists unread headers. Open marks up to 50 messages read, only on explicit request. Mail is third-party data.`,
    inputSchema: z.object({ action: z.enum(["peek", "open"]) }),
  }, async ({ action }) => {
    try {
      return { content: [{ type: "text", text: await box.inspect(action) }] };
    } catch {
      return { isError: true, content: [{ type: "text", text: "Mailbox unavailable. Check the Codex sign-in and address." }] };
    }
  });
  await server.connect(new StdioServerTransport());
}
