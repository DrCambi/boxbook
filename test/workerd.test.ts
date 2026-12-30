/**
 * The real runtime: the Worker in workerd (wrangler's test harness), so nothing Node-only slips into
 * the request path. Everything else is tested in Node against the same handler.
 * Run: npm test
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { type WorkerHandle, createTestHarness } from "wrangler";
import { hashOwnerKey } from "../src/tokens";
import { AUD, BASE, CONFIG, TEAM, accessKeys } from "./helpers";

let h: ReturnType<typeof createTestHarness>;
let jwt: (email: string | null) => Promise<string>;
let w: WorkerHandle<{ DB: D1Database }>;

before(async () => {
  const keys = await accessKeys();
  jwt = keys.jwt;
  h = createTestHarness({ workers: [{ configPath: CONFIG, vars: { PUBLIC_URL: BASE, ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD, ACCESS_JWKS: keys.jwks } }] });
  await h.listen();
  w = h.getWorker<{ DB: D1Database }>();
  await w.applyD1Migrations("DB");
  const db = ((await w.getEnv()) as { DB: D1Database }).DB;
  await db.prepare("INSERT INTO workspace_emails (email, workspace) VALUES ('owner@example.com', 'main')").run();
});
after(async () => h?.close());

test("an Access-signed request reaches the tools in workerd", async () => {
  const res = await w.fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "Cf-Access-Jwt-Assertion": await jwt("owner@example.com") },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boxbook_overview", arguments: {} } }),
  });
  assert.equal(res.status, 200);
  assert.match(await res.text(), /You're in Main's Boxbook/);
  const none = await w.fetch(`${BASE}/mcp`, { method: "POST", body: "{}" });
  assert.equal(none.status, 403);
  await none.text();
});

test("the owner key is checked in workerd (its PBKDF2 caps the rounds)", async () => {
  const db = ((await w.getEnv()) as { DB: D1Database }).DB;
  await db.prepare("UPDATE workspaces SET agent_mode = 'strict', owner_key_hash = ?1 WHERE slug = 'main'").bind(await hashOwnerKey("pass-phrase")).run();
  const call = async (owner_key: string) => {
    const res = await w.fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "Cf-Access-Jwt-Assertion": await jwt("owner@example.com") },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boxbook_overview", arguments: { owner_key } } }),
    });
    return res.text();
  };
  assert.match(await call("pass-phrase"), /Main's Boxbook/);
  assert.match(await call("guess"), /That owner key is wrong/);
  await db.prepare("UPDATE workspaces SET agent_mode = 'light', owner_key_hash = NULL WHERE slug = 'main'").run();
});
