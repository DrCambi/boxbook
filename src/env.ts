import type { Transport } from "./client";
import type { AgentRow, Store, Workspace } from "./store";

export interface Env {
  DB: D1Database;

  // Canonical public origin, no trailing slash. Everyone's MCP address is PUBLIC_URL/mcp.
  PUBLIC_URL: string;

  // The Cloudflare Access app in front of the whole hostname (Managed OAuth signs everyone in). Blank in
  // .dev.vars: only localhost works, signed in as dev@localhost.
  ACCESS_TEAM_DOMAIN: string;
  ACCESS_AUD: string;
  // Tests only, honored on localhost: the Access signing keys as a JWKS (JSON), instead of fetching them.
  ACCESS_JWKS?: string;


  // Encrypts per-workspace notification settings (workspace_secrets): 32 random bytes, base64url.
  SECRETS_KEY?: string;

  // boxbook_history names for clients: {"<oauth client id | api token label | MCP client name>": "label"}
  ACTOR_LABELS?: string;

  // Workspaces /settings can't delete (comma-separated slugs), unless FORCE_DELETE_PROTECTED is "true".
  PROTECTED_WORKSPACES?: string;
  FORCE_DELETE_PROTECTED?: string;

  // Per-workspace caps (defaults in src/limits.ts): rows a workspace may hold, archived ones included,
  // and MCP requests per minute.
  MAX_BOXES?: string;
  MAX_CONTACTS?: string;
  MAX_NOTES?: string;
  MAX_PLAYBOOKS?: string;
  MAX_AGENTS?: string;
  MAX_MAIL?: string;
  MAX_REQUESTS_PER_MINUTE?: string;

  // "Gone quiet" windows in days by contact role, JSON, e.g. {"customer":10,"lead":10,"partner":21}. Missing role = no nudge.
  FOLLOWUP_DEFAULTS?: string;

  // The source code /settings links to (AGPL section 13). Default: the upstream repo. Point it at your
  // copy if you run a changed Boxbook for other people.
  SOURCE_URL?: string;
}

export const UPSTREAM_SOURCE = "https://github.com/DrCambi/boxbook";
export const sourceUrl = (env: Pick<Env, "SOURCE_URL">): string => (env.SOURCE_URL || UPSTREAM_SOURCE).replace(/\/+$/, "");
export const antigravityMailmanDocsUrl = (env: Pick<Env, "SOURCE_URL">): string =>
  `${sourceUrl(env)}/blob/main/docs/ANTIGRAVITY-MAILMAN.md`;

/** What tools may see of the environment: no database binding and no keys. */
export type ToolEnv = Omit<Env, "DB" | "SECRETS_KEY" | "ACCESS_JWKS">;

/** Per-request context handed to every tool. All data access goes through `store`, scoped to `workspace`. */
export interface ToolContext {
  env: ToolEnv;
  store: Store;
  workspace: Workspace;
  user: string; // member's email, token:<label>, or system
  client?: string; // which client made the request ("Claude Code", ...), see src/client.ts
  transport?: Transport; // verified vs. declared transport behind the call, see src/client.ts
  now: () => Date;
  agent?: AgentRow; // the agent behind an agent key, when the caller holds one
  agentKeyHash?: string; // the hash of the key that proved `agent`: rotate replaces that key and no other
  owner?: boolean; // the caller proved the workspace owner key
  bearerAgent?: boolean; // the request came in with an agent key (bba_...), or as a mailman sign-in with its key
  mailSent?: () => void; // mail was just delivered: wake the bots it is for, in the background (src/wake.ts)
  webhookSetup?: (agent: AgentRow, url?: string, locked?: string) => Promise<string>; // a bot's own webhook (src/webhook-setup.ts); absent without SECRETS_KEY
  registerOnly?: string; // a mailman sign-in without a key: it may only register this address
}
