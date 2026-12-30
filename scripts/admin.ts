/**
 * Owner tasks that don't belong in an MCP tool: workspaces, their sign-in emails, API tokens and
 * encrypted notification settings. Runs SQL through wrangler with your own Cloudflare login, so nothing here
 * is reachable from the internet. Local D1 by default; add --remote for production.
 *
 *   npm run admin -- workspace list
 *   npm run admin -- workspace create <slug> --name <name> [--owner <email>] [--timezone <tz>]
 *   npm run admin -- workspace rename <from> <to>
 *   npm run admin -- workspace set <slug> [--name N] [--owner E] [--timezone TZ] [--digest-hour H] [--digest on|off]
 *   npm run admin -- email list <workspace>
 *   npm run admin -- email add <workspace> <email>        (moves it if it belongs to another workspace)
 *   npm run admin -- email remove <workspace> <email>     (not the workspace's last email)
 *   npm run admin -- token create <workspace> <label> [--expires 365d | --no-expiry] [--by <email>]
 *   npm run admin -- token list <workspace>
 *   npm run admin -- token revoke <token id>
 *   npm run admin -- agent list <workspace>               (slug, name, kind, status, last checked)
 *   npm run admin -- agent reset <workspace> <slug>       (a new agent key, shown once; the old one stops working; a revoked agent is live again, and one that had expired no longer expires)
 *   npm run admin -- secret keygen
 *   npm run admin -- secret set <workspace> <name> [--from-env VAR]   (else the value is read from stdin)
 *   npm run admin -- secret list <workspace>
 *   npm run admin -- secret delete <workspace> <name>
 *
 * `secret set` needs SECRETS_KEY in the environment (the same value as the Worker secret):
 *   set -a; . ~/.config/boxbook/secrets-key.env; set +a
 * Token, agent key and setting values are never passed on a command line: SQL goes through a temp
 * file readable only by you, and tokens are stored as SHA-256 only.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentExpired, normalizeEmail, runnerForKind } from "../src/db";
import { dateLabel } from "../src/format";
import { STARTER_OVERVIEW } from "../src/onboarding";
import { SECRET_NAMES, type SecretName, randomKey, sealSecret } from "../src/secrets";
import { DEFAULT_EXPIRY, hashToken, newAgentKey, newApiToken, parseExpiry } from "../src/tokens";

const argv = process.argv.slice(2);
const remote = argv.includes("--remote");
const DB = process.env.BOXBOOK_DB ?? "boxbook";
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name: string) => argv.includes(`--${name}`);
const flagValues = new Set(["name", "owner", "timezone", "digest-hour", "digest", "expires", "by", "from-env"].map((f) => argv.indexOf(`--${f}`) + 1).filter((i) => i > 0));
const [group, command, ...rest] = argv.filter((a, i) => !a.startsWith("--") && !flagValues.has(i));

const s = (v: unknown) => (v === undefined || v === null || v === "" ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);
const slugOk = (v: string) => /^[a-z0-9-]{2,40}$/.test(v);

function run(sql: string): void {
  const dir = mkdtempSync(join(tmpdir(), "boxbook-admin-"));
  const file = join(dir, "admin.sql");
  writeFileSync(file, sql, { mode: 0o600 });
  try {
    execFileSync("npx", ["wrangler", "d1", "execute", DB, remote ? "--remote" : "--local", "--file", file], { stdio: ["ignore", "ignore", "inherit"] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function query<T>(sql: string): T[] {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", DB, remote ? "--remote" : "--local", "--json", "--command", sql], { encoding: "utf8" });
  return (JSON.parse(out) as Array<{ results: T[] }>).flatMap((r) => r.results);
}

function need(v: string | undefined, what: string): string {
  if (!v) fail(`Missing ${what}. See the usage at the top of scripts/admin.ts.`);
  return v;
}

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function table(rows: Array<Record<string, unknown>>): void {
  if (!rows.length) return console.log("(none)");
  console.table(rows);
}

async function main() {
  const where = remote ? "production" : "local";
  switch (`${group} ${command}`) {
    case "workspace list":
      return table(query("SELECT slug, name, owner_email, timezone, digest_hour, digest_enabled FROM workspaces ORDER BY slug"));
    case "workspace create": {
      const slug = need(rest[0], "workspace slug");
      if (!slugOk(slug)) fail("A workspace slug is 2-40 lowercase letters, digits or dashes.");
      const owner = flag("owner") && normalizeEmail(flag("owner")!);
      run(
        [
          `INSERT INTO workspaces (slug, name, owner_email, timezone, agent_mode) VALUES (${s(slug)}, ${s(need(flag("name"), "--name"))}, ${s(owner)}, ${s(flag("timezone") ?? "America/New_York")}, 'light');`,
          owner ? `INSERT INTO workspace_emails (email, workspace) VALUES (${s(owner)}, ${s(slug)});` : "",
          `INSERT INTO docs (workspace, key, body) VALUES (${s(slug)}, 'overview', ${s(STARTER_OVERVIEW)});`,
        ].join("\n"),
      );
      return console.log(`Created workspace ${slug} (${where}). Its people connect to <PUBLIC_URL>/mcp; their sign-in email picks the workspace.`);
    }
    case "workspace rename": {
      const [from, to] = [need(rest[0], "current slug"), need(rest[1], "new slug")];
      if (!slugOk(to)) fail("A workspace slug is 2-40 lowercase letters, digits or dashes.");
      // Reminder settings are sealed with the workspace's slug, so they wouldn't open under a new one.
      const sealed = query<{ name: string }>(`SELECT name FROM workspace_secrets WHERE workspace = ${s(from)}`);
      if (sealed.length) {
        fail(`${from} has saved reminder settings (${sealed.map((r) => r.name).join(", ")}), and they can't be read under another name. Remove them first (secret delete ${from} <name>), rename, then enter them again at /settings.`);
      }
      const hooks = query<{ slug: string }>(`SELECT a.slug FROM agent_webhooks w JOIN agents a ON a.id = w.agent_id WHERE w.workspace = ${s(from)}`);
      if (hooks.length) fail(`${from} has saved webhooks (${hooks.map((r) => r.slug).join(", ")}), sealed the same way. Remove them at /settings, rename, then save them again.`);
      run(`DELETE FROM webhook_requests WHERE workspace = ${s(from)}; UPDATE workspaces SET slug = ${s(to)} WHERE slug = ${s(from)};`); // every workspace column follows (ON UPDATE CASCADE); a waiting request is sealed like a webhook, and the bot can send a new one
      console.log(`Renamed workspace ${from} to ${to} (${where}). The MCP URL stays <PUBLIC_URL>/mcp.`);
      return console.log(`If ${from} is listed in PROTECTED_WORKSPACES, change it to ${to} there and deploy.`);
    }
    case "workspace set": {
      const slug = need(rest[0], "workspace slug");
      const sets = [
        flag("name") && `name = ${s(flag("name"))}`,
        flag("owner") && `owner_email = ${s(normalizeEmail(flag("owner")!))}`,
        flag("timezone") && `timezone = ${s(flag("timezone"))}`,
        flag("digest-hour") && `digest_hour = ${Number(flag("digest-hour"))}`,
        flag("digest") && `digest_enabled = ${flag("digest") === "on" ? 1 : 0}`,
      ].filter(Boolean);
      if (!sets.length) fail("Nothing to set.");
      run(`UPDATE workspaces SET ${sets.join(", ")} WHERE slug = ${s(slug)};`);
      return console.log(`Updated workspace ${slug} (${where}).`);
    }
    case "email list":
      return table(query(`SELECT email, verified_at, created_at FROM workspace_emails WHERE workspace = ${s(need(rest[0], "workspace"))} ORDER BY email`));
    case "email add": {
      const [ws, email] = [need(rest[0], "workspace"), normalizeEmail(need(rest[1], "email"))];
      run(`INSERT INTO workspace_emails (email, workspace) VALUES (${s(email)}, ${s(ws)}) ON CONFLICT (email) DO UPDATE SET workspace = excluded.workspace;`);
      return console.log(`${email} now signs in to ${ws} (${where}). The Cloudflare Access policy must allow it too.`);
    }
    case "email remove": {
      const [ws, email] = [need(rest[0], "workspace"), normalizeEmail(need(rest[1], "email"))];
      const left = query<{ n: number }>(`SELECT COUNT(*) AS n FROM workspace_emails WHERE workspace = ${s(ws)} AND email <> ${s(email)}`)[0]?.n ?? 0;
      if (!left) fail(`${email} is ${ws}'s last email; add another first.`);
      run(`DELETE FROM workspace_emails WHERE workspace = ${s(ws)} AND email = ${s(email)};`);
      return console.log(`Removed ${email} from ${ws} (${where}). It gets a new empty Boxbook if it signs in again.`);
    }
    case "token create": {
      const [ws, label] = [need(rest[0], "workspace"), need(rest[1], "label")];
      if (has("no-expiry") && flag("expires")) fail("Pass --expires or --no-expiry, not both.");
      const expires = has("no-expiry") ? null : new Date(Date.now() + parseExpiry(flag("expires") ?? DEFAULT_EXPIRY)).toISOString();
      const token = newApiToken();
      const id = `tok_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
      run(
        `INSERT INTO api_tokens (id, workspace, label, token_hash, created_by, expires_at) VALUES (${s(id)}, ${s(ws)}, ${s(label)}, ${s(await hashToken(token))}, ${s(flag("by"))}, ${s(expires)});`,
      );
      console.log(`API token "${label}" for workspace ${ws} (${id}, ${where}).`);
      console.log(expires ? `Expires: ${dateLabel(expires.slice(0, 10))}. The overview and digest warn 14 days before.` : "Expires: never (revoke it with token revoke).");
      console.log(`Shown once; store it now. Send it as "Authorization: Bearer <token>" to <PUBLIC_URL>/mcp (the token picks the workspace).\n${token}`);
      return;
    }
    case "token list":
      return table(
        query<Record<string, unknown>>(`SELECT id, label, created_by, created_at, expires_at, last_used_at, revoked_at FROM api_tokens WHERE workspace = ${s(need(rest[0], "workspace"))} ORDER BY created_at`).map(
          (t) => ({ ...t, status: t.revoked_at ? "revoked" : t.expires_at && String(t.expires_at) < new Date().toISOString() ? "expired" : "live" }),
        ),
      );
    case "token revoke": {
      const id = need(rest[0], "token id");
      run(`UPDATE api_tokens SET revoked_at = ${s(new Date().toISOString())} WHERE id = ${s(id)} AND revoked_at IS NULL;`);
      return console.log(`Revoked ${id} (${where}). It stops working on the next request.`);
    }
    case "agent list":
      return table(
        query<Record<string, unknown>>(`SELECT slug, name, kind, approved_at, revoked_at, expires_at, last_checked_at, wake_runner FROM agents WHERE workspace = ${s(need(rest[0], "workspace"))} ORDER BY slug`).map((a) => ({
          slug: a.slug,
          name: a.name,
          kind: a.kind,
          status: agentExpired(a as { expires_at: string | null; revoked_at: string | null }, new Date().toISOString()) ? "expired" : a.revoked_at ? "revoked" : a.approved_at ? "approved" : "pending",
          expires: a.expires_at ?? "never",
          wake: a.wake_runner === "off" ? "off" : runnerForKind(String(a.kind ?? "")),
          last_checked: a.last_checked_at ?? "never",
        })),
      );
    case "agent reset": {
      const [ws, slug] = [need(rest[0], "workspace"), need(rest[1], "agent slug")];
      const found = query<{ id: string; revoked_at: string | null }>(`SELECT id, revoked_at FROM agents WHERE workspace = ${s(ws)} AND slug = ${s(slug)}`)[0];
      if (!found) fail(`No agent [${slug}] in ${ws}. See: npm run admin -- agent list ${ws}`);
      const key = newAgentKey();
      run(`UPDATE agents SET key_hash = ${s(await hashToken(key))}, revoked_at = NULL, expires_at = CASE WHEN expires_at <= ${s(new Date().toISOString())} THEN NULL ELSE expires_at END WHERE id = ${s(found.id)};`);
      console.log(`New key for agent [${slug}] in ${ws} (${where}). The old key stopped working.${found.revoked_at ? " The agent was revoked; it is live again." : ""}`);
      console.log(`Shown once; hand it to the agent to keep in its project memory.\n${key}`);
      return;
    }
    case "secret keygen":
      return console.log(`SECRETS_KEY=${randomKey()}\nKeep it in ~/.config/boxbook/secrets-key.env (chmod 600) and set it on the Worker: npx wrangler secret put SECRETS_KEY`);
    case "secret set": {
      const [ws, name] = [need(rest[0], "workspace"), need(rest[1], "setting name")];
      if (!(SECRET_NAMES as readonly string[]).includes(name)) fail(`Unknown setting ${name}. One of: ${SECRET_NAMES.join(", ")}.`);
      const key = need(process.env.SECRETS_KEY, "SECRETS_KEY in the environment");
      const fromEnv = flag("from-env");
      const value = (fromEnv ? process.env[fromEnv] : readFileSync(0, "utf8"))?.trim();
      if (!value) fail(fromEnv ? `${fromEnv} is empty or unset.` : "No value on stdin.");
      const sealed = await sealSecret(key, ws, name as SecretName, value);
      run(
        `INSERT INTO workspace_secrets (workspace, name, value, updated_at) VALUES (${s(ws)}, ${s(name)}, ${s(sealed)}, ${s(new Date().toISOString())}) ON CONFLICT (workspace, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at;`,
      );
      return console.log(`Set ${name} for ${ws} (${where}, encrypted).`);
    }
    case "secret list":
      return table(query(`SELECT name, updated_at FROM workspace_secrets WHERE workspace = ${s(need(rest[0], "workspace"))} ORDER BY name`));
    case "secret delete": {
      const [ws, name] = [need(rest[0], "workspace"), need(rest[1], "setting name")];
      run(`DELETE FROM workspace_secrets WHERE workspace = ${s(ws)} AND name = ${s(name)};`);
      return console.log(`Deleted ${name} for ${ws} (${where}).`);
    }
    default:
      fail("Unknown command. See the usage at the top of scripts/admin.ts.");
  }
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
