/**
 * The data-access layer. Every SQL statement the app runs lives in this file, and every one that
 * touches workspace data is scoped to one workspace: in a Store, ?1 is always the workspace slug.
 * Tools, the agenda, reminders and the digest call these methods and never write SQL.
 *
 * The functions at the bottom (workspaces, members, API tokens, secrets) are the registry the
 * router and cron use to find a workspace before there is a Store.
 */
import { type BoxRow, type ContactRow, type Entity, type TaskRow, UserError, type WakeRunner, agentExpired, needle, slugify } from "./db";
import { EXPORT_TABLES, type ExportData, type Row, scrubRows } from "./export";
import { PLAYBOOK_FIELDS, type PlaybookRow } from "./playbooks";
import { NO_ANSWER, WAKES_PER_DAY } from "./wake";

/** A bot's webhook, url and key sealed (src/wake.ts). */
export interface WebhookRow {
  agent_id: string;
  url: string;
  key: string;
  tried_at: string | null;
  result: string;
}

/** A bot's row in webhook_requests: the lock it was last given, and its request if one waits (src/webhook-setup.ts). */
export interface WebhookRequestRow {
  setup: string | null;
  setup_until: string;
  hour: string;
  asks: number;
  request_id: string | null;
}
/** A request the owner can answer now, url and key sealed. */
export type WaitingWebhook = { request_id: string; agent_id: string; slug: string; name: string; tail: string; submitted_at: string; url: string; key: string; wake_runner: WakeRunner; replaces: number };

export interface Workspace {
  slug: string;
  name: string;
  owner_email: string | null;
  timezone: string;
  digest_hour: number;
  digest_enabled: number;
  /** light: no key asked. standard: a key for the heavy actions. signed: a key for every change. strict: for every call. */
  agent_mode: "light" | "standard" | "signed" | "strict";
  owner_key_hash: string | null;
}

export type AgentRow = {
  id: string;
  slug: string;
  name: string;
  kind: string;
  purpose: string;
  place: string;
  status: string;
  created_by: string | null;
  created_at: string;
  approved_at: string | null;
  last_checked_at: string | null;
  last_seen_at: string | null;
  revoked_at: string | null;
  wake_runner: WakeRunner;
  /** One of AGENT_ROLES, or "". */
  role: string;
  /** When the owner confirmed the role at /settings; null while it is the agent's own claim. */
  role_confirmed_at: string | null;
  /** The agent's own choice: `available` or `questions`. What is shown also counts busy and offline (`availabilityOf`). */
  availability: string;
  /** A temporary agent's end; null for one that never expires. Past it, the agent counts as revoked (`expireAgents`). */
  expires_at: string | null;
};
const AGENT_COLS = "id, slug, name, kind, purpose, place, status, created_by, created_at, approved_at, last_checked_at, last_seen_at, revoked_at, wake_runner, role, role_confirmed_at, availability, expires_at";

export interface Who {
  /** Email of the signed-in member, `token:<label>` for an API token, or `system` for the cron. */
  user: string;
  /** Which client made the request ("Claude", "Claude Code", ...), for boxbook_history. */
  client?: string;
  /** Slug of the agent making the request (agent key), merged into every audit event's data. */
  agent?: string;
  /** Which app install made the request (the start of its Access OAuth client ID), merged into every audit event's data. */
  app?: string;
  now: () => Date;
}

export type TaskWithRefs = TaskRow & { box_slug: string | null; contact_slug: string | null };
export type NoteRow = { id: string; box_id: string | null; contact_id: string | null; body: string; source: string; external: number; occurred_at: string; archived_at: string | null };
export type LinkRow = { id: string; box_id: string | null; contact_id: string | null; kind: string; ref: string; title: string | null; summary: string | null; checked_at: string | null; archived_at: string | null };
export interface EventRow {
  id: number;
  at: string;
  actor: string | null;
  client: string | null;
  action: string;
  entity: string;
  entity_id: string;
  data: string | null;
}

/** How long a bot's webhook request waits for the owner. */
const WEBHOOK_REQUEST_MS = 7 * 86_400_000;
const REPLACE_WEBHOOK = "ON CONFLICT (workspace, agent_id) DO UPDATE SET url = excluded.url, key = excluded.key, attempt = NULL, fails = 0";
/** A webhook request the owner can answer, ?2 being now and ?3 a week ago: sent in the last 7 days by a live, approved bot. */
const WAITING_WEBHOOK = `FROM webhook_requests r JOIN agents a ON a.id = r.agent_id WHERE r.workspace = ?1 AND r.submitted_at > ?3
  AND a.kind = 'bot' AND a.approved_at IS NOT NULL AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?2)`;

/** With b/c joined as in TASK_SELECT: a task on an archived box or contact is quiet (no reminders, agenda or digest). */
const LIVE_TASK = "b.archived_at IS NULL AND c.archived_at IS NULL";
const TASK_SELECT = `SELECT t.*, b.slug AS box_slug, c.slug AS contact_slug
  FROM tasks t LEFT JOIN boxes b ON b.id = t.box_id LEFT JOIN contacts c ON c.id = t.contact_id`;
const ACTIVE_BOX = "b.archived_at IS NULL AND b.status NOT IN ('done','cancelled','on-hold')";
const TABLES = { box: "boxes", contact: "contacts", task: "tasks", note: "notes", link: "links", playbook: "playbooks", agent: "agents", mail: "mail" } as const;
type TableEntity = keyof typeof TABLES;

/** Parameters after ?1: p(value) appends one and returns its placeholder. */
function params(ws: string) {
  const binds: unknown[] = [ws];
  return { binds, p: (v: unknown) => (binds.push(v), `?${binds.length}`) };
}

/** A conversation in a mailbox's list, with its newest message. */
export type ThreadRow = { thread_id: string; subject: string; body: string; from_agent: string; at: string; unread: number };

export class Store {
  constructor(
    private readonly db: D1Database,
    readonly ws: string,
    readonly who: Who,
  ) {}

  /** A statement with ?1 bound to this workspace; number your own parameters from ?2. */
  private q(sql: string, ...binds: unknown[]): D1PreparedStatement {
    return this.db.prepare(sql).bind(this.ws, ...binds);
  }

  /** Run statements from this Store's methods together, in one transaction; their results in order. */
  async batch(stmts: D1PreparedStatement[]): Promise<D1Result[]> {
    return stmts.length ? this.db.batch(stmts) : [];
  }

  // ------------------------------------------------------------------ history (audit)

  /** The audit event for a write; add it to the same batch as the change. */
  audit(action: string, entity: Entity, entityId: string, data?: unknown): D1PreparedStatement {
    return this.q(
      "INSERT INTO events (workspace, at, actor, client, action, entity, entity_id, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
      this.who.now().toISOString(),
      this.who.user,
      this.who.client ?? null,
      action,
      entity,
      entityId,
      this.auditData(data),
    );
  }

  private auditData(data: unknown): string | null {
    const stamp = { ...(this.who.agent ? { agent: this.who.agent } : {}), ...(this.who.app ? { app: this.who.app } : {}) };
    if (!Object.keys(stamp).length) return data === undefined ? null : JSON.stringify(data);
    if (data === undefined || (typeof data === "object" && data !== null && !Array.isArray(data))) return JSON.stringify({ ...(data as object | undefined), ...stamp });
    return JSON.stringify({ value: data, ...stamp });
  }

  async events(f: { since?: string | null; boxId?: string; contactId?: string; limit: number }): Promise<EventRow[]> {
    const { binds, p } = params(this.ws);
    const where = ["e.workspace = ?1"];
    if (f.since) where.push(`e.at >= ${p(f.since)}`);
    if (f.boxId) {
      const x = p(f.boxId);
      where.push(`((e.entity = 'box' AND e.entity_id = ${x}) OR t.box_id = ${x} OR n.box_id = ${x} OR l.box_id = ${x} OR (e.action = 'fire' AND json_extract(e.data, '$.box_id') = ${x}))`);
    }
    if (f.contactId) {
      const y = p(f.contactId);
      where.push(`((e.entity = 'contact' AND e.entity_id = ${y}) OR t.contact_id = ${y} OR n.contact_id = ${y} OR l.contact_id = ${y})`);
    }
    const rows = await this.db
      .prepare(
        `SELECT e.* FROM events e
         LEFT JOIN tasks t ON e.entity = 'task' AND t.id = e.entity_id
         LEFT JOIN notes n ON e.entity = 'note' AND n.id = e.entity_id
         LEFT JOIN links l ON e.entity = 'link' AND l.id = e.entity_id
         WHERE ${where.join(" AND ")} ORDER BY e.id DESC LIMIT ${f.limit}`,
      )
      .bind(...binds)
      .all<EventRow>();
    return rows.results;
  }

  event(id: number): Promise<EventRow | null> {
    return this.q("SELECT * FROM events WHERE workspace = ?1 AND id = ?2", id).first<EventRow>();
  }

  /** The undo event for event #id, if it was undone. */
  undoOf(id: number): Promise<{ id: number } | null> {
    return this.q("SELECT id FROM events WHERE workspace = ?1 AND action = 'undo' AND json_extract(data, '$.event') = ?2", id).first<{ id: number }>();
  }

  /** id -> display fields, for history lines. D1 allows 100 bound parameters, so ids go in chunks. */
  async namesFor<T extends { id: string }>(entity: TableEntity, cols: string, idSet: Set<string>): Promise<T[]> {
    const ids = [...idSet];
    const out: T[] = [];
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const list = chunk.map((_, j) => `?${j + 2}`).join(",");
      out.push(...(await this.q(`SELECT id, ${cols} FROM ${TABLES[entity]} WHERE workspace = ?1 AND id IN (${list})`, ...chunk).all<T>()).results);
    }
    return out;
  }

  /** The whole row of a box, contact, task, note or link, for undo. */
  row(entity: TableEntity, id: string): Promise<Record<string, unknown> | null> {
    return this.q(`SELECT * FROM ${TABLES[entity]} WHERE workspace = ?1 AND id = ?2`, id).first<Record<string, unknown>>();
  }

  /** Set columns on a row (undo). Column names come from the *_FIELDS lists, never from input. */
  setColumns(entity: TableEntity, id: string, values: Record<string, unknown>, touch: boolean): D1PreparedStatement {
    const cols = Object.keys(values);
    const touched = touch ? `, updated_at = ?${cols.length + 3}` : "";
    return this.q(
      `UPDATE ${TABLES[entity]} SET ${cols.map((c, i) => `${c} = ?${i + 3}`).join(", ")}${touched} WHERE workspace = ?1 AND id = ?2`,
      id,
      ...cols.map((c) => values[c]),
      ...(touch ? [this.who.now().toISOString()] : []),
    );
  }

  setArchived(entity: "box" | "contact" | "note" | "link" | "playbook", id: string, at: string | null): D1PreparedStatement {
    return this.q(`UPDATE ${TABLES[entity]} SET archived_at = ?3 WHERE workspace = ?1 AND id = ?2`, id, at);
  }

  /** Rows of a kind in this workspace, archived included (for the caps in src/limits.ts). */
  async count(kind: "boxes" | "contacts" | "notes" | "tasks" | "playbooks" | "agents" | "mail"): Promise<number> {
    const table = { boxes: "boxes", contacts: "contacts", notes: "notes", tasks: "tasks", playbooks: "playbooks", agents: "agents", mail: "mail" }[kind];
    return (await this.q(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace = ?1`).first<{ n: number }>())?.n ?? 0;
  }

  // ------------------------------------------------------------------ idempotency

  /**
   * Run `fn` once per key; a retry gets the first run's result. A write that must never happen twice puts
   * `claim(result)` first in its own batch: of two calls at the same moment, one batch then fails whole and
   * returns the other's result. All keyed callers claim before their first write.
   */
  async idempotent(tool: string, key: string | undefined, fn: (claim: (result: string) => D1PreparedStatement[]) => Promise<string>): Promise<string> {
    if (!key) return fn(() => []);
    const k = `${tool}:${key}`;
    // A key guards against a retry, so it holds for a day: later the same key is a new call.
    const now = this.who.now();
    const since = new Date(now.getTime() - IDEMPOTENCY_MS).toISOString();
    const earlier = async () => {
      const hit = await this.q("SELECT result FROM idempotency WHERE workspace = ?1 AND key = ?2 AND created_at > ?3", k, since).first<{ result: string }>();
      return hit && `${hit.result}\n(already done earlier with this idempotency_key; nothing changed)`;
    };
    const done = await earlier();
    if (done) return done;
    const claim = (result: string) => {
      return [
        this.q("DELETE FROM idempotency WHERE workspace = ?1 AND key = ?2 AND created_at <= ?3", k, since),
        this.q("INSERT INTO idempotency (workspace, key, result, created_at) VALUES (?1, ?2, ?3, ?4)", k, result, now.toISOString()),
      ];
    };
    try {
      return await fn(claim);
    } catch (err) {
      // A racing winner may have changed what validation saw even before claim().
      const winner = await earlier();
      if (winner) return winner;
      throw err;
    }
  }

  /** Use the same claim as mail. Preparing a write must not commit anything outside this batch. */
  async idempotentWrite(tool: string, key: string | undefined, prepare: () => Promise<{
    stmts: D1PreparedStatement[];
    result: string;
    fires?: { taskId: string; line: string; index: number }[];
  }>): Promise<string> {
    return this.idempotent(tool, key, async (claim) => {
      const { stmts, result, fires = [] } = await prepare();
      const batch = [...claim(result), ...stmts];
      // Only triggers that actually inserted their proposed task belong in the cached response.
      if (key && fires.length) batch.push(this.q(
        `UPDATE idempotency SET result = result || COALESCE((
           SELECT group_concat(char(10) || json_extract(f.value, '$.line'), '' ORDER BY f.key)
           FROM json_each(?3) f JOIN tasks t ON t.workspace = ?1 AND t.id = json_extract(f.value, '$.taskId')
         ), '') WHERE workspace = ?1 AND key = ?2 RETURNING result`,
        `${tool}:${key}`, JSON.stringify(fires),
      ));
      const rows = await this.batch(batch);
      if (key && fires.length) return (rows.at(-1)!.results[0] as { result: string }).result;
      return [result, ...fires.filter((f) => rows[f.index].meta.changes).map((f) => f.line)].join("\n");
    });
  }

  // ------------------------------------------------------------------ meta

  async meta(key: string): Promise<string | null> {
    return (await this.q("SELECT value FROM meta WHERE workspace = ?1 AND key = ?2", key).first<{ value: string }>())?.value ?? null;
  }

  async setMeta(key: string, value: string): Promise<void> {
    await this.q("INSERT INTO meta (workspace, key, value) VALUES (?1, ?2, ?3) ON CONFLICT(workspace, key) DO UPDATE SET value = ?3", key, value).run();
  }

  /** The names people gave their chats, by thread. */
  async chatNames(): Promise<Record<string, string>> {
    const rows = (await this.q("SELECT substr(key, 11) AS id, value FROM meta WHERE workspace = ?1 AND substr(key, 1, 10) = 'chat_name:'").all<{ id: string; value: string }>()).results;
    return Object.fromEntries(rows.map((r) => [r.id, r.value]));
  }

  /** Name a chat; "" takes the name away. */
  nameChat(id: string, name: string): D1PreparedStatement {
    return name
      ? this.q("INSERT INTO meta (workspace, key, value) VALUES (?1, ?2, ?3) ON CONFLICT(workspace, key) DO UPDATE SET value = ?3", `chat_name:${id}`, name)
      : this.q("DELETE FROM meta WHERE workspace = ?1 AND key = ?2", `chat_name:${id}`);
  }

  /** Set key to value unless it already is; false when it already was (someone else claimed it). */
  async claimMeta(key: string, value: string): Promise<boolean> {
    const r = await this.q(
      `INSERT INTO meta (workspace, key, value) VALUES (?1, ?2, ?3)
       ON CONFLICT(workspace, key) DO UPDATE SET value = excluded.value WHERE meta.value <> excluded.value`,
      key,
      value,
    ).run();
    return !!r.meta.changes;
  }

  /** Undo claimMeta: put back `prev` (or remove the key) if it still holds `value`. */
  async releaseMeta(key: string, value: string, prev: string | null): Promise<void> {
    await (prev !== null
      ? this.q("UPDATE meta SET value = ?4 WHERE workspace = ?1 AND key = ?2 AND value = ?3", key, value, prev)
      : this.q("DELETE FROM meta WHERE workspace = ?1 AND key = ?2 AND value = ?3", key, value)
    ).run();
  }

  // ------------------------------------------------------------------ overview and businesses

  overview(): Promise<{ body: string; updated_at: string } | null> {
    return this.q("SELECT body, updated_at FROM docs WHERE workspace = ?1 AND key = 'overview'").first<{ body: string; updated_at: string }>();
  }

  putOverview(body: string): D1PreparedStatement {
    return this.q(
      "INSERT INTO docs (workspace, key, body, updated_at) VALUES (?1, 'overview', ?2, ?3) ON CONFLICT(workspace, key) DO UPDATE SET body = ?2, updated_at = ?3",
      body,
      this.who.now().toISOString(),
    );
  }

  async businesses(): Promise<Array<{ slug: string; name: string; summary: string | null; active: number }>> {
    const rows = await this.q(
      `SELECT s.slug, s.name, s.summary,
         (SELECT COUNT(*) FROM boxes b WHERE b.workspace = ?1 AND b.business = s.slug AND b.archived_at IS NULL AND b.status NOT IN ('done','cancelled')) AS active
       FROM businesses s WHERE s.workspace = ?1 AND s.archived_at IS NULL ORDER BY s.slug`,
    ).all<{ slug: string; name: string; summary: string | null; active: number }>();
    return rows.results;
  }

  /** Add or rename a business; saving an archived one brings it back. */
  upsertBusiness(slug: string, name: string, summary: string | null): D1PreparedStatement {
    return this.q(
      "INSERT INTO businesses (workspace, slug, name, summary) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(workspace, slug) DO UPDATE SET name = ?3, summary = COALESCE(?4, summary), archived_at = NULL",
      slug,
      name,
      summary,
    );
  }

  business(slug: string): Promise<{ slug: string; name: string; summary: string | null; archived_at: string | null } | null> {
    return this.q("SELECT slug, name, summary, archived_at FROM businesses WHERE workspace = ?1 AND slug = ?2", slug).first();
  }

  /** Set a business's name, summary or archived_at (undo). */
  setBusiness(slug: string, values: Record<string, unknown>): D1PreparedStatement {
    const cols = Object.keys(values).filter((c) => ["name", "summary", "archived_at"].includes(c));
    return this.q(`UPDATE businesses SET ${cols.map((c, i) => `${c} = ?${i + 3}`).join(", ")} WHERE workspace = ?1 AND slug = ?2`, slug, ...cols.map((c) => values[c]));
  }

  /** The business slug, if it exists in this workspace; else an error listing the known ones. */
  async ensureBusiness(slug: string | undefined | null): Promise<string | null> {
    if (!slug) return null;
    const s = slugify(slug);
    const row = await this.q("SELECT slug FROM businesses WHERE workspace = ?1 AND slug = ?2 AND archived_at IS NULL", s).first<{ slug: string }>();
    if (row) return row.slug;
    const all = await this.q("SELECT slug FROM businesses WHERE workspace = ?1 AND archived_at IS NULL ORDER BY slug").all<{ slug: string }>();
    const list = all.results.map((b) => b.slug).join(", ") || "(none yet)";
    throw new UserError(`Unknown business "${slug}". Known: ${list}. Add new ones with boxbook_update_overview's business field.`);
  }

  // ------------------------------------------------------------------ references

  /** Find a free slug in this workspace by suffixing -2, -3, ... */
  async uniqueSlug(table: "boxes" | "contacts" | "playbooks", base: string): Promise<string> {
    const root = slugify(base);
    const rows = await this.q(`SELECT slug FROM ${table} WHERE workspace = ?1 AND (slug = ?2 OR substr(slug, 1, length(?3)) = ?3)`, root, `${root}-`).all<{ slug: string }>();
    const taken = new Set(rows.results.map((r) => r.slug));
    if (!taken.has(root)) return root;
    for (let i = 2; i < 1000; i++) if (!taken.has(`${root}-${i}`)) return `${root}-${i}`;
    return `${root}-${crypto.randomUUID().slice(0, 6)}`;
  }

  /**
   * Resolve a human reference (id, slug, or name/title) to exactly one row. Ambiguity is an error
   * with the candidates listed, so the agent can ask the owner.
   */
  private async resolve<T extends { id: string; slug: string }>(
    table: "boxes" | "contacts" | "playbooks",
    label: "box" | "contact" | "playbook",
    nameCol: "title" | "name",
    ref: string,
    opts: { includeArchived?: boolean } = {},
  ): Promise<T> {
    const r = ref.trim();
    if (!r) throw new UserError(`Empty ${label} reference.`);
    const live = opts.includeArchived ? "" : "AND archived_at IS NULL";
    // The exact id or slug names one record, whatever others are titled. (A title is still ambiguous when two share it.)
    const named = await this.q(`SELECT * FROM ${table} WHERE workspace = ?1 AND (id = ?2 OR slug = ?2) ${live} LIMIT 1`, r).first<T>();
    if (named) return named;
    const exact = await this.q(
      `SELECT * FROM ${table} WHERE workspace = ?1 AND (id = ?2 OR slug = ?2 OR slug = ?3 OR lower(${nameCol}) = lower(?2)) ${live} LIMIT 2`,
      r,
      slugify(r),
    ).all<T>();
    if (exact.results.length === 1) return exact.results[0];
    const fuzzy = await this.q(
      `SELECT * FROM ${table} WHERE workspace = ?1 AND (instr(lower(${nameCol}), ?2) > 0 OR instr(slug, ?3) > 0) ${live} LIMIT 6`,
      needle(r),
      slugify(r),
    ).all<T & Record<string, string>>();
    if (fuzzy.results.length === 1) return fuzzy.results[0];
    if (fuzzy.results.length === 0 && exact.results.length === 0) {
      throw new UserError(`No ${label} matches "${r}". Try boxbook_search, or create it.`);
    }
    const pool = (exact.results.length ? exact.results : fuzzy.results) as Array<Record<string, string>>;
    const names = pool.map((c) => `${c[nameCol]} (${c.slug})`).join("; ");
    throw new UserError(`"${r}" matches several ${label === "box" ? "boxes" : `${label}s`}: ${names}. Pass the slug.`);
  }

  resolveBox(ref: string, opts?: { includeArchived?: boolean }): Promise<BoxRow> {
    return this.resolve<BoxRow>("boxes", "box", "title", ref, opts);
  }

  resolveContact(ref: string, opts?: { includeArchived?: boolean }): Promise<ContactRow> {
    return this.resolve<ContactRow>("contacts", "contact", "name", ref, opts);
  }

  resolvePlaybook(ref: string, opts?: { includeArchived?: boolean }): Promise<PlaybookRow> {
    return this.resolve<PlaybookRow>("playbooks", "playbook", "title", ref, opts);
  }

  // ------------------------------------------------------------------ playbooks

  async playbooks(f: { includeDisabled?: boolean; includeArchived?: boolean } = {}): Promise<PlaybookRow[]> {
    const rows = await this.q(
      `SELECT * FROM playbooks WHERE workspace = ?1 ${f.includeArchived ? "" : "AND archived_at IS NULL"} ${f.includeDisabled ? "" : "AND enabled = 1"} ORDER BY title`,
    ).all<PlaybookRow>();
    return rows.results;
  }

  insertPlaybook(p: PlaybookRow): D1PreparedStatement {
    const row = p as unknown as Record<string, unknown>;
    return this.q(
      `INSERT INTO playbooks (workspace, id, slug, ${PLAYBOOK_FIELDS.join(", ")}, created_at, updated_at)
       VALUES (?1, ?2, ?3, ${PLAYBOOK_FIELDS.map((_, i) => `?${i + 4}`).join(", ")}, ?${PLAYBOOK_FIELDS.length + 4}, ?${PLAYBOOK_FIELDS.length + 4})`,
      p.id,
      p.slug,
      ...PLAYBOOK_FIELDS.map((f) => row[f]),
      p.created_at,
    );
  }

  updatePlaybook(p: PlaybookRow): D1PreparedStatement {
    const row = p as unknown as Record<string, unknown>;
    return this.q(
      `UPDATE playbooks SET ${PLAYBOOK_FIELDS.map((f, i) => `${f} = ?${i + 3}`).join(", ")}, updated_at = ?${PLAYBOOK_FIELDS.length + 3} WHERE workspace = ?1 AND id = ?2`,
      p.id,
      ...PLAYBOOK_FIELDS.map((f) => row[f]),
      p.updated_at,
    );
  }

  /** Live playbooks attached to a box. */
  async boxPlaybooks(boxId: string): Promise<PlaybookRow[]> {
    const rows = await this.q(
      `SELECT p.* FROM box_playbooks bp JOIN playbooks p ON p.id = bp.playbook_id
       WHERE bp.workspace = ?1 AND bp.box_id = ?2 AND p.archived_at IS NULL ORDER BY p.title`,
      boxId,
    ).all<PlaybookRow>();
    return rows.results;
  }

  /** Live boxes a playbook is attached to. */
  async playbookBoxes(playbookId: string): Promise<BoxRow[]> {
    const rows = await this.q(
      `SELECT b.* FROM box_playbooks bp JOIN boxes b ON b.id = bp.box_id
       WHERE bp.workspace = ?1 AND bp.playbook_id = ?2 AND b.archived_at IS NULL ORDER BY b.updated_at DESC LIMIT 25`,
      playbookId,
    ).all<BoxRow>();
    return rows.results;
  }

  /**
   * The rows linking boxes to contacts and playbooks, for recording exactly what an update attached
   * or detached, and for undo. `row` holds box_id, contact_id or playbook_id, relation, created_at.
   */
  async linkRows(table: LinkTable, boxId: string): Promise<LinkRowData[]> {
    return (await this.q(`SELECT * FROM ${table} WHERE workspace = ?1 AND box_id = ?2`, boxId).all<LinkRowData>()).results.map(({ workspace: _w, ...r }) => r as LinkRowData);
  }

  async linkRowExists(table: LinkTable, row: LinkRowData): Promise<boolean> {
    const keys = linkKeys(table);
    return !!(await this.q(`SELECT 1 AS x FROM ${table} WHERE workspace = ?1 AND ${keys.map((k, i) => `${k} = ?${i + 2}`).join(" AND ")}`, ...keys.map((k) => row[k])).first());
  }

  insertLinkRow(table: LinkTable, row: LinkRowData): D1PreparedStatement {
    const cols = [...linkKeys(table), "created_at"];
    return this.q(
      `INSERT OR IGNORE INTO ${table} (workspace, ${cols.join(", ")}) VALUES (?1, ${cols.map((_, i) => `?${i + 2}`).join(", ")})`,
      ...cols.map((c) => row[c]),
    );
  }

  deleteLinkRow(table: LinkTable, row: LinkRowData): D1PreparedStatement {
    const keys = linkKeys(table);
    return this.q(`DELETE FROM ${table} WHERE workspace = ?1 AND ${keys.map((k, i) => `${k} = ?${i + 2}`).join(" AND ")}`, ...keys.map((k) => row[k]));
  }

  /**
   * A trigger fire, idempotent: the "Run playbook" task and its history event are written only if
   * this playbook + box + event + value hasn't fired before; then the fire is recorded. Put these in
   * the same batch as the change that caused them. The first statement's `changes` says if it fired.
   */
  fireStatements(f: { playbookId: string; boxId: string; event: string; value: string; taskId: string; title: string; dueAt: string; remindAt: string; data: unknown }): D1PreparedStatement[] {
    const now = this.who.now().toISOString();
    const fresh = "NOT EXISTS (SELECT 1 FROM playbook_fires WHERE playbook_id = ?2 AND box_id = ?3 AND event = ?4 AND value = ?5)";
    return [
      this.q(
        `INSERT INTO tasks (workspace, id, box_id, title, status, due_at, remind_at, created_at) SELECT ?1, ?6, ?3, ?7, 'open', ?8, ?9, ?10 WHERE ${fresh}`,
        f.playbookId,
        f.boxId,
        f.event,
        f.value,
        f.taskId,
        f.title,
        f.dueAt,
        f.remindAt,
        now,
      ),
      this.q(
        `INSERT INTO events (workspace, at, actor, client, action, entity, entity_id, data) SELECT ?1, ?6, ?7, ?8, 'fire', 'playbook', ?2, ?9 WHERE ${fresh}`,
        f.playbookId,
        f.boxId,
        f.event,
        f.value,
        now,
        this.who.user,
        this.who.client ?? null,
        JSON.stringify(f.data),
      ),
      this.q(
        "INSERT OR IGNORE INTO playbook_fires (workspace, playbook_id, box_id, event, value, task_id, fired_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        f.playbookId,
        f.boxId,
        f.event,
        f.value,
        f.taskId,
        now,
      ),
    ];
  }

  /**
   * Live boxes with this status whose last note (else creation) is older than `before`, for a quiet
   * trigger, leaving out boxes this playbook already fired for in their current quiet period (the
   * fire's value is "<status>@<last_activity>"), so they can't crowd newer ones out of the 100.
   */
  async quietBoxes(status: string, before: string, playbookId: string, business: string | null): Promise<Array<BoxRow & { last_activity: string }>> {
    const rows = await this.q(
      `SELECT * FROM (
         SELECT b.*, COALESCE((SELECT MAX(n.occurred_at) FROM notes n WHERE n.workspace = ?1 AND n.box_id = b.id AND n.archived_at IS NULL), b.created_at) AS last_activity
         FROM boxes b WHERE b.workspace = ?1 AND b.archived_at IS NULL AND b.status = ?2 ${business ? "AND b.business = ?5" : ""}
       ) q WHERE last_activity < ?3
         AND NOT EXISTS (SELECT 1 FROM playbook_fires f WHERE f.workspace = ?1 AND f.playbook_id = ?4 AND f.box_id = q.id AND f.event = 'quiet' AND f.value = ?2 || '@' || q.last_activity)
       ORDER BY last_activity LIMIT 100`,
      status,
      before,
      playbookId,
      ...(business ? [business] : []),
    ).all<BoxRow & { last_activity: string }>();
    return rows.results;
  }

  /** Contacts matching a playbook audience (every tag, case-insensitive): the first `limit` by name, and how many in all. */
  async audience(a: { role?: string; business?: string; relation?: string; tags?: string[] }, limit: number): Promise<{ rows: ContactRow[]; total: number }> {
    const binds: unknown[] = [];
    const p = (v: unknown) => (binds.push(v), `?${binds.length + 1}`);
    const from = `FROM contacts c WHERE c.workspace = ?1 AND c.archived_at IS NULL
       ${a.role ? `AND c.role = ${p(a.role)}` : ""} ${a.business ? `AND c.business = ${p(a.business)}` : ""}
       ${a.relation ? `AND EXISTS (SELECT 1 FROM box_contacts bc JOIN boxes b ON b.id = bc.box_id WHERE bc.workspace = ?1 AND bc.contact_id = c.id AND b.archived_at IS NULL AND lower(bc.relation) = lower(${p(a.relation)}))` : ""}
       ${(a.tags ?? []).map((t) => `AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(c.tags) THEN c.tags ELSE '[]' END) WHERE lower(value) = lower(${p(t)}))`).join(" ")}`;
    const total = (await this.q(`SELECT COUNT(*) AS n ${from}`, ...binds).first<{ n: number }>())?.n ?? 0;
    const rows = await this.q(`SELECT c.* ${from} ORDER BY c.name LIMIT ${Math.trunc(limit)}`, ...binds).all<ContactRow>();
    return { rows: rows.results, total };
  }

  // ------------------------------------------------------------------ boxes

  insertBox(b: BoxRow, fields: readonly string[]): D1PreparedStatement {
    const row = b as unknown as Record<string, unknown>;
    return this.q(
      `INSERT INTO boxes (workspace, id, slug, ${fields.join(", ")}, created_at, updated_at)
       VALUES (?1, ?2, ?3, ${fields.map((_, i) => `?${i + 4}`).join(", ")}, ?${fields.length + 4}, ?${fields.length + 4})`,
      b.id,
      b.slug,
      ...fields.map((f) => row[f]),
      b.created_at,
    );
  }

  updateBox(b: BoxRow, fields: readonly string[]): D1PreparedStatement {
    const row = b as unknown as Record<string, unknown>;
    return this.q(
      `UPDATE boxes SET ${fields.map((f, i) => `${f} = ?${i + 3}`).join(", ")}, updated_at = ?${fields.length + 3} WHERE workspace = ?1 AND id = ?2`,
      b.id,
      ...fields.map((f) => row[f]),
      b.updated_at,
    );
  }

  touchBox(id: string): D1PreparedStatement {
    return this.q("UPDATE boxes SET updated_at = ?3 WHERE workspace = ?1 AND id = ?2", id, this.who.now().toISOString());
  }

  async searchBoxes(q: string, f: { archived: boolean; business: string | null; status?: string; limit: number }): Promise<Array<BoxRow & { via_link: string | null }>> {
    const { binds, p } = params(this.ws);
    const like = p(q);
    const rows = await this.db
      .prepare(
        `SELECT *, ${viaLink("box_id", "boxes", like)} FROM boxes
         WHERE workspace = ?1 AND (instr(lower(title), ${like}) > 0 OR instr(lower(slug), ${like}) > 0 OR instr(lower(summary), ${like}) > 0 OR instr(lower(next_step), ${like}) > 0 OR instr(lower(body), ${like}) > 0 OR EXISTS (SELECT 1 ${linked("box_id", "boxes", like)}))
         ${f.archived ? "" : "AND archived_at IS NULL"} ${f.business ? `AND business = ${p(f.business)}` : ""} ${f.status ? `AND status = ${p(f.status)}` : ""}
         ORDER BY archived_at IS NOT NULL, priority, updated_at DESC LIMIT ${f.limit + 1}`,
      )
      .bind(...binds)
      .all<BoxRow & { via_link: string | null }>();
    return rows.results;
  }

  /** Boxes with deal numbers whose text matches q, by close date. */
  async pipelineBoxes(q: string, f: { archived: boolean; business: string | null; status?: string; limit: number }): Promise<BoxRow[]> {
    const { binds, p } = params(this.ws);
    const like = p(q);
    const rows = await this.db
      .prepare(
        `SELECT * FROM boxes WHERE workspace = ?1
         AND (instr(lower(title), ${like}) > 0 OR instr(lower(slug), ${like}) > 0 OR instr(lower(summary), ${like}) > 0 OR instr(lower(address), ${like}) > 0 OR instr(lower(value_notes), ${like}) > 0 OR instr(lower(body), ${like}) > 0)
         AND (price IS NOT NULL OR commission_pct IS NOT NULL OR commission_amount IS NOT NULL OR close_date IS NOT NULL OR system_kw IS NOT NULL)
         ${f.archived ? "" : "AND archived_at IS NULL"} ${f.business ? `AND business = ${p(f.business)}` : ""} ${f.status ? `AND status = ${p(f.status)}` : ""}
         ORDER BY close_date IS NULL, close_date, title LIMIT ${f.limit + 1}`,
      )
      .bind(...binds)
      .all<BoxRow>();
    return rows.results;
  }

  /** Open deal/listing boxes and any priced box, for the pipeline summary. */
  async pipelineRows(business?: string): Promise<Array<Pick<BoxRow, "business" | "price" | "price_label" | "commission_pct" | "commission_amount">>> {
    const rows = await this.q(
      `SELECT business, price, price_label, commission_pct, commission_amount FROM boxes
       WHERE workspace = ?1 AND archived_at IS NULL AND status NOT IN ('done','cancelled') AND (kind IN ('deal','listing') OR price IS NOT NULL)
       ${business ? "AND business = ?2" : ""} ORDER BY business`,
      ...(business ? [business] : []),
    ).all<Pick<BoxRow, "business" | "price" | "price_label" | "commission_pct" | "commission_amount">>();
    return rows.results;
  }

  /** Active boxes with the earliest due date among their open tasks. */
  async activeBoxes(business?: string): Promise<Array<BoxRow & { task_due: string | null }>> {
    const rows = await this.q(
      `SELECT b.*, (SELECT MIN(t.due_at) FROM tasks t WHERE t.workspace = ?1 AND t.box_id = b.id AND t.status = 'open' AND t.due_at IS NOT NULL) AS task_due
       FROM boxes b WHERE b.workspace = ?1 AND b.archived_at IS NULL AND b.status NOT IN ('done','cancelled') ${business ? "AND b.business = ?2" : ""}`,
      ...(business ? [business] : []),
    ).all<BoxRow & { task_due: string | null }>();
    return rows.results;
  }

  /** Active boxes with a deadline on or before `until` (overdue deadlines included). */
  async boxDeadlines(until: string, business?: string): Promise<BoxRow[]> {
    const rows = await this.q(
      `SELECT * FROM boxes WHERE workspace = ?1 AND archived_at IS NULL AND status NOT IN ('done','cancelled') AND due_at IS NOT NULL
       AND due_at <= ?2 ${business ? "AND business = ?3" : ""} ORDER BY due_at`,
      until,
      ...(business ? [business] : []),
    ).all<BoxRow>();
    return rows.results;
  }

  async waitingBoxCount(): Promise<number> {
    const row = await this.q("SELECT COUNT(*) AS n FROM boxes WHERE workspace = ?1 AND archived_at IS NULL AND status = 'waiting'").first<{ n: number }>();
    return row?.n ?? 0;
  }

  /** The people on a box, with their relation, in the order they were added. */
  async boxPeople(boxId: string): Promise<Array<ContactRow & { relation: string }>> {
    const rows = await this.q(
      `SELECT c.*, bc.relation FROM box_contacts bc JOIN contacts c ON c.id = bc.contact_id
       WHERE bc.workspace = ?1 AND bc.box_id = ?2 AND c.archived_at IS NULL ORDER BY bc.created_at`,
      boxId,
    ).all<ContactRow & { relation: string }>();
    return rows.results;
  }

  /** A contact's live boxes, most recently touched first. */
  async contactBoxes(contactId: string): Promise<Array<BoxRow & { relation: string }>> {
    const rows = await this.q(
      `SELECT b.*, bc.relation FROM box_contacts bc JOIN boxes b ON b.id = bc.box_id
       WHERE bc.workspace = ?1 AND bc.contact_id = ?2 AND b.archived_at IS NULL ORDER BY b.updated_at DESC LIMIT 25`,
      contactId,
    ).all<BoxRow & { relation: string }>();
    return rows.results;
  }

  /** Every contact-to-live-box link, for search ranking (the dataset is small). */
  async boxLinks(): Promise<Array<{ contact_id: string; relation: string; slug: string; title: string; address: string | null; status: string; updated_at: string }>> {
    const rows = await this.q(
      `SELECT bc.contact_id, bc.relation, b.slug, b.title, b.address, b.status, b.updated_at
       FROM box_contacts bc JOIN boxes b ON b.id = bc.box_id WHERE bc.workspace = ?1 AND b.archived_at IS NULL`,
    ).all<{ contact_id: string; relation: string; slug: string; title: string; address: string | null; status: string; updated_at: string }>();
    return rows.results;
  }

  // ------------------------------------------------------------------ contacts

  contactById(id: string): Promise<ContactRow | null> {
    return this.q("SELECT * FROM contacts WHERE workspace = ?1 AND id = ?2", id).first<ContactRow>();
  }

  contactByEmail(email: string): Promise<ContactRow | null> {
    return this.q("SELECT * FROM contacts WHERE workspace = ?1 AND (lower(email) = lower(?2) OR lower(email_alt) = lower(?2)) ORDER BY archived_at IS NOT NULL, archived_at DESC, updated_at DESC LIMIT 1", email.trim()).first<ContactRow>();
  }

  /** A live contact other than `exceptId` that already has one of these (lowercased) emails. */
  emailOwner(emails: string[], exceptId: string): Promise<{ slug: string; name: string } | null> {
    const list = emails.map((_, i) => `?${i + 3}`).join(",");
    return this.q(
      `SELECT slug, name FROM contacts WHERE workspace = ?1 AND archived_at IS NULL AND id != ?2 AND (lower(email) IN (${list}) OR lower(email_alt) IN (${list}))`,
      exceptId,
      ...emails,
    ).first<{ slug: string; name: string }>();
  }

  insertContact(c: ContactRow, fields: readonly string[]): D1PreparedStatement {
    const row = c as unknown as Record<string, unknown>;
    return this.q(
      `INSERT INTO contacts (workspace, id, slug, ${fields.join(", ")}, created_at, updated_at)
       VALUES (?1, ?2, ?3, ${fields.map((_, i) => `?${i + 4}`).join(", ")}, ?${fields.length + 4}, ?${fields.length + 4})`,
      c.id,
      c.slug,
      ...fields.map((f) => row[f]),
      c.created_at,
    );
  }

  updateContact(c: ContactRow, fields: readonly string[]): D1PreparedStatement {
    const row = c as unknown as Record<string, unknown>;
    return this.q(
      `UPDATE contacts SET ${fields.map((f, i) => `${f} = ?${i + 3}`).join(", ")}, updated_at = ?${fields.length + 3} WHERE workspace = ?1 AND id = ?2`,
      c.id,
      ...fields.map((f) => row[f]),
      c.updated_at,
    );
  }

  /** Talking to someone resets their "gone quiet" clock, but a backdated note never moves it back. */
  touchContact(id: string, contactedAt: string): D1PreparedStatement {
    return this.q(
      "UPDATE contacts SET updated_at = ?3, last_contact_at = CASE WHEN last_contact_at IS NULL OR last_contact_at < ?4 THEN ?4 ELSE last_contact_at END WHERE workspace = ?1 AND id = ?2",
      id,
      this.who.now().toISOString(),
      contactedAt,
    );
  }

  /**
   * Every contact that passes the filters, without the body, for ranking in JS (src/search.ts).
   * `whole` is the plain whole-query match over the text columns and linked events/threads.
   */
  async contactsForSearch<T>(q: string, f: { archived: boolean; business: string | null; role?: string }): Promise<T[]> {
    const { binds, p } = params(this.ws);
    const like = p(q);
    const whole = ["name", "slug", "company", "title", "email", "email_alt", "phone_cell", "phone_office", "phone_other", "address", "website", "summary", "body", "tags"]
      .map((col) => `instr(lower(${col}), ${like}) > 0`)
      .join(" OR ");
    const rows = await this.db
      .prepare(
        `SELECT id, slug, name, role, company, title, email, email_alt, phone_cell, phone_office, phone_other, address, business, summary, archived_at,
           (${whole} OR EXISTS (SELECT 1 ${linked("contact_id", "contacts", like)})) AS whole, ${viaLink("contact_id", "contacts", like)}
         FROM contacts WHERE workspace = ?1 ${f.archived ? "" : "AND archived_at IS NULL"} ${f.business ? `AND business = ${p(f.business)}` : ""} ${f.role ? `AND role = ${p(f.role)}` : ""}
         ORDER BY archived_at IS NOT NULL, name`,
      )
      .bind(...binds)
      .all<T>();
    return rows.results;
  }

  /** Live contacts with what "gone quiet" needs, and their most recently touched active box. */
  async quietCandidates(business?: string) {
    const rows = await this.q(
      `SELECT c.slug, c.name, c.role, c.followup_days, c.last_contact_at, c.created_at,
         (SELECT b.title FROM box_contacts bc JOIN boxes b ON b.id = bc.box_id
           WHERE bc.workspace = ?1 AND bc.contact_id = c.id AND ${ACTIVE_BOX} ORDER BY b.updated_at DESC LIMIT 1) AS box_title
       FROM contacts c WHERE c.workspace = ?1 AND c.archived_at IS NULL
       ${business ? `AND (c.business = ?2 OR EXISTS (SELECT 1 FROM box_contacts bc JOIN boxes b ON b.id = bc.box_id WHERE bc.workspace = ?1 AND bc.contact_id = c.id AND b.business = ?2 AND ${ACTIVE_BOX}))` : ""}`,
      ...(business ? [business] : []),
    ).all<{ slug: string; name: string; role: string; followup_days: number | null; last_contact_at: string | null; created_at: string; box_title: string | null }>();
    return rows.results;
  }

  // ------------------------------------------------------------------ tasks

  task(id: string): Promise<TaskRow | null> {
    return this.q("SELECT * FROM tasks WHERE workspace = ?1 AND id = ?2", id.trim()).first<TaskRow>();
  }

  insertTask(t: Pick<TaskRow, "id" | "box_id" | "contact_id" | "title" | "due_at" | "remind_at" | "repeat">): D1PreparedStatement {
    return this.q(
      "INSERT INTO tasks (workspace, id, box_id, contact_id, title, status, due_at, remind_at, repeat, created_at) VALUES (?1, ?2, ?3, ?4, ?5, 'open', ?6, ?7, ?8, ?9)",
      t.id,
      t.box_id,
      t.contact_id,
      t.title,
      t.due_at,
      t.remind_at,
      t.repeat,
      this.who.now().toISOString(),
    );
  }

  updateTask(id: string, t: Pick<TaskRow, "title" | "box_id" | "contact_id" | "status" | "due_at" | "remind_at" | "reminded_at" | "completed_at" | "repeat">): D1PreparedStatement {
    return this.q(
      "UPDATE tasks SET title = ?3, box_id = ?4, contact_id = ?5, status = ?6, due_at = ?7, remind_at = ?8, reminded_at = ?9, completed_at = ?10, repeat = ?11 WHERE workspace = ?1 AND id = ?2",
      id,
      t.title,
      t.box_id,
      t.contact_id,
      t.status,
      t.due_at,
      t.remind_at,
      t.reminded_at,
      t.completed_at,
      t.repeat,
    );
  }

  /** Follow the completion events through earlier occurrences, including reopened ancestors. */
  openSpawnOf(taskId: string): Promise<{ id: string } | null> {
    return this.q(
      `WITH RECURSIVE series(id) AS (
         SELECT ?2
         UNION
         SELECT json_extract(e.data, '$.spawned') FROM series s
         JOIN events e ON e.workspace = ?1 AND e.entity = 'task' AND e.entity_id = s.id
         WHERE e.action = 'update' AND json_extract(e.data, '$.spawned') IS NOT NULL
       )
       SELECT t.id FROM series s JOIN tasks t ON t.workspace = ?1 AND t.id = s.id
       WHERE t.id <> ?2 AND t.status = 'open' LIMIT 1`,
      taskId,
    ).first<{ id: string }>();
  }

  /** Open tasks on a box or contact, soonest first. */
  async openTasks(col: "box_id" | "contact_id", id: string): Promise<TaskWithRefs[]> {
    const rows = await this.q(`${TASK_SELECT} WHERE t.workspace = ?1 AND t.${col} = ?2 AND t.status = 'open' ORDER BY COALESCE(t.due_at, '9999'), t.created_at LIMIT 30`, id).all<TaskWithRefs>();
    return rows.results;
  }

  /** Open, live tasks due on or before `horizon`. */
  async dueTasks(horizon: string, business?: string): Promise<TaskWithRefs[]> {
    const rows = await this.q(
      `${TASK_SELECT} WHERE t.workspace = ?1 AND t.status = 'open' AND ${LIVE_TASK} AND t.due_at IS NOT NULL AND t.due_at <= ?2
       ${business ? "AND (b.business = ?3 OR c.business = ?3)" : ""} ORDER BY t.due_at LIMIT 200`,
      horizon,
      ...(business ? [business] : []),
    ).all<TaskWithRefs>();
    return rows.results;
  }

  /** Open, live tasks with no due date, oldest first. */
  async undatedTasks(business?: string): Promise<TaskWithRefs[]> {
    const rows = await this.q(
      `${TASK_SELECT} WHERE t.workspace = ?1 AND t.status = 'open' AND ${LIVE_TASK} AND t.due_at IS NULL
       ${business ? "AND (b.business = ?2 OR c.business = ?2)" : ""} ORDER BY t.created_at, t.id LIMIT 500`,
      ...(business ? [business] : []),
    ).all<TaskWithRefs>();
    return rows.results;
  }

  // ------------------------------------------------------------------ reminders

  async dueReminders(now: string) {
    const rows = await this.q(
      `SELECT t.id, t.title, t.due_at, t.remind_at, b.title AS box_title, c.name AS contact_name
       FROM tasks t LEFT JOIN boxes b ON b.id = t.box_id LEFT JOIN contacts c ON c.id = t.contact_id
       WHERE t.workspace = ?1 AND t.status = 'open' AND ${LIVE_TASK} AND t.reminded_at IS NULL AND t.remind_at IS NOT NULL AND t.remind_at <= ?2
       ORDER BY t.remind_at LIMIT 50`,
      now,
    ).all<{ id: string; title: string; due_at: string | null; remind_at: string; box_title: string | null; contact_name: string | null }>();
    return rows.results;
  }

  /** Recheck the selected schedule and its parents atomically, even after a slow prior send. */
  async claimReminder(id: string, remindAt: string, now: string): Promise<boolean> {
    const r = await this.q(
      `UPDATE tasks SET reminded_at = ?4
       WHERE workspace = ?1 AND id = ?2 AND reminded_at IS NULL AND remind_at = ?3 AND remind_at <= ?4
         AND status = 'open' AND EXISTS (
           SELECT 1 FROM tasks t LEFT JOIN boxes b ON b.id = t.box_id LEFT JOIN contacts c ON c.id = t.contact_id
           WHERE t.workspace = ?1 AND t.id = ?2 AND ${LIVE_TASK}
         )`,
      id, remindAt, now,
    ).run();
    return !!r.meta.changes;
  }

  async releaseReminder(id: string, remindAt: string, claimedAt: string): Promise<void> {
    await this.q("UPDATE tasks SET reminded_at = NULL WHERE workspace = ?1 AND id = ?2 AND remind_at = ?3 AND reminded_at = ?4", id, remindAt, claimedAt).run();
  }

  async pendingReminderCount(): Promise<number> {
    const row = await this.q(
      `SELECT COUNT(*) AS n FROM tasks t LEFT JOIN boxes b ON b.id = t.box_id LEFT JOIN contacts c ON c.id = t.contact_id
       WHERE t.workspace = ?1 AND t.status = 'open' AND ${LIVE_TASK} AND t.remind_at IS NOT NULL AND t.reminded_at IS NULL`,
    ).first<{ n: number }>();
    return row?.n ?? 0;
  }

  // ------------------------------------------------------------------ notes

  insertNote(n: Pick<NoteRow, "id" | "box_id" | "contact_id" | "body" | "source" | "external" | "occurred_at">): D1PreparedStatement {
    return this.q(
      "INSERT INTO notes (workspace, id, box_id, contact_id, body, source, external, occurred_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
      n.id,
      n.box_id,
      n.contact_id,
      n.body,
      n.source,
      n.external,
      n.occurred_at,
      this.who.now().toISOString(),
    );
  }

  async notesFor(col: "box_id" | "contact_id", id: string, limit: number): Promise<NoteRow[]> {
    const rows = await this.q(`SELECT * FROM notes WHERE workspace = ?1 AND ${col} = ?2 AND archived_at IS NULL ORDER BY occurred_at DESC LIMIT ?3`, id, limit).all<NoteRow>();
    return rows.results;
  }

  async searchNotes(q: string, f: { archived: boolean; business: string | null; limit: number }) {
    const { binds, p } = params(this.ws);
    const like = p(q);
    const bz = f.business ? p(f.business) : "";
    const rows = await this.db
      .prepare(
        `SELECT n.*, b.slug AS box_slug, c.slug AS contact_slug, COALESCE(n.archived_at, b.archived_at, c.archived_at) AS hidden_at FROM notes n
         LEFT JOIN boxes b ON b.id = n.box_id LEFT JOIN contacts c ON c.id = n.contact_id
         WHERE n.workspace = ?1 AND instr(lower(n.body), ${like}) > 0 ${f.archived ? "" : "AND n.archived_at IS NULL AND b.archived_at IS NULL AND c.archived_at IS NULL"}
         ${bz ? `AND (b.business = ${bz} OR c.business = ${bz})` : ""} ORDER BY n.occurred_at DESC LIMIT ${f.limit}`,
      )
      .bind(...binds)
      .all<NoteRow & { box_slug: string | null; contact_slug: string | null; hidden_at: string | null }>();
    return rows.results;
  }

  // ------------------------------------------------------------------ links

  findLink(kind: string, ref: string, boxId: string | null, contactId: string | null): Promise<LinkRow | null> {
    return this.q(
      "SELECT * FROM links WHERE workspace = ?1 AND kind = ?2 AND ref = ?3 AND IFNULL(box_id, '') = ?4 AND IFNULL(contact_id, '') = ?5",
      kind,
      ref,
      boxId ?? "",
      contactId ?? "",
    ).first<LinkRow>();
  }

  insertLink(l: Pick<LinkRow, "id" | "box_id" | "contact_id" | "kind" | "ref" | "title" | "summary">): D1PreparedStatement {
    return this.q(
      "INSERT INTO links (workspace, id, box_id, contact_id, kind, ref, title, summary, checked_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)",
      l.id,
      l.box_id,
      l.contact_id,
      l.kind,
      l.ref,
      l.title,
      l.summary,
      this.who.now().toISOString(),
    );
  }

  /** Relink: new title/summary when given, checked now, restored if archived. */
  refreshLink(id: string, title: string | null, summary: string | null): D1PreparedStatement {
    return this.q(
      "UPDATE links SET title = COALESCE(?3, title), summary = COALESCE(?4, summary), checked_at = ?5, archived_at = NULL WHERE workspace = ?1 AND id = ?2",
      id,
      title,
      summary,
      this.who.now().toISOString(),
    );
  }

  async linksFor(col: "box_id" | "contact_id", id: string): Promise<LinkRow[]> {
    const rows = await this.q(`SELECT * FROM links WHERE workspace = ?1 AND ${col} = ?2 AND archived_at IS NULL ORDER BY created_at DESC LIMIT 30`, id).all<LinkRow>();
    return rows.results;
  }

  // ------------------------------------------------------------------ notification settings

  /** Encrypted values; decrypt with loadChannels() (src/secrets.ts). */
  async secrets(): Promise<Array<{ name: string; value: string }>> {
    return (await this.q("SELECT name, value FROM workspace_secrets WHERE workspace = ?1").all<{ name: string; value: string }>()).results;
  }

  async secretNames(): Promise<string[]> {
    return (await this.q("SELECT name FROM workspace_secrets WHERE workspace = ?1").all<{ name: string }>()).results.map((r) => r.name);
  }

  async putSecret(name: string, sealed: string): Promise<void> {
    await this.q(
      "INSERT INTO workspace_secrets (workspace, name, value, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (workspace, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      name,
      sealed,
      this.who.now().toISOString(),
    ).run();
  }

  async deleteSecrets(names: readonly string[]): Promise<void> {
    if (!names.length) return;
    await this.q(`DELETE FROM workspace_secrets WHERE workspace = ?1 AND name IN (${names.map((_, i) => `?${i + 2}`).join(", ")})`, ...names).run();
  }

  // ------------------------------------------------------------------ the workspace itself (/settings)

  async updateWorkspace(w: { name: string; timezone: string; digest_hour: number; digest_enabled: number }): Promise<void> {
    await this.q("UPDATE workspaces SET name = ?2, timezone = ?3, digest_hour = ?4, digest_enabled = ?5 WHERE slug = ?1", w.name, w.timezone, w.digest_hour, w.digest_enabled).run();
  }

  async emails(): Promise<Array<{ email: string; verified_at: string | null; created_at: string }>> {
    return (await this.q("SELECT email, verified_at, created_at FROM workspace_emails WHERE workspace = ?1 ORDER BY created_at, email").all<{ email: string; verified_at: string | null; created_at: string }>()).results;
  }

  /** Unlink an email, unless it's the workspace's last one. False when nothing was removed. */
  async unlinkEmail(email: string): Promise<boolean> {
    const r = await this.q(
      "DELETE FROM workspace_emails WHERE workspace = ?1 AND email = ?2 AND (SELECT COUNT(*) FROM workspace_emails WHERE workspace = ?1) > 1",
      email,
    ).run();
    return !!r.meta.changes;
  }

  async createLinkCode(codeHash: string, createdBy: string, expiresAt: string): Promise<void> {
    await this.q("INSERT INTO link_codes (code_hash, workspace, created_by, expires_at) VALUES (?2, ?1, ?3, ?4)", codeHash, createdBy, expiresAt).run();
  }

  /** Anything beyond what provisioning creates: records, businesses, an edited overview, API tokens, saved settings, live agents or mail. */
  async hasData(starterOverview: string): Promise<boolean> {
    const row = await this.q(
      `SELECT (SELECT COUNT(*) FROM boxes WHERE workspace = ?1) + (SELECT COUNT(*) FROM contacts WHERE workspace = ?1)
        + (SELECT COUNT(*) FROM notes WHERE workspace = ?1) + (SELECT COUNT(*) FROM tasks WHERE workspace = ?1)
        + (SELECT COUNT(*) FROM links WHERE workspace = ?1) + (SELECT COUNT(*) FROM businesses WHERE workspace = ?1)
        + (SELECT COUNT(*) FROM playbooks WHERE workspace = ?1)
        + (SELECT COUNT(*) FROM agents WHERE workspace = ?1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?3)) + (SELECT COUNT(*) FROM mail WHERE workspace = ?1)
        + (SELECT COUNT(*) FROM api_tokens WHERE workspace = ?1 AND revoked_at IS NULL) + (SELECT COUNT(*) FROM workspace_secrets WHERE workspace = ?1)
        + (SELECT COUNT(*) FROM docs WHERE workspace = ?1 AND NOT (key = 'overview' AND body = ?2)) AS n`,
      starterOverview,
      this.who.now().toISOString(),
    ).first<{ n: number }>();
    return (row?.n ?? 0) > 0;
  }

  /** This workspace's rows of every exported table (src/export.ts). */
  async exportRows(): Promise<ExportData> {
    const out = {} as ExportData;
    for (const t of EXPORT_TABLES) out[t] = scrubRows(t, (await this.q(`SELECT * FROM ${t} WHERE workspace = ?1`).all<Row>()).results); // keys never leave
    return out;
  }

  /** Every row of this workspace, then the workspace: children first, in one transaction. */
  deleteEverything(): D1PreparedStatement[] {
    const tables = ["box_contacts", "box_playbooks", "playbook_fires", "playbooks", "links", "notes", "tasks", "events", "idempotency", "meta", "docs", "businesses", "contacts", "boxes", "agent_webhooks", "webhook_requests", "agents", "mail", "oauth_apps", "workspace_secrets", "api_tokens", "link_codes", "request_counts", "workspace_emails"];
    return [...tables.map((t) => this.q(`DELETE FROM ${t} WHERE workspace = ?1`)), this.q("DELETE FROM workspaces WHERE slug = ?1")];
  }

  // ------------------------------------------------------------------ mail

  /** One row per recipient; a send's rows share `message_id`. */
  insertMail(rows: MailRow[]): D1PreparedStatement[] {
    return rows.map((m) =>
      this.q(
        `INSERT INTO mail (id, workspace, thread_id, message_id, to_agent, from_agent, subject, body, reply_to, box, created_at, read_at, done_at, archived_at, working_at, failed_at, result_of, from_client, from_declared, from_app)
         VALUES (?2, ?1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)`,
        m.id, m.thread_id, m.message_id, m.to_agent, m.from_agent, m.subject, m.body, m.reply_to, m.box, m.created_at, m.read_at, m.done_at, m.archived_at, m.working_at, m.failed_at, m.result_of,
        m.from_client ?? null, m.from_declared ?? null, m.from_app ?? null,
      ),
    );
  }

  /** Unread oldest first (`newestFirst`: newest first), then read newest first; archived excluded. */
  async mailbox(to: string, f: { unreadOnly: boolean; limit: number; newestFirst?: boolean }): Promise<MailRow[]> {
    const where = f.unreadOnly ? "AND read_at IS NULL" : "";
    const unreadOrder = f.newestFirst ? "CASE WHEN read_at IS NULL THEN created_at END DESC" : "CASE WHEN read_at IS NULL THEN created_at END ASC";
    return (
      await this.q(
        `SELECT ${MAIL_COLS} FROM mail WHERE workspace = ?1 AND to_agent = ?2 AND archived_at IS NULL ${where}
         ORDER BY read_at IS NOT NULL, ${unreadOrder}, created_at DESC, id LIMIT ?3`,
        to,
        f.limit,
      ).all<MailRow>()
    ).results;
  }

  /** A mailbox's conversations (it sent to them or got mail on them; retracted copies don't count): unread first, then newest, each with its newest message. Reads the workspace's whole mail table, which MAX_MAIL caps. `everyone` adds the conversations it isn't in; unread still counts its own mail only. */
  async threadsOf(box: string, limit: number, everyone = false): Promise<ThreadRow[]> {
    return (
      await this.q(
        // With one MAX(), SQLite takes the other columns from that same row: the newest message. The id settles a tie, as in thread().
        `SELECT thread_id, subject, substr(body, 1, 200) AS body, from_agent, created_at AS at, MAX(created_at || id) AS newest, SUM(to_agent = ?2 AND read_at IS NULL) AS unread
         FROM mail WHERE workspace = ?1 AND archived_at IS NULL
           AND (?4 OR to_agent = ?2 OR CASE WHEN substr(from_agent, 1, 6) = 'owner:' THEN 'owner' ELSE from_agent END = ?2)
         GROUP BY thread_id ORDER BY unread > 0 DESC, at DESC LIMIT ?3`,
        box, limit, everyone ? 1 : 0,
      ).all<ThreadRow>()
    ).results;
  }

  /** Count and page the same snapshot, even when another agent sends or opens mail mid-poll. */
  async peekMailbox(to: string, limit: number) {
    const { results } = await this.q(
      `SELECT message_id, from_agent, created_at, thread_id, COUNT(*) OVER () AS unread
       FROM mail WHERE workspace = ?1 AND to_agent = ?2 AND read_at IS NULL AND archived_at IS NULL
       ORDER BY created_at DESC, id LIMIT ?3`,
      to, limit,
    ).all<Pick<MailRow, "message_id" | "from_agent" | "created_at" | "thread_id"> & { unread: number }>();
    return { unread: results[0]?.unread ?? 0, rows: results };
  }

  async unreadCount(to: string): Promise<number> {
    return (await this.q("SELECT COUNT(*) AS n FROM mail WHERE workspace = ?1 AND to_agent = ?2 AND read_at IS NULL AND archived_at IS NULL", to).first<{ n: number }>())?.n ?? 0;
  }

  /** Unread, unarchived mail per recipient address. */
  async unreadCounts(): Promise<Record<string, number>> {
    const rows = await this.q("SELECT to_agent, COUNT(*) AS n FROM mail WHERE workspace = ?1 AND read_at IS NULL AND archived_at IS NULL GROUP BY to_agent").all<{ to_agent: string; n: number }>();
    return Object.fromEntries(rows.results.map((r) => [r.to_agent, r.n]));
  }

  /**
   * A thread's messages in order, one row per message_id; archived (retracted) copies never show. With
   * `to`, a message comes as `to`'s own copy, and a message retracted from `to` is left out; another
   * recipient's copy stands in only where `to` never had one (someone pulled into the thread later); a
   * result (`result_of`) shows only to its sender and its recipient, unless `results` asks for all of them
   * (the owner looking at every chat on /messages; never for an agent).
   */
  async thread(threadId: string, to?: string, results = false): Promise<MailRow[]> {
    const rows = (await this.q(`SELECT ${MAIL_COLS} FROM mail WHERE workspace = ?1 AND thread_id = ?2 ORDER BY created_at, id`, threadId).all<MailRow>()).results;
    const byMessage = new Map<string, MailRow[]>();
    for (const r of rows) byMessage.set(r.message_id, [...(byMessage.get(r.message_id) ?? []), r]);
    const out: MailRow[] = [];
    for (const copies of byMessage.values()) {
      const own = to === undefined ? undefined : copies.find((c) => c.to_agent === to);
      const shown = own ? (own.archived_at ? undefined : own) : copies.find((c) => !c.archived_at);
      // A result is between the worker and the one who asked: nobody else on the thread reads it.
      const sender = shown?.from_agent.startsWith("owner:") ? "owner" : shown?.from_agent;
      if (shown?.result_of && !results && to !== undefined && !own && sender !== to) continue;
      if (shown) out.push(shown);
    }
    return out.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  }

  /** Everyone on a thread (recipients and senders), sorted; `owner:<email>` counts as `owner`. Retracted (archived) copies don't count. */
  async threadParticipants(threadId: string): Promise<string[]> {
    return (await this.participantsOf([threadId]))[threadId] ?? [];
  }

  /** threadParticipants for several threads at once: thread id -> sorted addresses. */
  async participantsOf(threadIds: string[]): Promise<Record<string, string[]>> {
    const ids = [...new Set(threadIds)];
    const names: Record<string, Set<string>> = {};
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const list = chunk.map((_, j) => `?${j + 2}`).join(",");
      const rows = await this.q(`SELECT thread_id, to_agent, from_agent FROM mail WHERE workspace = ?1 AND archived_at IS NULL AND thread_id IN (${list})`, ...chunk).all<{ thread_id: string; to_agent: string; from_agent: string }>();
      for (const r of rows.results) for (const n of [r.to_agent, r.from_agent]) (names[r.thread_id] ??= new Set()).add(n.startsWith("owner:") ? "owner" : n);
    }
    return Object.fromEntries(Object.entries(names).map(([t, set]) => [t, [...set].sort()]));
  }

  /** This recipient's copy of a message. */
  messageInBox(messageId: string, to: string): Promise<MailRow | null> {
    return this.q(`SELECT ${MAIL_COLS} FROM mail WHERE workspace = ?1 AND message_id = ?2 AND to_agent = ?3`, messageId, to).first<MailRow>();
  }

  /** Mark rows read (only those still unread). */
  markRead(ids: string[], at: string): D1PreparedStatement {
    const list = ids.map((_, i) => `?${i + 3}`).join(",");
    return this.q(`UPDATE mail SET read_at = ?2 WHERE workspace = ?1 AND read_at IS NULL AND id IN (${list})`, at, ...ids);
  }

  /** Set a copy's marks (column names come from code, never from input). */
  setMail(id: string, values: Partial<Pick<MailRow, "done_at" | "archived_at" | "read_at" | "working_at" | "failed_at">>): D1PreparedStatement {
    return this.setColumns("mail", id, values, false);
  }

  /**
   * The delivered (not retracted) result this mailbox sent for a message, if any. `from` is an agent's
   * address, or `owner` / `owner:<email>` for the owner mailbox (any signed-in person).
   */
  resultFor(messageId: string, from: string): Promise<MailRow | null> {
    const box = from.startsWith("owner:") ? "owner" : from;
    return this.q(
      `SELECT ${MAIL_COLS} FROM mail WHERE workspace = ?1 AND result_of = ?2 AND archived_at IS NULL
       AND (CASE WHEN substr(from_agent, 1, 6) = 'owner:' THEN 'owner' ELSE from_agent END) = ?3`,
      messageId, box,
    ).first<MailRow>();
  }

  /** Whether history already holds a result for this copy that could not be delivered (its asker's mailbox was closed). */
  async resultNoted(mailRowId: string): Promise<boolean> {
    const row = await this.q(
      "SELECT 1 AS x FROM events WHERE workspace = ?1 AND entity = 'mail' AND entity_id = ?2 AND action = 'update' AND json_extract(data, '$.result') IS NOT NULL LIMIT 1",
      mailRowId,
    ).first<{ x: number }>();
    return !!row;
  }

  /** Addresses with a message they marked working and have not closed: these agents are busy. */
  async workingAgents(): Promise<Set<string>> {
    const rows = await this.q(
      "SELECT DISTINCT to_agent FROM mail WHERE workspace = ?1 AND working_at IS NOT NULL AND done_at IS NULL AND failed_at IS NULL AND archived_at IS NULL",
    ).all<{ to_agent: string }>();
    return new Set(rows.results.map((r) => r.to_agent));
  }

  /**
   * A guard for the front of a batch that closes a copy: it fails, and takes the whole batch with it,
   * unless the copy is still open (not done, not failed). SQLite has no "abort unless" statement, so the
   * failing branch overflows an integer; `Store.GUARD_FAILED` recognises that error.
   */
  assertMailOpen(id: string): D1PreparedStatement {
    return this.q(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM mail WHERE workspace = ?1 AND id = ?2 AND done_at IS NULL AND failed_at IS NULL) THEN 1 ELSE abs(-9223372036854775808) END`,
      id,
    );
  }
  static readonly GUARD_FAILED = /integer overflow/i;

  /**
   * Ids of the requests sent from a mailbox, newest first: result replies and retracted copies don't count.
   * `from` is an agent's address, or "owner" for every signed-in person (`owner:<email>`). Without `all`,
   * only messages with a copy still open: not done, not failed, and not held by a revoked or expired agent.
   */
  async sentMessages(from: string, f: { all: boolean; to?: string; limit: number }): Promise<string[]> {
    const sender = from === "owner" ? "substr(m.from_agent, 1, 6) = 'owner:'" : "m.from_agent = ?2";
    const open = f.all
      ? ""
      : "AND m.done_at IS NULL AND m.failed_at IS NULL AND (m.to_agent = 'owner' OR EXISTS (SELECT 1 FROM agents a WHERE a.workspace = ?1 AND a.slug = m.to_agent AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?5)))";
    const rows = await this.q(
      `SELECT m.message_id, MAX(m.created_at) AS at FROM mail m
       WHERE m.workspace = ?1 AND ${sender} AND ?2 IS NOT NULL AND m.result_of IS NULL AND m.archived_at IS NULL AND (?3 IS NULL OR m.to_agent = ?3) ${open}
       GROUP BY m.message_id ORDER BY at DESC, m.message_id LIMIT ?4`,
      from,
      f.to ?? null,
      f.limit,
      ...(f.all ? [] : [this.who.now().toISOString()]),
    ).all<{ message_id: string }>();
    return rows.results.map((r) => r.message_id);
  }

  /** Every recipient's copy of these messages (retracted ones too), by message id. */
  async copiesOf(messageIds: string[]): Promise<Record<string, MailRow[]>> {
    const ids = [...new Set(messageIds)];
    const out: Record<string, MailRow[]> = {};
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      const list = chunk.map((_, j) => `?${j + 2}`).join(",");
      const rows = await this.q(`SELECT ${MAIL_COLS} FROM mail WHERE workspace = ?1 AND message_id IN (${list}) ORDER BY to_agent`, ...chunk).all<MailRow>();
      for (const r of rows.results) (out[r.message_id] ??= []).push(r);
    }
    return out;
  }

  /** Every recipient's row of one message. */
  async rowsOfMessage(messageId: string): Promise<MailRow[]> {
    return (await this.q(`SELECT ${MAIL_COLS} FROM mail WHERE workspace = ?1 AND message_id = ?2 ORDER BY to_agent`, messageId).all<MailRow>()).results;
  }

  // ------------------------------------------------------------------ agents

  /**
   * Live agents: those waiting for approval first, then by slug. With `revoked`, the revoked and expired ones follow;
   * an expired one reads as revoked at its expiry whether or not `expireAgents` has closed its row yet.
   */
  async agents(o: { revoked?: boolean } = {}): Promise<AgentRow[]> {
    const now = this.who.now().toISOString();
    const rows = (await this.q(
      `SELECT ${AGENT_COLS} FROM agents WHERE workspace = ?1 AND (?2 = 1 OR (revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?3)))
       ORDER BY revoked_at IS NOT NULL, approved_at IS NOT NULL, slug`,
      o.revoked ? 1 : 0, now,
    ).all<AgentRow>()).results;
    return rows.map((r) => (agentExpired(r, now) ? { ...r, revoked_at: r.expires_at } : r));
  }

  agent(slug: string): Promise<AgentRow | null> {
    return this.q(`SELECT ${AGENT_COLS} FROM agents WHERE workspace = ?1 AND slug = ?2`, slug).first<AgentRow>();
  }

  /** The live (not revoked, not expired) agent holding the key with this hash. */
  agentByKeyHash(hash: string): Promise<AgentRow | null> {
    return this.q(
      `SELECT ${AGENT_COLS} FROM agents WHERE workspace = ?1 AND key_hash = ?2 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?3)`,
      hash, this.who.now().toISOString(),
    ).first<AgentRow>();
  }

  /** The agent, live or not, that last held the key with this hash: says why a key no longer works. */
  agentOfKeyHash(hash: string): Promise<AgentRow | null> {
    return this.q(`SELECT ${AGENT_COLS} FROM agents WHERE workspace = ?1 AND key_hash = ?2`, hash).first<AgentRow>();
  }

  /**
   * Closes every temporary agent whose time has passed: it is revoked as of its expiry, so everything that
   * already handles a revoked agent handles an expired one. Housekeeping, so it writes no event. Key lookups and
   * `agents()` check the time themselves, so mail (polled all day) never needs it; the cron and /settings run it.
   */
  async expireAgents(): Promise<void> {
    await this.q("UPDATE agents SET revoked_at = expires_at WHERE workspace = ?1 AND revoked_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?2", this.who.now().toISOString()).run();
  }

  // ------------------------------------------------------------------ waking bots (src/wake.ts)

  /**
   * Save a bot's webhook (both values sealed), for the batch that audits it. The first statement is a guard like
   * assertMailOpen: the batch fails unless this is still the same registration of the address, and a live bot.
   * A new address or key keeps the caps and the mail the bot was told about; a late answer to the old one is dropped.
   */
  putWebhook(agent: { id: string; created_at: string }, url: string, key: string): D1PreparedStatement[] {
    return [
      this.q(
        `SELECT CASE WHEN EXISTS (SELECT 1 FROM agents WHERE workspace = ?1 AND id = ?2 AND created_at = ?3 AND kind = 'bot' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?4)) THEN 1 ELSE abs(-9223372036854775808) END`,
        agent.id, agent.created_at, this.who.now().toISOString(),
      ),
      this.q(
        `INSERT INTO agent_webhooks (workspace, agent_id, url, key) VALUES (?1, ?2, ?3, ?4)
         ${REPLACE_WEBHOOK}`,
        agent.id, url, key,
      ),
    ];
  }

  deleteWebhook(agentId: string): D1PreparedStatement {
    return this.q("DELETE FROM agent_webhooks WHERE workspace = ?1 AND agent_id = ?2", agentId);
  }

  async webhooks(): Promise<WebhookRow[]> {
    return (await this.q("SELECT agent_id, url, key, tried_at, result FROM agent_webhooks WHERE workspace = ?1").all<WebhookRow>()).results;
  }

  // ---- a bot's own webhook, waiting for the owner (src/webhook-setup.ts)

  webhookRequest(agentId: string): Promise<WebhookRequestRow | null> {
    return this.q("SELECT setup, setup_until, hour, asks, request_id FROM webhook_requests WHERE workspace = ?1 AND agent_id = ?2", agentId).first<WebhookRequestRow>();
  }

  /**
   * A new lock in place of `seen`, the one this call found; a request that already waits stays. False when another call
   * replaced that one meanwhile, the hour's `max` is reached, or the agent ended or its address has a new holder.
   */
  async putWebhookLock(agent: { id: string; created_at: string }, seen: string | null, setup: string, until: string, hour: string, max: number): Promise<boolean> {
    const r = await this.q(
      `INSERT INTO webhook_requests (workspace, agent_id, setup, setup_until, hour)
       SELECT ?1, id, ?4, ?5, ?6 FROM agents WHERE workspace = ?1 AND id = ?2 AND created_at = ?3 AND approved_at IS NOT NULL AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?9)
       ON CONFLICT (workspace, agent_id) DO UPDATE SET setup = excluded.setup, setup_until = excluded.setup_until,
         asks = CASE WHEN hour = excluded.hour THEN asks + 1 ELSE 1 END, hour = excluded.hour
       WHERE webhook_requests.setup IS ?7 AND (webhook_requests.hour < excluded.hour OR (webhook_requests.hour = excluded.hour AND webhook_requests.asks < ?8))`,
      agent.id, agent.created_at, setup, until, hour, seen, max, this.who.now().toISOString(),
    ).run();
    return !!r.meta.changes;
  }

  /** Take back what waits for the owner, for the batch that saves or removes the webhook by hand: a card loaded before can't undo that. */
  dropWebhookRequest(agentId: string): D1PreparedStatement {
    return this.q("UPDATE webhook_requests SET request_id = NULL, url = NULL, key = NULL, tail = NULL, submitted_at = NULL WHERE workspace = ?1 AND agent_id = ?2", agentId);
  }

  /** Use up the lock `setup` for this request, in place of one that waits. A guard like putWebhook's: the batch fails unless that lock is still open. */
  putWebhookRequest(agentId: string, setup: string, r: { request_id: string; url: string; key: string; tail: string }): D1PreparedStatement[] {
    const now = this.who.now().toISOString();
    return [
      this.q(
        "SELECT CASE WHEN EXISTS (SELECT 1 FROM webhook_requests WHERE workspace = ?1 AND agent_id = ?2 AND setup = ?3 AND setup_until > ?4) THEN 1 ELSE abs(-9223372036854775808) END",
        agentId, setup, now,
      ),
      this.q(
        "UPDATE webhook_requests SET setup = NULL, request_id = ?3, url = ?4, key = ?5, tail = ?6, submitted_at = ?7 WHERE workspace = ?1 AND agent_id = ?2",
        agentId, r.request_id, r.url, r.key, r.tail, now,
      ),
    ];
  }

  private waitingSince(): [string, string] {
    const now = this.who.now();
    return [now.toISOString(), new Date(now.getTime() - WEBHOOK_REQUEST_MS).toISOString()];
  }

  /** The requests waiting for the owner, oldest first. */
  async webhookRequests(): Promise<WaitingWebhook[]> {
    return (await this.q(
      `SELECT r.request_id, r.agent_id, a.slug, a.name, r.tail, r.submitted_at, r.url, r.key, a.wake_runner,
         EXISTS (SELECT 1 FROM agent_webhooks w WHERE w.workspace = ?1 AND w.agent_id = r.agent_id) AS replaces ${WAITING_WEBHOOK} ORDER BY r.submitted_at`,
      ...this.waitingSince(),
    ).all<WaitingWebhook>()).results;
  }

  /**
   * The owner's answer to exactly this request, for the batch that audits it. The first statement is a guard: the batch
   * fails unless the request still waits, so a second tap, or a card that a newer request replaced, changes nothing.
   */
  answerWebhookRequest(requestId: string, approve: boolean): D1PreparedStatement[] {
    return [
      this.q(`SELECT CASE WHEN EXISTS (SELECT 1 ${WAITING_WEBHOOK} AND r.request_id = ?4) THEN 1 ELSE abs(-9223372036854775808) END`, ...this.waitingSince(), requestId),
      ...(approve
        ? [this.q(
            `INSERT INTO agent_webhooks (workspace, agent_id, url, key) SELECT workspace, agent_id, url, key FROM webhook_requests WHERE workspace = ?1 AND request_id = ?2 ${REPLACE_WEBHOOK}`,
            requestId,
          )]
        : []),
      this.q("UPDATE webhook_requests SET request_id = NULL, url = NULL, key = NULL, tail = NULL, submitted_at = NULL WHERE workspace = ?1 AND request_id = ?2", requestId),
    ];
  }

  /** Housekeeping: rows with no open lock, no waiting request and nothing left to count this hour. */
  async pruneWebhookRequests(): Promise<void> {
    const [now, since] = this.waitingSince();
    await this.q("DELETE FROM webhook_requests WHERE workspace = ?1 AND setup_until <= ?2 AND hour < ?3 AND (submitted_at IS NULL OR submitted_at <= ?4)", now, now.slice(0, 13), since).run();
  }

  /**
   * Take the turn to wake every bot that is due: live, approved, wake on, not tried within a minute nor too often
   * today, and holding unread mail newer than the mail it was last told about. "Newer" is by rowid, looked up from
   * that mail's id: D1 commits one batch at a time and a new row always gets the highest rowid, so mail that lands
   * late still counts as newer, which its created_at (stamped before the commit) can't promise.
   * The row moves on before the request goes out: if the Worker dies in between, that wake may be lost, and is never
   * sent twice (a run costs money). The mail stays unread, and the owner can send a test wake at /settings.
   */
  async claimWakes(attempt: string): Promise<Array<{ agent_id: string; slug: string; url: string; key: string; fails: number }>> {
    const due = `FROM agents a JOIN mail m ON m.workspace = ?1 AND m.to_agent = a.slug
      WHERE a.workspace = ?1 AND a.id = w.agent_id AND a.kind = 'bot' AND a.wake_runner <> 'off' AND a.approved_at IS NOT NULL
        AND a.revoked_at IS NULL AND (a.expires_at IS NULL OR a.expires_at > ?3)
        AND m.read_at IS NULL AND m.archived_at IS NULL AND m.rowid > COALESCE((SELECT rowid FROM mail WHERE id = w.covered_mail), 0)`;
    const newest = (column: string) => `(SELECT ${column} ${due} ORDER BY m.rowid DESC LIMIT 1)`;
    const now = this.who.now();
    const { results } = await this.q(
      `UPDATE agent_webhooks AS w SET prev_mail = covered_mail, covered_mail = ${newest("m.id")}, tried_mail = ${newest("m.id")},
         fails = CASE WHEN ${newest("m.rowid")} > COALESCE((SELECT rowid FROM mail WHERE id = w.tried_mail), 0) THEN 0 ELSE fails END,
         attempt = ?2, tried_at = ?3, result = ?4, day_count = CASE WHEN substr(tried_at, 1, 10) = substr(?3, 1, 10) THEN day_count + 1 ELSE 1 END
       WHERE w.workspace = ?1 AND (w.tried_at IS NULL OR w.tried_at <= ?5) AND (w.day_count < ?6 OR substr(w.tried_at, 1, 10) <> substr(?3, 1, 10))
         AND EXISTS (SELECT 1 ${due})
       RETURNING agent_id, (SELECT slug FROM agents WHERE id = agent_id) AS slug, url, key, fails`,
      attempt, now.toISOString(), NO_ANSWER, new Date(now.getTime() - 60_000).toISOString(), WAKES_PER_DAY,
    ).all<{ agent_id: string; slug: string; url: string; key: string; fails: number }>();
    return results;
  }

  /** What came of a claimed wake. `retry` gives the mail back, so the bot is due again. Only for the latest try. */
  async settleWake(agentId: string, attempt: string, result: string, retry: boolean): Promise<void> {
    await this.q(
      `UPDATE agent_webhooks SET result = ?4, fails = CASE WHEN ?5 THEN fails + 1 ELSE 0 END, covered_mail = CASE WHEN ?5 THEN prev_mail ELSE covered_mail END
       WHERE workspace = ?1 AND agent_id = ?2 AND attempt = ?3`,
      agentId, attempt, result, retry ? 1 : 0,
    ).run();
  }

  insertAgent(
    a: Omit<AgentRow, "wake_runner" | "role" | "role_confirmed_at" | "availability" | "expires_at"> & Partial<Pick<AgentRow, "wake_runner" | "role" | "role_confirmed_at" | "availability" | "expires_at">> & { key_hash: string },
  ): D1PreparedStatement {
    return this.q(
      `INSERT INTO agents (id, workspace, slug, name, kind, purpose, place, status, key_hash, created_by, created_at, approved_at, last_checked_at, last_seen_at, revoked_at, wake_runner, role, role_confirmed_at, availability, expires_at)
       VALUES (?2, ?1, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)`,
      a.id, a.slug, a.name, a.kind, a.purpose, a.place, a.status, a.key_hash, a.created_by, a.created_at, a.approved_at, a.last_checked_at, a.last_seen_at, a.revoked_at,
      a.wake_runner ?? "claude-code", a.role ?? "", a.role_confirmed_at ?? null, a.availability ?? "available", a.expires_at ?? null,
    );
  }

  /** A new key; a revoked agent is live again (its approval stays as it was), and one that had expired no longer expires. */
  setAgentKey(id: string, hash: string): D1PreparedStatement {
    return this.q(
      "UPDATE agents SET key_hash = ?3, revoked_at = NULL, expires_at = CASE WHEN expires_at <= ?4 THEN NULL ELSE expires_at END WHERE workspace = ?1 AND id = ?2",
      id, hash, this.who.now().toISOString(),
    );
  }

  /**
   * An agent replaces its own key, `from` by `to`. Unlike `setAgentKey` (the owner's) it brings nothing back: the
   * first statement is a guard like assertMailOpen, and the batch fails unless the agent is live and `from` is still
   * its key. So whoever holds a leaked key can't undo the owner's reset or revoke with a call already on its way.
   */
  rotateAgentKey(id: string, from: string, to: string): D1PreparedStatement[] {
    return [
      this.q(
        `SELECT CASE WHEN EXISTS (SELECT 1 FROM agents WHERE workspace = ?1 AND id = ?2 AND key_hash = ?3 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?4)) THEN 1 ELSE abs(-9223372036854775808) END`,
        id, from, this.who.now().toISOString(),
      ),
      this.q("UPDATE agents SET key_hash = ?3 WHERE workspace = ?1 AND id = ?2", id, to),
    ];
  }

  /**
   * An expired agent's address goes to a new registration: a new key and a fresh start, on the same row (mail
   * is kept by address, but nobody is working on it now). The first statement is a guard like assertMailOpen:
   * the batch fails unless the agent is still expired (`agentExpired` in SQL), so of two callers only one gets
   * the address, and an agent the owner just brought back is not overwritten.
   */
  reuseAgent(a: { id: string; slug: string }, f: { key_hash: string; created_by: string | null; created_at: string }): D1PreparedStatement[] {
    return [
      this.q(
        `SELECT CASE WHEN EXISTS (SELECT 1 FROM agents WHERE workspace = ?1 AND id = ?2 AND expires_at <= ?3 AND (revoked_at IS NULL OR revoked_at = expires_at)) THEN 1 ELSE abs(-9223372036854775808) END`,
        a.id, this.who.now().toISOString(),
      ),
      this.q(
        "UPDATE agents SET key_hash = ?3, created_by = ?4, created_at = ?5, last_checked_at = NULL, last_seen_at = NULL WHERE workspace = ?1 AND id = ?2",
        a.id, f.key_hash, f.created_by, f.created_at,
      ),
      this.q("UPDATE mail SET working_at = NULL WHERE workspace = ?1 AND to_agent = ?2 AND working_at IS NOT NULL AND done_at IS NULL AND failed_at IS NULL", a.slug),
      this.deleteWebhook(a.id), // the last holder's; no sweep may have closed that one yet
    ];
  }

  async touchAgent(id: string, f: { seen: string; checked?: string }): Promise<void> {
    await this.q("UPDATE agents SET last_seen_at = ?3, last_checked_at = COALESCE(?4, last_checked_at) WHERE workspace = ?1 AND id = ?2", id, f.seen, f.checked ?? null).run();
  }

  setAgentMode(mode: Workspace["agent_mode"]): D1PreparedStatement {
    return this.q("UPDATE workspaces SET agent_mode = ?2 WHERE slug = ?1", mode);
  }

  setOwnerKeyHash(hash: string | null): D1PreparedStatement {
    return this.q("UPDATE workspaces SET owner_key_hash = ?2 WHERE slug = ?1", hash);
  }

  /** Wrong owner keys in a row and when the last one came (kept in meta; cleared by a right key or a new key at /settings). */
  async ownerKeyMisses(): Promise<{ fails: number; last: string | null }> {
    const rows = (await this.q("SELECT key, value FROM meta WHERE workspace = ?1 AND key IN ('owner_key_fails', 'owner_key_last_fail')").all<{ key: string; value: string }>()).results;
    const of = (k: string) => rows.find((r) => r.key === k)?.value ?? null;
    return { fails: Number(of("owner_key_fails") ?? 0) || 0, last: of("owner_key_last_fail") };
  }

  /** One more wrong owner key; the count is raised in SQL, so two misses at once both count. */
  ownerKeyMiss(at: string): D1PreparedStatement[] {
    return [
      this.q("INSERT INTO meta (workspace, key, value) VALUES (?1, 'owner_key_fails', '1') ON CONFLICT(workspace, key) DO UPDATE SET value = CAST(CAST(meta.value AS INTEGER) + 1 AS TEXT)"),
      this.q("INSERT INTO meta (workspace, key, value) VALUES (?1, 'owner_key_last_fail', ?2) ON CONFLICT(workspace, key) DO UPDATE SET value = excluded.value", at),
    ];
  }

  clearOwnerKeyMisses(): D1PreparedStatement {
    return this.q("DELETE FROM meta WHERE workspace = ?1 AND key IN ('owner_key_fails', 'owner_key_last_fail')");
  }

  // ------------------------------------------------------------------ API tokens

  /** Live API tokens of this workspace that expire within `days` days, soonest first. */
  async expiringTokens(days: number): Promise<Array<{ label: string; expires_at: string }>> {
    const now = this.who.now();
    const rows = await this.q(
      `SELECT label, expires_at FROM api_tokens WHERE workspace = ?1 AND revoked_at IS NULL AND expires_at IS NOT NULL
       AND expires_at > ?2 AND expires_at <= ?3 ORDER BY expires_at`,
      now.toISOString(),
      new Date(now.getTime() + days * 86_400_000).toISOString(),
    ).all<{ label: string; expires_at: string }>();
    return rows.results;
  }

  // ------------------------------------------------------------------ OAuth apps (/settings Connected apps)

  oauthApp(clientId: string): Promise<OAuthAppRow | null> {
    return this.q(`SELECT ${OAUTH_APP_COLS} FROM oauth_apps WHERE workspace = ?1 AND oauth_client_id = ?2`, clientId).first<OAuthAppRow>();
  }

  async oauthApps(): Promise<OAuthAppRow[]> {
    return (await this.q(`SELECT ${OAUTH_APP_COLS} FROM oauth_apps WHERE workspace = ?1 ORDER BY last_seen_at DESC, app_id`).all<OAuthAppRow>()).results;
  }

  /** Unique owner-nicknamed `app_id -> label` map for this workspace (omits collisions). */
  async oauthAppLabels(): Promise<Record<string, string>> {
    const rows = (await this.q("SELECT app_id, label FROM oauth_apps WHERE workspace = ?1").all<{ app_id: string; label: string }>()).results;
    const counts = new Map<string, number>();
    for (const r of rows) counts.set(r.app_id, (counts.get(r.app_id) ?? 0) + 1);
    const out: Record<string, string> = {};
    for (const r of rows) if (r.label && counts.get(r.app_id) === 1) out[r.app_id] = r.label;
    return out;
  }

  /**
   * Remember an OAuth client's metadata without flapping: every call (including `initialize`) fills
   * empty hint columns once and touches `last_seen_at` at most hourly; forgetting the app at
   * /settings clears its row if fresh hints are wanted. Unnamed rows are capped at
   * MAX_UNNAMED_OAUTH_APPS per workspace.
   */
  async recordOAuthApp(p: {
    oauthClientId: string;
    appId: string;
    clientName: string;
    clientTitle: string;
    product: string;
    userAgent: string;
    oauthRedirect: string;
    now: string;
    existing?: OAuthAppRow | null;
  }): Promise<OAuthAppRow> {
    const cur = p.existing === undefined ? await this.oauthApp(p.oauthClientId) : p.existing;
    if (!cur) {
      await this.batch([
        this.q(
          `INSERT INTO oauth_apps (workspace, oauth_client_id, app_id, label, client_name, client_title, product, user_agent, oauth_redirect, first_seen_at, last_seen_at)
           VALUES (?1, ?2, ?3, '', ?4, ?5, ?6, ?7, ?8, ?9, ?9)
           ON CONFLICT(workspace, oauth_client_id) DO UPDATE SET
             client_name = CASE WHEN oauth_apps.client_name = '' THEN excluded.client_name ELSE oauth_apps.client_name END,
             client_title = CASE WHEN oauth_apps.client_title = '' THEN excluded.client_title ELSE oauth_apps.client_title END,
             product = CASE WHEN oauth_apps.product = '' THEN excluded.product ELSE oauth_apps.product END,
             user_agent = CASE WHEN oauth_apps.user_agent = '' THEN excluded.user_agent ELSE oauth_apps.user_agent END,
             oauth_redirect = CASE WHEN oauth_apps.oauth_redirect = '' THEN excluded.oauth_redirect ELSE oauth_apps.oauth_redirect END,
             last_seen_at = excluded.last_seen_at`,
          p.oauthClientId, p.appId, p.clientName, p.clientTitle, p.product, p.userAgent, p.oauthRedirect, p.now,
        ),
        this.q(
          `DELETE FROM oauth_apps WHERE workspace = ?1 AND label = '' AND oauth_client_id NOT IN (
             SELECT oauth_client_id FROM oauth_apps WHERE workspace = ?1 AND label = '' ORDER BY last_seen_at DESC, oauth_client_id DESC LIMIT ?2
           )`,
          MAX_UNNAMED_OAUTH_APPS,
        ),
      ]);
      return (await this.oauthApp(p.oauthClientId)) ?? {
        oauth_client_id: p.oauthClientId, app_id: p.appId, label: "",
        client_name: p.clientName, client_title: p.clientTitle, product: p.product,
        user_agent: p.userAgent, oauth_redirect: p.oauthRedirect, first_seen_at: p.now, last_seen_at: p.now,
      };
    }
    const seenMs = Date.parse(cur.last_seen_at);
    const nowMs = Date.parse(p.now);
    const staleTouch = !Number.isFinite(seenMs) || nowMs - seenMs >= OAUTH_APP_TOUCH_MS;
    const needsFill =
      (!cur.client_name && !!p.clientName) ||
      (!cur.client_title && !!p.clientTitle) ||
      (!cur.product && !!p.product) ||
      (!cur.user_agent && !!p.userAgent) ||
      (!cur.oauth_redirect && !!p.oauthRedirect);
    if (!needsFill && !staleTouch) return cur;
    if (needsFill) {
      await this.q(
        `UPDATE oauth_apps SET
           client_name = CASE WHEN client_name = '' THEN ?3 ELSE client_name END,
           client_title = CASE WHEN client_title = '' THEN ?4 ELSE client_title END,
           product = CASE WHEN product = '' THEN ?5 ELSE product END,
           user_agent = CASE WHEN user_agent = '' THEN ?6 ELSE user_agent END,
           oauth_redirect = CASE WHEN oauth_redirect = '' THEN ?7 ELSE oauth_redirect END,
           last_seen_at = ?8
         WHERE workspace = ?1 AND oauth_client_id = ?2`,
        p.oauthClientId, p.clientName, p.clientTitle, p.product, p.userAgent, p.oauthRedirect, p.now,
      ).run();
      return {
        ...cur,
        client_name: cur.client_name || p.clientName,
        client_title: cur.client_title || p.clientTitle,
        product: cur.product || p.product,
        user_agent: cur.user_agent || p.userAgent,
        oauth_redirect: cur.oauth_redirect || p.oauthRedirect,
        last_seen_at: p.now,
      };
    }
    await this.q("UPDATE oauth_apps SET last_seen_at = ?3 WHERE workspace = ?1 AND oauth_client_id = ?2", p.oauthClientId, p.now).run();
    return { ...cur, last_seen_at: p.now };
  }

  setOAuthAppLabel(clientId: string, label: string): D1PreparedStatement {
    return this.q("UPDATE oauth_apps SET label = ?3 WHERE workspace = ?1 AND oauth_client_id = ?2", clientId, label);
  }

  deleteOAuthApp(clientId: string): D1PreparedStatement {
    return this.q("DELETE FROM oauth_apps WHERE workspace = ?1 AND oauth_client_id = ?2", clientId);
  }
}

export const MAX_UNNAMED_OAUTH_APPS = 100;
export const OAUTH_APP_TOUCH_MS = 3_600_000;
export const OAUTH_APP_PRUNE_MS = 90 * 86_400_000;

export type OAuthAppRow = {
  oauth_client_id: string;
  app_id: string;
  label: string;
  client_name: string;
  client_title: string;
  product: string;
  user_agent: string;
  oauth_redirect: string;
  first_seen_at: string;
  last_seen_at: string;
};
const OAUTH_APP_COLS = "oauth_client_id, app_id, label, client_name, client_title, product, user_agent, oauth_redirect, first_seen_at, last_seen_at";

export type MailRow = {
  id: string;
  thread_id: string;
  message_id: string;
  to_agent: string;
  from_agent: string;
  subject: string;
  body: string;
  reply_to: string | null;
  box: string | null;
  created_at: string;
  read_at: string | null;
  done_at: string | null;
  archived_at: string | null;
  working_at: string | null;
  failed_at: string | null;
  /** The message this one answers as a result (`done` with `result`); null for every other message. */
  result_of: string | null;
  from_client?: string | null;
  from_declared?: string | null;
  from_app?: string | null;
};
const MAIL_COLS = "id, thread_id, message_id, to_agent, from_agent, subject, body, reply_to, box, created_at, read_at, done_at, archived_at, working_at, failed_at, result_of, from_client, from_declared, from_app";

export type LinkTable = "box_contacts" | "box_playbooks";
export type LinkRowData = { box_id: string; contact_id?: string; playbook_id?: string; relation?: string; created_at: string } & Record<string, string | undefined>;
/** One attachment row a box write added or removed (recorded in its history event for undo). */
export type LinkChange = { table: LinkTable; row: LinkRowData };
const linkKeys = (table: LinkTable) => (table === "box_contacts" ? ["box_id", "contact_id", "relation"] : ["box_id", "playbook_id"]);

/** ` AND l.ref/title contains` for a box or contact row named `table`; `like` is the needle's parameter. */
function linked(col: "box_id" | "contact_id", table: string, like: string): string {
  return `FROM links l WHERE l.workspace = ?1 AND l.${col} = ${table}.id AND l.archived_at IS NULL AND (instr(lower(l.ref), ${like}) > 0 OR instr(lower(l.title), ${like}) > 0)`;
}

/** The newest matching link as `kind "title"`, so a hit found through a link can say so. */
function viaLink(col: "box_id" | "contact_id", table: string, like: string): string {
  return `(SELECT l.kind || ' "' || COALESCE(l.title, l.ref) || '"' ${linked(col, table, like)} ORDER BY l.created_at DESC LIMIT 1) AS via_link`;
}

// -------------------------------------------------------------------- registry

export async function listWorkspaces(db: D1Database): Promise<Workspace[]> {
  return (await db.prepare("SELECT * FROM workspaces ORDER BY slug").all<Workspace>()).results;
}

export function getWorkspace(db: D1Database, slug: string): Promise<Workspace | null> {
  return db.prepare("SELECT * FROM workspaces WHERE slug = ?1").bind(slug).first<Workspace>();
}

/** The workspace an email belongs to (pass it normalized), and whether it has signed in before. */
export function workspaceOfEmail(db: D1Database, email: string): Promise<{ workspace: string; verified_at: string | null } | null> {
  return db.prepare("SELECT workspace, verified_at FROM workspace_emails WHERE email = ?1").bind(email).first<{ workspace: string; verified_at: string | null }>();
}

/**
 * Give a new email its own workspace: the workspace, the email's mapping and the starter overview in
 * one transaction. The email is the primary key of workspace_emails, so of two concurrent first
 * requests one commits and the other rolls back entirely; it then finds the winner's workspace.
 * Returns the email's workspace slug.
 */
export async function provisionWorkspace(db: D1Database, p: { email: string; slugBase: string; name: string; overview: string; now: string }): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const taken = new Set((await db.prepare("SELECT slug FROM workspaces WHERE slug = ?1 OR substr(slug, 1, length(?2)) = ?2").bind(p.slugBase, `${p.slugBase}-`).all<{ slug: string }>()).results.map((r) => r.slug));
    let slug = p.slugBase;
    for (let i = 2; taken.has(slug); i++) slug = `${p.slugBase}-${i}`;
    try {
      await db.batch([
        db.prepare("INSERT INTO workspaces (slug, name, owner_email, agent_mode) VALUES (?1, ?2, ?3, 'light')").bind(slug, p.name, p.email),
        db.prepare("INSERT INTO workspace_emails (email, workspace, verified_at, created_at) VALUES (?1, ?2, ?3, ?3)").bind(p.email, slug, p.now),
        db.prepare("INSERT INTO docs (workspace, key, body, updated_at) VALUES (?1, 'overview', ?2, ?3)").bind(slug, p.overview, p.now),
        db.prepare("INSERT INTO events (workspace, at, actor, action, entity, entity_id) VALUES (?1, ?2, ?3, 'create', 'workspace', ?1)").bind(slug, p.now, p.email),
      ]);
      return slug;
    } catch (err) {
      const mine = await workspaceOfEmail(db, p.email);
      if (mine) return mine.workspace; // a concurrent first request created it
      if (attempt === 4) throw err; // else the slug was taken in between: try the next one
    }
  }
  throw new Error("unreachable");
}

/** Count one MCP request for this workspace in this minute ("2026-10-03T22:01"); returns the count so far. */
export async function countRequest(db: D1Database, workspace: string, minute: string): Promise<number> {
  const row = await db
    .prepare("INSERT INTO request_counts (workspace, minute, count) VALUES (?1, ?2, 1) ON CONFLICT (workspace, minute) DO UPDATE SET count = count + 1 RETURNING count")
    .bind(workspace, minute)
    .first<{ count: number }>();
  return row?.count ?? 1;
}

/** Forget request counts older than `before` (the cron keeps the table small). */
/** Idempotency keys older than `before` (an ISO time) are dropped; the cron calls this. */
export async function pruneIdempotency(db: D1Database, before: string): Promise<void> {
  await db.prepare("DELETE FROM idempotency WHERE created_at < ?1").bind(before).run();
}

/** How long an idempotency key replays its first result. */
export const IDEMPOTENCY_MS = 86_400_000;

export async function pruneRequestCounts(db: D1Database, before: string): Promise<void> {
  await db.prepare("DELETE FROM request_counts WHERE minute < ?1").bind(before).run();
}

/**
 * Use a link code: the email joins the code's workspace. The code is claimed on its own first
 * (once, unexpired: of two concurrent uses only one gets it), then the email moves, with any `extra`
 * statements (deleting the email's empty old workspace), in one transaction. Returns the workspace
 * joined, or null for an unknown, used or expired code.
 */
export async function redeemLinkCode(db: D1Database, p: { codeHash: string; email: string; now: string; extra: D1PreparedStatement[] }): Promise<string | null> {
  const claim = await db
    .prepare("UPDATE link_codes SET used_at = ?2, used_by = ?3 WHERE code_hash = ?1 AND used_at IS NULL AND expires_at > ?2 RETURNING workspace")
    .bind(p.codeHash, p.now, p.email)
    .first<{ workspace: string }>();
  if (!claim) return null;
  await db.batch([
    ...p.extra,
    db.prepare("INSERT INTO workspace_emails (email, workspace, verified_at) VALUES (?1, ?2, ?3) ON CONFLICT (email) DO UPDATE SET workspace = excluded.workspace, verified_at = excluded.verified_at").bind(p.email, claim.workspace, p.now),
  ]);
  return claim.workspace;
}

/** The workspace a (hashed) link code points to, if it's still usable. */
export async function linkCodeWorkspace(db: D1Database, codeHash: string, now: string): Promise<string | null> {
  return (await db.prepare("SELECT workspace FROM link_codes WHERE code_hash = ?1 AND used_at IS NULL AND expires_at > ?2").bind(codeHash, now).first<{ workspace: string }>())?.workspace ?? null;
}

/** Record the first time Access proved this email. */
export async function markEmailVerified(db: D1Database, email: string, now: string): Promise<void> {
  await db.prepare("UPDATE workspace_emails SET verified_at = ?2 WHERE email = ?1 AND verified_at IS NULL").bind(email, now).run();
}

/** A live API token by its hash: not revoked, not expired. */
export function apiToken(db: D1Database, hash: string, now: string): Promise<{ id: string; workspace: string; label: string; expires_at: string | null } | null> {
  return db
    .prepare("SELECT id, workspace, label, expires_at FROM api_tokens WHERE token_hash = ?1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)")
    .bind(hash, now)
    .first<{ id: string; workspace: string; label: string; expires_at: string | null }>();
}

export async function touchApiToken(db: D1Database, id: string, now: string): Promise<void> {
  await db.prepare("UPDATE api_tokens SET last_used_at = ?2 WHERE id = ?1").bind(id, now).run();
}

/** The live agent holding a key, found before any Store exists (the bearer path). */
export function agentByKey(db: D1Database, hash: string, now = new Date().toISOString()): Promise<{ workspace: string; slug: string } | null> {
  return db
    .prepare("SELECT workspace, slug FROM agents WHERE key_hash = ?1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?2)")
    .bind(hash, now)
    .first<{ workspace: string; slug: string }>();
}

/** Forget unnamed OAuth apps not seen since `before`; the cron calls this. */
export async function pruneStaleOAuthApps(db: D1Database, before: string): Promise<void> {
  await db.prepare("DELETE FROM oauth_apps WHERE label = '' AND last_seen_at < ?1").bind(before).run();
}
