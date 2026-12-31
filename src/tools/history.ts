import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ToolContext } from "../env";
import { AGENT_FIELDS, BOX_FIELDS, CONTACT_FIELDS, LINK_FIELDS, MAIL_FIELDS, TASK_FIELDS, UserError, agentExpired, isMember, jsonOr } from "../db";
import type { AgentRow, EventRow, LinkChange, Store } from "../store";
import { PLAYBOOK_FIELDS } from "../playbooks";
import { type ToolDef, guarded } from "../server";
import { WRITE } from "./write";
import { gate, keys } from "./gate";
import { human, parseWhen, truncate } from "../format";

type Payload = {
  v?: number;
  before?: Record<string, unknown> | string | null;
  after?: Record<string, unknown>;
  spawned?: string;
  event?: number;
  links?: { attached?: LinkChange[]; detached?: LinkChange[] };
  ops?: Op[];
  [k: string]: unknown;
};

/**
 * Undo works in operations, and every undo records the ones it applied, so undoing an undo is just
 * applying their inverses (redo, to any depth). `set` puts columns from `from` (what the change left)
 * back to `to`, skipping any column that changed again since; attach/detach add or remove one
 * box_contacts / box_playbooks row, recorded in full so it comes back exactly.
 */
type SetOp = { op: "set"; entity: string; id: string; from: Record<string, unknown>; to: Record<string, unknown>; note?: "next" };
type LinkOp = { op: "attach" | "detach" } & LinkChange;
type Op = SetOp | LinkOp;

const inverse = (o: Op): Op => (o.op === "set" ? { ...o, from: o.to, to: o.from } : { ...o, op: o.op === "attach" ? "detach" : "attach" });

const FIELDS: Record<string, readonly string[]> = { box: BOX_FIELDS, contact: CONTACT_FIELDS, task: TASK_FIELDS, link: LINK_FIELDS, playbook: PLAYBOOK_FIELDS, agent: AGENT_FIELDS, mail: MAIL_FIELDS, doc: ["body"] };
const ARCHIVABLE = new Set(["box", "contact", "note", "link", "playbook"]);
type Rowed = "box" | "contact" | "task" | "note" | "link" | "playbook" | "agent" | "mail";
const UPDATE_ACTIONS = new Set(["update", "replace", "append"]);
const SHOW_CHANGES = 3;
/** What src/messages.ts puts in `settings` when the owner names a chat. */
export const CHAT_NAME = "chat name";

// Tool definitions are built once per isolate, not per request: building the zod schemas (and their
// first-use setup) was ~2 ms of every request. The SDK still converts them to JSON Schema per request.
const DEF_HISTORY = {
  title: "History and undo",
  description:
    "What changed, and undo. Without `undo`: recent changes, newest first, each starting with its event #, filtered by box, contact and/or since (default: the last 24 hours when no box or contact is given). With `undo` = an event #: the first call shows what would change; call again with confirm=true to do it. Undo restores an update's previous values and attachments (fields changed again since are left alone), archives something that was created (a task is cancelled), restores something archived, puts back or archives a business, cancels the task a playbook trigger created, and reverses an earlier undo. Only undo when the owner asked.",
  inputSchema: z.object({
    box: z.string().optional().describe("Only this box and its tasks, notes and links"),
    contact: z.string().optional().describe("Only this contact and their tasks, notes and links"),
    since: z.string().optional().describe("ISO date or datetime"),
    limit: z.number().int().min(1).max(100).default(25),
    undo: z.number().int().positive().optional().describe("Event # to undo"),
    confirm: z.boolean().default(false),
    ...keys,
  }),
  annotations: { ...WRITE, destructiveHint: true },
} satisfies ToolDef;

export function registerHistoryTool(server: McpServer, ctx: ToolContext) {
  const tz = ctx.workspace.timezone;

  server.registerTool(
    "boxbook_history",
    DEF_HISTORY,
    // Listing is a read; undo is a heavy write.
    guarded(gate(ctx, "read", async (a) => (a.undo !== undefined ? undo(ctx, tz, a.undo, a.confirm) : list(ctx, tz, a)), (a) => (a.undo !== undefined ? "heavy" : "read"))),
  );
}

async function list(ctx: ToolContext, tz: string, a: { box?: string; contact?: string; since?: string; limit: number }): Promise<string> {
  const b = a.box ? await ctx.store.resolveBox(a.box, { includeArchived: true }) : undefined;
  const c = a.contact ? await ctx.store.resolveContact(a.contact, { includeArchived: true }) : undefined;
  const since = a.since ? parseWhen(a.since, tz) : b || c ? null : new Date(ctx.now().getTime() - 86_400_000).toISOString();
  const rows = await ctx.store.events({ since, boxId: b?.id, contactId: c?.id, limit: a.limit });
  if (!rows.length) return `No changes${since ? ` since ${human(since, tz)}` : ""}.`;
  const names = await lookups(ctx.store, rows);
  return rows
    .map((e) => {
      const detail = describe(e, parse(e.data), names, tz);
      return `#${e.id} · ${human(e.at, tz)} · ${who(e)} · ${e.action} ${names.label(e.entity, e.entity_id)}${detail ? ` · ${detail}` : ""}`;
    })
    .join("\n");
}

async function undo(ctx: ToolContext, tz: string, id: number, confirm: boolean): Promise<string> {
  const e = await ctx.store.event(id);
  if (!e) throw new UserError(`No event #${id}. Find it with boxbook_history.`);
  const prior = await ctx.store.undoOf(id);
  if (prior) {
    let last = prior.id;
    for (let u = await ctx.store.undoOf(last); u; u = await ctx.store.undoOf(last)) last = u.id;
    throw new UserError(`Event #${id} was already undone (#${prior.id}). To reverse that, undo #${last}.`);
  }

  const data = parse(e.data);
  const now = ctx.now().toISOString();
  const ops = await opsFor(ctx, e, data, now);
  const names = await lookups(ctx.store, [e], opIds(ops));
  const what = `${e.action} ${names.label(e.entity, e.entity_id)}`;
  const stmts: D1PreparedStatement[] = [];
  const lines: string[] = [];
  const applied: Op[] = [];
  const skipped: Array<{ col: string; now: unknown }> = [];

  for (const op of ops) {
    if (op.op === "set") {
      const cur = await currentRow(ctx, op);
      if (!cur) continue;
      const to: Record<string, unknown> = {};
      const from: Record<string, unknown> = {};
      for (const col of Object.keys(op.to)) {
        if (!same(cur[col], op.from[col])) {
          if (!op.note) skipped.push({ col, now: cur[col] });
        } else if (!same(cur[col], op.to[col])) {
          to[col] = op.to[col] ?? null;
          from[col] = cur[col] ?? null;
        }
      }
      if (op.entity === "agent") {
        // A confirmation belongs to the role it was given for. It comes back only together with that
        // role (the op names the role, and that is the role the agent ends up with) ...
        const role = "role" in to ? to.role : cur.role;
        if (to.role_confirmed_at && !("role" in op.to && same(role, op.to.role))) {
          delete to.role_confirmed_at;
          delete from.role_confirmed_at;
        }
        // ... and a role put back without its confirmation is unconfirmed, as when the agent changes it.
        if ("role" in to && !to.role_confirmed_at && cur.role_confirmed_at) {
          to.role_confirmed_at = null;
          from.role_confirmed_at = cur.role_confirmed_at;
        }
      }
      if (!Object.keys(to).length) continue;
      if (op.entity === "mail") assertMailMarks({ ...cur, ...to }, id);
      // Delivering a retracted result again: only while no newer result for the same message stands.
      if (op.entity === "mail" && "archived_at" in to && !to.archived_at && cur.result_of) {
        const standing = await ctx.store.resultFor(cur.result_of as string, cur.from_agent as string);
        if (standing && standing.id !== cur.id) throw new UserError(`Can't undo #${id}: a newer result (${standing.message_id}) already answers that message. Retract that one first.`);
      }
      stmts.push(setStatement(ctx, op, to));
      applied.push({ ...op, from, to });
      lines.push(...setLines(op, from, to, cur, names, tz));
    } else {
      const there = await ctx.store.linkRowExists(op.table, op.row);
      if (op.op === "attach" ? there : !there) continue;
      stmts.push(op.op === "attach" ? ctx.store.insertLinkRow(op.table, op.row) : ctx.store.deleteLinkRow(op.table, op.row));
      applied.push(op);
      lines.push(linkLine(op, names));
    }
  }
  if (!applied.length) {
    throw new UserError(
      skipped.length
        ? `Nothing to undo in #${id}: ${skipped.map((x) => x.col).join(", ")} changed since (now ${skipped.map((x) => show(x.col, x.now, names, tz)).join(", ")}). Make the change directly instead.`
        : `Nothing to undo in #${id}: those fields already have their earlier values.`,
    );
  }
  for (const x of skipped) lines.push(`${x.col}: left as is (changed since)`);

  if (!confirm) {
    return [`Would undo #${id} (${what}, ${human(e.at, tz)} by ${who(e)}):`, ...lines.map((l) => `- ${l}`), "Call again with confirm=true to do it."].join("\n");
  }
  await ctx.store.batch([...stmts, ctx.store.audit("undo", e.entity as never, e.entity_id, { event: id, action: e.action, ops: applied })]);
  return [`Undid #${id} (${what}):`, ...lines.map((l) => `- ${l}`)].join("\n");
}

/** What undoing an event means, as operations. Throws when it can't be undone. */
async function opsFor(ctx: ToolContext, e: EventRow, data: Payload, now: string): Promise<Op[]> {
  const subject = `${e.entity} from #${e.id}`;
  // The owner's choices at /settings are changed there: every /settings event carries a `settings`
  // marker in its data (a client can call itself "settings", so the label alone doesn't count).
  // Changes to agents are the owner's to undo, not another agent's.
  if (data.settings === CHAT_NAME) throw new UserError(`#${e.id} is a chat the owner named on the Messages page. Change it there: ${ctx.env.PUBLIC_URL}/messages/${e.entity_id}`);
  if (data.settings !== undefined) throw new UserError(`#${e.id} was made at the settings page. Change it there: ${ctx.env.PUBLIC_URL}/settings.`);
  if (e.entity === "agent" && !isPerson(ctx)) {
    throw new UserError("Only the owner can undo changes to agents (pass owner_key, or do it from a signed-in chat).");
  }
  if (e.entity === "agent") {
    const a = (await ctx.store.row("agent", e.entity_id)) as unknown as AgentRow | null;
    if (!a) throw new UserError(`The ${subject} no longer exists.`);
    // An expired agent's address can go to a new holder on the same row: an earlier event is about the one before.
    if (a.created_at > e.at) throw new UserError(`#${e.id} can't be undone: [${a.slug}] was registered again since, by a new agent. Change it at ${ctx.env.PUBLIC_URL}/settings.`);
    if (data.key === "rotated") throw new UserError(`#${e.id}: a replaced key can't be put back. Reset key at ${ctx.env.PUBLIC_URL}/settings makes a new one.`);
    if (agentExpired(a, now)) throw new UserError(`#${e.id} can't be undone: [${a.slug}] has expired. Reset key at ${ctx.env.PUBLIC_URL}/settings brings it back.`);
    // Undoing a registration, on a new address or a freed one, revokes the agent.
    if (e.action === "create" || data.reregistered) {
      if (a.revoked_at) throw new UserError("That agent is already revoked.");
      return [{ op: "set", entity: "agent", id: a.id, from: { revoked_at: null }, to: { revoked_at: now } }];
    }
  }
  if (e.entity === "mail") await mayRetract(ctx, e, data);
  if (e.action === "undo") {
    if (!Array.isArray(data.ops)) throw new UserError(`#${e.id} was recorded before undos could be reversed. Make the change directly instead.`);
    const ops = data.ops.map(inverse).reverse();
    return e.entity === "mail" ? await unreadOnly(ctx, e, ops) : ops;
  }
  if (e.action === "send" && e.entity === "mail") {
    // Retract every copy of the message that's still unread; opened copies stay delivered.
    const ids = new Set(Array.isArray(data.rows) ? (data.rows as string[]) : []);
    const ops: Op[] = (await ctx.store.rowsOfMessage(e.entity_id))
      .filter((r) => ids.has(r.id) && !r.archived_at && !r.read_at)
      .map((r) => ({ op: "set", entity: "mail", id: r.id, from: { archived_at: null }, to: { archived_at: now } }));
    if (!ops.length) throw new UserError(`Nothing to retract in #${e.id}: every copy was already opened.`);
    return ops;
  }
  if (UPDATE_ACTIONS.has(e.action) && FIELDS[e.entity] && data.before !== undefined && data.before !== null) {
    const fields = FIELDS[e.entity];
    const before: Record<string, unknown> = typeof data.before === "string" ? { body: data.before } : data.before;
    const cur: Record<string, unknown> | null = e.entity === "doc" ? await ctx.store.overview() : await ctx.store.row(e.entity as Rowed, e.entity_id);
    if (!cur) throw new UserError(`The ${subject} no longer exists.`);
    const from: Record<string, unknown> = {};
    const to: Record<string, unknown> = {};
    for (const [col, old] of Object.entries(before)) {
      if (!fields.includes(col)) continue;
      from[col] = data.v === 2 ? (data.after?.[col] ?? null) : cur[col]; // what the change left (older events: assume current)
      to[col] = old ?? null;
    }
    const ops: Op[] = [];
    if (Object.keys(to).length) ops.push({ op: "set", entity: e.entity, id: e.entity === "doc" ? "overview" : e.entity_id, from, to });
    if (typeof data.spawned === "string") ops.push({ op: "set", entity: "task", id: data.spawned, from: { status: "open", completed_at: null }, to: { status: "cancelled", completed_at: now }, note: "next" });
    for (const l of data.links?.attached ?? []) ops.push({ op: "detach", ...l });
    for (const l of data.links?.detached ?? []) ops.push({ op: "attach", ...l });
    return ops;
  }
  if (e.action === "create" && e.entity === "task") {
    const t = await ctx.store.task(e.entity_id);
    if (!t) throw new UserError(`The ${subject} no longer exists.`);
    if (t.status === "cancelled") throw new UserError(`That task is already cancelled.`);
    return [{ op: "set", entity: "task", id: t.id, from: { status: t.status, completed_at: t.completed_at }, to: { status: "cancelled", completed_at: now } }];
  }
  if (["create", "archive", "restore"].includes(e.action) && ARCHIVABLE.has(e.entity)) {
    const row = await ctx.store.row(e.entity as Rowed, e.entity_id);
    if (!row) throw new UserError(`The ${subject} no longer exists.`);
    const archiving = e.action !== "archive";
    if (archiving && row.archived_at) throw new UserError(`That ${e.entity} is already archived.`);
    if (!archiving && !row.archived_at) throw new UserError(`That ${e.entity} isn't archived anymore.`);
    return [{ op: "set", entity: e.entity, id: e.entity_id, from: { archived_at: row.archived_at ?? null }, to: { archived_at: archiving ? now : null } }];
  }
  if (e.action === "fire" && typeof data.task === "string") {
    const t = await ctx.store.task(data.task);
    if (!t) throw new UserError(`The task from #${e.id} no longer exists.`);
    if (t.status !== "open") throw new UserError(`The "Run playbook" task from #${e.id} is already ${t.status}.`);
    return [{ op: "set", entity: "task", id: t.id, from: { status: "open", completed_at: null }, to: { status: "cancelled", completed_at: now } }];
  }
  if (e.action === "upsert" && e.entity === "business") {
    if (data.v !== 2 || !data.after) throw new UserError(`#${e.id} was recorded before business changes kept their old values. Make the change directly instead.`);
    const after = { name: data.after.name, summary: data.after.summary ?? null, archived_at: data.after.archived_at ?? null };
    if (!data.before) return [{ op: "set", entity: "business", id: e.entity_id, from: { archived_at: null }, to: { archived_at: now } }];
    const b = data.before as Record<string, unknown>;
    return [{ op: "set", entity: "business", id: e.entity_id, from: after, to: { name: b.name, summary: b.summary ?? null, archived_at: b.archived_at ?? null } }];
  }
  throw new UserError(`Can't undo #${e.id} ("${e.action} ${e.entity}"). Make the change directly instead.`);
}

/**
 * A person: whoever proved the owner key, or a signed-in member who isn't acting as an agent. In standard mode
 * undo needs an agent key, so there a signed-in member who passes one (never an agent-key bearer) is still a person.
 */
const isPerson = (ctx: ToolContext): boolean =>
  !!ctx.owner || (isMember(ctx.user) && !ctx.bearerAgent && (!ctx.agent || ctx.workspace.agent_mode === "standard"));

/** Mail is retracted by its sender, a signed-in person (without an agent identity) or the owner key. */
async function mayRetract(ctx: ToolContext, e: EventRow, data: Payload): Promise<void> {
  // A done mark, and the undo of one (redo), is the mailbox holder's (or a person's): no copy is retracted or delivered.
  const sets = e.action === "undo" ? (data.ops ?? []).filter((o) => o.op === "set") : [];
  const marks = sets.length > 0 && sets.every((o) => !("archived_at" in o.from) && !("archived_at" in o.to));
  if (e.action === "update" || marks) {
    const mine = await ctx.store.row("mail", marks ? sets[0].id : e.entity_id);
    const person = isPerson(ctx);
    if (mine && !person && ctx.agent?.slug !== mine.to_agent) throw new UserError("Only the mailbox's own agent or the owner can undo a mark on its mail (pass owner_key, or do it from a signed-in chat).");
    return;
  }
  const first = e.action === "send" ? (Array.isArray(data.rows) ? data.rows[0] : undefined) : data.ops?.find((o) => o.op === "set")?.id;
  const row = typeof first === "string" ? await ctx.store.row("mail", first) : null;
  if (!row) return; // nothing to retract
  const person = isPerson(ctx);
  if (!person && ctx.agent?.slug !== row.from_agent) {
    throw new UserError("Only the sender or the owner can retract mail (pass owner_key, or do it from a signed-in chat).");
  }
}

/**
 * Undo restores one event's columns at a time, so it could leave a copy's marks in a state no call can
 * reach: closed twice over, or in progress or closed yet unread (peek would count it and wake its agent).
 */
function assertMailMarks(row: Record<string, unknown>, id: number): void {
  if (row.archived_at) return;
  if (row.done_at && row.failed_at) throw new UserError(`Undoing #${id} would leave that message both done and failed. Undo the later mark first.`);
  if (!row.read_at && (row.working_at || row.done_at || row.failed_at)) {
    throw new UserError(`Undoing #${id} would leave that message unread though it is ${row.failed_at ? "failed" : row.done_at ? "done" : "being worked on"}. Undo the later mark first.`);
  }
}

/** Of an undo's mail operations, keep the ones that don't retract a copy already opened (undoing a redo). */
async function unreadOnly(ctx: ToolContext, e: EventRow, ops: Op[]): Promise<Op[]> {
  const keep: Op[] = [];
  for (const o of ops) {
    if (o.op === "set" && o.entity === "mail" && o.to.archived_at) {
      const row = await ctx.store.row("mail", o.id);
      if (!row || row.read_at) continue;
    }
    keep.push(o);
  }
  if (!keep.length) throw new UserError(`Nothing to retract in #${e.id}: every copy was already opened.`);
  return keep;
}

function currentRow(ctx: ToolContext, op: SetOp): Promise<Record<string, unknown> | null> {
  if (op.entity === "doc") return ctx.store.overview();
  if (op.entity === "business") return ctx.store.business(op.id);
  return ctx.store.row(op.entity as Rowed, op.id);
}

function setStatement(ctx: ToolContext, op: SetOp, values: Record<string, unknown>): D1PreparedStatement {
  if (op.entity === "doc") return ctx.store.putOverview(String(values.body ?? ""));
  if (op.entity === "business") return ctx.store.setBusiness(op.id, values);
  return ctx.store.setColumns(op.entity as Rowed, op.id, values, ["box", "contact", "playbook"].includes(op.entity));
}

/** Preview lines for one set operation; `cur` is the row before it. */
function setLines(op: SetOp, from: Record<string, unknown>, to: Record<string, unknown>, cur: Record<string, unknown>, names: Names, tz: string): string[] {
  const label = names.label(op.entity, op.id);
  // A task whose status is all that changes: say cancel / reopen instead of listing columns.
  if (op.entity === "task" && "status" in to && Object.keys(to).every((c) => c === "status" || c === "completed_at")) {
    const verb = to.status === "cancelled" ? "cancel" : to.status === "open" ? "reopen" : `mark ${to.status}`;
    if (op.note !== "next") return [`${verb} ${label}`];
    return [`also ${verb}s the next occurrence "${cur.title}"${cur.due_at ? ` (due ${human(String(cur.due_at), tz)})` : ""}`];
  }
  const out: string[] = [];
  for (const col of Object.keys(to)) {
    if (col === "archived_at" && op.entity === "mail") out.push(`${to[col] ? "retract" : "deliver again"} ${label}`);
    else if (col === "archived_at") out.push(`${to[col] ? "archive" : "restore"} ${label}`);
    else if (col === "body") out.push("body: back to the earlier text");
    else out.push(`${op.entity === "business" ? `${label} ` : ""}${col}: ${show(col, from[col], names, tz)} → ${show(col, to[col], names, tz)}`);
  }
  return out;
}

function linkLine(op: LinkOp, names: Names): string {
  return `${op.op === "attach" ? "attach" : "detach"} ${linkText(op, names)} ${op.op === "attach" ? "to" : "from"} box [${names.slug("box", op.row.box_id)}]`;
}

/** Ids the operations mention, for readable lines. */
function opIds(ops: Op[]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const o of ops) {
    if (o.op === "set") out.push([o.entity, o.id]);
    else {
      out.push(["box", o.row.box_id]);
      if (o.row.contact_id) out.push(["contact", o.row.contact_id]);
      if (o.row.playbook_id) out.push(["playbook", o.row.playbook_id]);
    }
  }
  return out;
}

/**
 * The client, plus the signed-in email when there is one: "Claude Code (owner@example.com)". Without
 * a client, a non-person actor names itself ("system" for the cron, "seed"); else "agent".
 */
function who(e: EventRow): string {
  const person = e.actor?.includes("@");
  const client = e.client ?? (e.actor && !person ? e.actor : "agent");
  const d = parse(e.data);
  // Which app install it came through, when no agent key named the caller.
  const app = typeof d.app === "string" && typeof d.agent !== "string" ? ` · app ${d.app}` : "";
  return (person ? `${client} (${e.actor})` : client) + app; // an agent:<slug> actor's client label already names it
}

const parse = (json: string | null): Payload => jsonOr<Payload>(json, {});

function same(a: unknown, b: unknown): boolean {
  return (a ?? null) === (b ?? null);
}

/** One-line summary of what an event changed. */
function describe(e: EventRow, d: Payload, names: Names, tz: string): string {
  if (d.settings === CHAT_NAME) return `chat name ${show("name", d.before, names, tz)} → ${show("name", d.after, names, tz)}`;
  if (e.action === "undo") return d.event ? `undid #${d.event}` : "";
  if (e.action === "fire") return [typeof d.box === "string" && `on box [${d.box}]`, typeof d.why === "string" && d.why, typeof d.task === "string" && `task ${d.task}`].filter(Boolean).join(" · ");
  if (e.action === "create") {
    return [typeof d.channel === "string" && `via ${d.channel}`, typeof d.source === "string" && `source: ${d.source}`].filter(Boolean).join(" · ");
  }
  if (e.entity === "business" && d.v === 2 && d.after) {
    if (!d.before || typeof d.before !== "object") return [`added "${d.after.name}"`, typeof d.source === "string" && `source: ${d.source}`].filter(Boolean).join(" · ");
    const before = d.before;
    const diff = ["name", "summary", "archived_at"]
      .filter((col) => !same(before[col], d.after![col]))
      .map((col) => (col === "archived_at" ? "restored" : `${col} ${show(col, before[col], names, tz)} → ${show(col, d.after![col], names, tz)}`));
    return [diff.join(", "), typeof d.source === "string" && `source: ${d.source}`].filter(Boolean).join(" · ");
  }
  if (d.v === 2 && d.after && d.before && typeof d.before === "object") {
    const cols = Object.keys(d.after);
    if (e.entity === "doc") return typeof d.source === "string" ? `source: ${d.source}` : "";
    const before = d.before;
    const shown = cols.slice(0, SHOW_CHANGES).map((col) =>
      col === "body" ? "body edited" : `${col} ${show(col, before[col], names, tz)} → ${show(col, d.after![col], names, tz)}`,
    );
    const diff = [...shown, ...(cols.length > SHOW_CHANGES ? [`+${cols.length - SHOW_CHANGES} more`] : [])].join(", ");
    const links = [...(d.links?.attached ?? []).map((l) => `+${linkText(l, names)}`), ...(d.links?.detached ?? []).map((l) => `-${linkText(l, names)}`)].join(", ");
    return [diff, links, typeof d.source === "string" && `source: ${d.source}`].filter(Boolean).join(" · ");
  }
  if (e.entity === "agent" && d.key === "rotated") return ["new key", typeof d.source === "string" && `source: ${d.source}`].filter(Boolean).join(" · ");
  if (e.entity === "mail" && e.action === "update" && d.done) return ["marked done", typeof d.source === "string" && `source: ${d.source}`].filter(Boolean).join(" · ");
  if (e.action === "update" && d.after && typeof d.after === "object") {
    return `changed ${Object.keys(d.after).filter((k) => !["task", "box", "contact", "idempotency_key"].includes(k)).join(", ")}`;
  }
  return typeof d.source === "string" ? `source: ${d.source}` : "";
}

const linkText = (l: LinkChange, names: Names) =>
  l.table === "box_contacts" ? `contact [${names.slug("contact", l.row.contact_id ?? "")}] (${l.row.relation})` : `playbook [${names.slug("playbook", l.row.playbook_id ?? "")}]`;

function show(col: string, v: unknown, names: Names, tz: string): string {
  if (v === null || v === undefined || v === "") return "∅";
  if (col === "box_id") return names.slug("box", String(v));
  if (col === "contact_id") return names.slug("contact", String(v));
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v)) return human(v, tz);
  const s = String(v).replace(/\s+/g, " ");
  return /\s/.test(s) ? `"${truncate(s, 24)}"` : truncate(s, 24);
}

interface Names {
  label(entity: string, id: string): string;
  slug(entity: "box" | "contact" | "playbook", id: string): string;
}

/**
 * Human names for the entities in these events, plus the boxes, contacts and playbooks referenced in
 * their changes and attachments, and any `extra` [entity, id] pairs (an undo's operations).
 */
async function lookups(store: Store, events: EventRow[], extra: Array<[string, string]> = []): Promise<Names> {
  const ids: Record<string, Set<string>> = { box: new Set(), contact: new Set(), task: new Set(), note: new Set(), link: new Set(), playbook: new Set(), agent: new Set(), mail: new Set() };
  for (const [entity, id] of extra) ids[entity]?.add(id);
  const sends: Array<[string, Payload]> = [];
  for (const e of events) {
    ids[e.entity]?.add(e.entity_id);
    const d = parse(e.data);
    // A send is keyed by its message id; an undo of one names the copies it touched.
    if (e.entity === "mail" && e.action === "send") sends.push([e.entity_id, d]);
    if (e.entity === "mail") for (const o of d.ops ?? []) if (o.op === "set") ids.mail.add(o.id);
    for (const side of [d.before, d.after]) {
      if (!side || typeof side !== "object") continue;
      if (typeof side.box_id === "string") ids.box.add(side.box_id);
      if (typeof side.contact_id === "string") ids.contact.add(side.contact_id);
    }
    for (const l of [...(d.links?.attached ?? []), ...(d.links?.detached ?? [])]) {
      if (l.row.contact_id) ids.contact.add(l.row.contact_id);
      if (l.row.playbook_id) ids.playbook.add(l.row.playbook_id);
    }
  }
  const labels = new Map<string, string>();
  const slugs = new Map<string, string>();
  for (const b of await store.namesFor<{ id: string; slug: string; title: string }>("box", "slug, title", ids.box)) {
    labels.set(`box:${b.id}`, `box [${b.slug}] ${b.title}`);
    slugs.set(`box:${b.id}`, b.slug);
  }
  for (const c of await store.namesFor<{ id: string; slug: string; name: string }>("contact", "slug, name", ids.contact)) {
    labels.set(`contact:${c.id}`, `contact [${c.slug}] ${c.name}`);
    slugs.set(`contact:${c.id}`, c.slug);
  }
  for (const t of await store.namesFor<{ id: string; title: string }>("task", "title", ids.task)) labels.set(`task:${t.id}`, `task "${truncate(t.title, 40)}"`);
  for (const n of await store.namesFor<{ id: string; body: string; external: number }>("note", "body, external", ids.note)) {
    // A third-party note's words stay inside the fence (boxbook_get shows them there), never in a label.
    labels.set(`note:${n.id}`, n.external ? "note (third-party text)" : `note "${truncate(n.body.replace(/\s+/g, " "), 40)}"`);
  }
  for (const p of await store.namesFor<{ id: string; slug: string; title: string }>("playbook", "slug, title", ids.playbook)) {
    labels.set(`playbook:${p.id}`, `playbook [${p.slug}] ${p.title}`);
    slugs.set(`playbook:${p.id}`, p.slug);
  }
  for (const a of await store.namesFor<{ id: string; slug: string }>("agent", "slug", ids.agent)) labels.set(`agent:${a.id}`, `agent [${a.slug}]`);
  for (const m of await store.namesFor<{ id: string; message_id: string; to_agent: string; subject: string }>("mail", "message_id, to_agent, subject", ids.mail)) {
    labels.set(`mail:${m.id}`, `mail to [${m.to_agent}]: "${truncate(m.subject, 40)}"`);
    if (!labels.has(`mail:${m.message_id}`)) labels.set(`mail:${m.message_id}`, `mail "${truncate(m.subject, 40)}"`);
  }
  for (const [id, d] of sends) {
    if (Array.isArray(d.to)) labels.set(`mail:${id}`, `mail to ${(d.to as string[]).map((t) => `[${t}]`).join(", ")}: "${truncate(String(d.subject ?? ""), 40)}"`);
  }
  for (const l of await store.namesFor<{ id: string; kind: string; title: string | null }>("link", "kind, title", ids.link)) {
    labels.set(`link:${l.id}`, `link ${l.title ? `"${truncate(l.title, 40)}"` : l.kind}`);
  }
  return {
    label: (entity, id) => labels.get(`${entity}:${id}`) ?? (entity === "doc" && id === "overview" ? "overview" : `${entity} ${entity === "business" || entity === "workspace" ? id : "(gone)"}`),
    slug: (entity, id) => slugs.get(`${entity}:${id}`) ?? "?",
  };
}
