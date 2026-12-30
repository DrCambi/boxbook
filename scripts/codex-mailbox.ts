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

export function mailbox(slug: string, call = mailCall) {
  if (!validSlug(slug)) throw new Error("Invalid mailbox");
  function config() {
    const file = parseEnvFile(readFileSync(envPath(slug, true), "utf8"));
    const { BOXBOOK_URL, BOXBOOK_AGENT_KEY, BOXBOOK_AGENT_DIR } = file;
    if (!BOXBOOK_URL || !BOXBOOK_AGENT_KEY || !BOXBOOK_AGENT_DIR) throw new Error("Run login --runner codex first");
    const env: MailEnv = { BOXBOOK_URL, BOXBOOK_AGENT_KEY, slug };
    const binding = createHash("sha256").update(JSON.stringify([slug, BOXBOOK_URL, BOXBOOK_AGENT_KEY, BOXBOOK_AGENT_DIR])).digest("hex");
    return { env, binding, folder: BOXBOOK_AGENT_DIR, file };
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
