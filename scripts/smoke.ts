/**
 * MCP round trip: lists tools, reads the overview and the mail directory over streamable HTTP at /mcp.
 * Against wrangler dev (no Access on localhost, so no token needed):
 *   npx tsx scripts/smoke.ts
 * Against production: Access lets the service token through, and the API token picks the workspace.
 *   set -a; . ~/.config/boxbook/service-token.env; . ~/.config/boxbook/smoke-token.env; set +a
 *   BOXBOOK_URL=https://<your-domain> npx tsx scripts/smoke.ts
 * (smoke-token.env holds BOXBOOK_TOKEN=bbk_..., from npm run admin -- token create <workspace> smoke --remote)
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

const base = (process.env.BOXBOOK_URL ?? "http://localhost:8787").replace(/\/+$/, "");
const url = `${base}/mcp`;
const { BOXBOOK_TOKEN: token, CF_ACCESS_CLIENT_ID: id, CF_ACCESS_CLIENT_SECRET: secret } = process.env;
const headers: Record<string, string> = {
  ...(token ? { authorization: `Bearer ${token}` } : {}),
  ...(id && secret ? { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret } : {}),
};

async function main() {
  const client = new Client({ name: "boxbook-smoke", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  const { tools } = await client.listTools();
  console.log(`${url}\ntools (${tools.length}): ${tools.map((t) => t.name).join(", ")}`);
  const res = (await client.callTool({ name: "boxbook_overview", arguments: {} })) as { content: Array<{ text: string }> };
  console.log(res.content[0].text.split("\n").slice(0, 6).join("\n"));
  const dir = (await client.callTool({ name: "boxbook_mail", arguments: { action: "directory" } })) as { content: Array<{ text: string }> };
  console.log(`mail directory: ${dir.content[0].text.split("\n")[0]}`);
  await client.close();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
