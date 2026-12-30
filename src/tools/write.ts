import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ToolContext } from "../env";
import {
  BOX_FIELDS,
  type BoxRow,
  CONTACT_FIELDS,
  type ContactRow,
  LINK_FIELDS,
  TASK_FIELDS,
  ROLES,
  UserError,
  changes,
  newId,
  slugify,
} from "../db";
import { type ToolDef, guarded } from "../server";
import { gate, keys } from "./gate";
import { REPEAT_HELP, human, localDate, nextOccurrence, normalizeRepeat, parseWhen } from "../format";
import { mergeDetails } from "../contacts";
import { assertRoom } from "../limits";
import type { LinkChange } from "../store";
import { fireStatements, fireTaskTitle, firesForBoxWrite } from "../playbooks";

export const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } as const;
const UPSERT = { ...WRITE, idempotentHint: true } as const;

/** Where the information in a write came from. Audit only: stored in the history event, not on the record. */
const source = z
  .string()
  .max(200)
  .optional()
  .describe('Where this came from, e.g. "owner in chat", "email from Jim 2026-10-01", "MLS sheet". Stored in boxbook_history so bad information can be traced.');

const idem = z
  .string()
  .max(120)
  .optional()
  .describe("Optional. Reuse the same key if you retry this exact call, so it isn't recorded twice.");

// Tool definitions are built once per isolate, not per request: building the zod schemas (and their
// first-use setup) was ~2 ms of every request. The SDK still converts them to JSON Schema per request.
const DEF_SAVE_BOX = {
  title: "Create or update a box",
  description:
    "Create a box (a compartment of work: listing, campaign, job, deal) or update one. Pass `box` to update an existing one; omit it to create (title required). Before updating, read the box with boxbook_get so you build on its brief, status and next step instead of overwriting them. Only fields you pass change. Use `contacts` to attach people with their role on this box. Deal numbers (address, price, price_label, commission, close_date, system_kw, value_notes) are optional; only record numbers the owner or a document actually states.",
  inputSchema: z.object({
    box: z.string().optional().describe("Existing box slug/id/title to update. Omit to create."),
    title: z.string().min(1).max(200).optional(),
    business: z.string().optional().describe("Business slug from the overview"),
    kind: z.string().max(40).optional().describe("listing, campaign, solar-job, deal, admin, project..."),
    status: z.string().max(40).optional().describe("lead, active, waiting, on-hold, done, cancelled"),
    priority: z.enum(["high", "normal", "low"]).optional(),
    summary: z.string().max(300).optional().describe("One line shown in lists"),
    next_step: z.string().max(300).optional(),
    due: z.string().optional().describe("Deadline, ISO date or datetime. Empty string clears it."),
    body: z.string().max(20000).optional().describe("Full markdown brief. Replaces the existing brief."),
    append_body: z.string().max(5000).optional().describe("Markdown appended to the brief instead of replacing it"),
    contacts: z
      .array(z.object({ contact: z.string(), relation: z.string().max(40).default("involved") }))
      .optional()
      .describe("People to attach, e.g. [{contact:'sam-ortiz', relation:'attorney'}]"),
    detach_contacts: z
      .array(z.object({ contact: z.string(), relation: z.string().max(40).optional() }))
      .optional()
      .describe("People to take off this box; without a relation, every relation they have on it"),
    address: z.string().max(300).optional().describe("Property or site address. Empty string clears it."),
    price: z.number().nullable().optional().describe("Dollars (or a rate if price_label says so). null clears it."),
    price_label: z.string().max(40).optional().describe('What the price is: "list", "contract", "sold", "PPA rate"...'),
    commission_pct: z.number().min(0).max(100).nullable().optional().describe("Percent, e.g. 2.5"),
    commission_amount: z.number().nullable().optional().describe("Dollars; used instead of price x commission_pct"),
    close_date: z.string().optional().describe("Expected or actual closing date, YYYY-MM-DD. Empty string clears it."),
    system_kw: z.number().nullable().optional().describe("Solar system size in kW"),
    value_notes: z.string().max(500).optional().describe("Anything else about the numbers, e.g. '20-year term'"),
    attach_playbooks: z.array(z.string()).max(20).optional().describe("Playbook slugs to attach to this box"),
    detach_playbooks: z.array(z.string()).max(20).optional().describe("Playbook slugs to detach"),
    source,
    idempotency_key: idem,
    ...keys,
  }),
  annotations: UPSERT,
} satisfies ToolDef;

const DEF_SAVE_CONTACT = {
  title: "Create or update a contact",
  description:
    "Create a contact (customer, vendor, coworker, partner, lead) or update one. Pass `contact` to update; omit it to create (name required). Before updating, read the contact with boxbook_get. Only fields you pass change. Check boxbook_search first so you don't create a duplicate. Contact details are never silently overwritten: a replaced email or phone moves to email_alt / phone_other when free, otherwise it's noted in the profile as \"previous ...\". Pass `source` (e.g. \"email signature 2026-10-01\") so the owner can see where a detail came from.",
  inputSchema: z.object({
    contact: z.string().optional().describe("Existing contact slug/id/name to update. Omit to create."),
    name: z.string().min(1).max(200).optional(),
    role: z.enum(ROLES).optional(),
    company: z.string().max(200).optional(),
    title: z.string().max(200).optional().describe("Job title"),
    email: z.string().max(200).optional(),
    email_alt: z.string().max(200).optional(),
    phone_cell: z.string().max(50).optional(),
    phone_office: z.string().max(50).optional(),
    phone_other: z.string().max(50).optional(),
    phone: z.string().max(50).optional().describe("Same as phone_cell (older name)"),
    address: z.string().max(300).optional(),
    website: z.string().max(200).optional(),
    preferred_contact: z.enum(["call", "text", "email"]).optional(),
    source,
    business: z.string().optional().describe("Main business this contact belongs to"),
    tags: z.array(z.string().max(40)).max(20).optional().describe("Replaces existing tags"),
    summary: z.string().max(300).optional().describe("One line: who they are to the owner"),
    followup_days: z
      .number()
      .int()
      .min(0)
      .max(3650)
      .nullable()
      .optional()
      .describe("Nudge after this many days without contact. 0 = never nudge, null = use the role default."),
    body: z.string().max(20000).optional().describe("Full markdown profile. Replaces the existing one."),
    append_body: z.string().max(5000).optional(),
    idempotency_key: idem,
    ...keys,
  }),
  annotations: UPSERT,
} satisfies ToolDef;

const CHANNELS = ["chat", "call", "text", "email", "meeting", "site-visit", "system"] as const;

const DEF_LOG = {
  title: "Log a note",
  description:
    "Record something that happened (a call, a text, an email, a meeting, a decision) on a box, a contact, or both. Keep it short and factual. If the text is copied or summarized from an email or document someone else wrote, set external=true.",
  inputSchema: z.object({
    box: z.string().optional(),
    contact: z.string().optional(),
    body: z.string().min(1).max(5000),
    source: z.string().max(200).default("chat").describe(`How it happened (${CHANNELS.join(", ")}), or who asked ("owner in chat"), which goes to boxbook_history`),
    external: z.boolean().default(false).describe("True if the content came from a third party (email body, document)"),
    occurred_at: z.string().optional().describe("When it happened, if not now"),
    idempotency_key: idem,
    ...keys,
  }),
  annotations: WRITE,
} satisfies ToolDef;

const DEF_LINK = {
  title: "Link an email, event or file",
  description:
    "Attach a pointer to something that lives elsewhere (Gmail/Outlook thread id, calendar event id, Dropbox/Drive path, URL) to a box and/or contact, with a one-line summary in your own words. Don't paste email bodies here; the live item is fetched with your own connectors. Linking the same ref again updates its title/summary. For a calendar event you create about a box, also end the event's description with \"Boxbook: <slug>\" when it has no outside guests, so whoever reads the calendar can open the box directly.",
  inputSchema: z.object({
    box: z.string().optional(),
    contact: z.string().optional(),
    kind: z.enum(["gmail_thread", "outlook_thread", "gcal_event", "outlook_event", "dropbox", "gdrive", "url", "other"]),
    ref: z.string().min(1).max(1000).describe("Thread id, event id, file path, or URL"),
    title: z.string().max(200).optional(),
    summary: z.string().max(300).optional().describe("One line, in your words"),
    source,
    ...keys,
  }),
  annotations: UPSERT,
} satisfies ToolDef;

const DEF_TASK = {
  title: "Add, change or finish a task",
  description:
    "Create a follow-up or reminder, or update one. Omit `task` to create (title required). Pass `task` (its id) to change the title, dates, repeat, or status (done/cancelled/open). `remind_at` sends the owner a reminder at that time. Bare dates mean 9:00 AM in the owner's timezone. A repeating task creates its next occurrence when marked done; cancelling ends the series.",
  inputSchema: z.object({
    task: z.string().optional().describe("Task id (tsk_...) to update. Omit to create."),
    title: z.string().min(1).max(300).optional(),
    box: z.string().optional(),
    contact: z.string().optional(),
    due: z.string().optional().describe("ISO date or datetime. Empty string clears it."),
    remind_at: z.string().optional().describe("ISO date or datetime. Empty string clears it."),
    status: z.enum(["open", "done", "cancelled"]).optional(),
    repeat: z
      .string()
      .max(40)
      .optional()
      .describe('daily, weekly, monthly, yearly, or "every N days|weeks|months". Needs a due date or reminder. Empty string clears it.'),
    source,
    idempotency_key: idem,
    ...keys,
  }),
  annotations: WRITE,
} satisfies ToolDef;

const DEF_UPDATE_OVERVIEW = {
  title: "Update the overview",
  description:
    "Edit the owner's standing brief that every agent reads first, and/or add businesses. Only change the brief when the owner states a lasting fact or instruction. Prefer `append` for additions; `replace` rewrites the whole brief.",
  inputSchema: z.object({
    replace: z.string().max(20000).optional().describe("New full overview markdown"),
    append: z.string().max(5000).optional().describe("Markdown appended to the end"),
    businesses: z
      .array(z.object({ slug: z.string().max(40), name: z.string().max(120), summary: z.string().max(300).optional() }))
      .optional()
      .describe("Add or rename businesses, e.g. {slug:'acme-realty', name:'Acme Realty'}"),
    source,
    ...keys,
  }),
  annotations: { ...WRITE, destructiveHint: true },
} satisfies ToolDef;

const DEF_ARCHIVE = {
  title: "Archive (soft delete)",
  description:
    "Archive a box, contact, link, note or playbook so it drops out of lists and search (archiving a box or contact also hides its notes from search). Nothing is erased and it can be restored with restore=true. Links and notes are archived by id: boxbook_get shows link ids. Tasks aren't archived: cancel them with boxbook_task (status cancelled). Only do this when the owner asked. First call without confirm to see what would be archived, then again with confirm=true.",
  inputSchema: z.object({
    type: z.enum(["box", "contact", "link", "note", "playbook"]),
    ref: z.string().describe("Slug/id/name for boxes, contacts and playbooks; id for links and notes"),
    restore: z.boolean().default(false),
    confirm: z.boolean().default(false),
    source,
    ...keys,
  }),
  annotations: { ...UPSERT, destructiveHint: true },
} satisfies ToolDef;

export function registerWriteTools(server: McpServer, ctx: ToolContext) {
  const tz = ctx.workspace.timezone;
  const nowIso = () => ctx.now().toISOString();

  // ---------------------------------------------------------------- boxes
  server.registerTool(
    "boxbook_save_box",
    DEF_SAVE_BOX,
    guarded(gate(ctx, "write", async (a) =>
      ctx.store.idempotentWrite("boxbook_save_box", a.idempotency_key, async () => {
        const now = nowIso();
        const business = a.business !== undefined ? await ctx.store.ensureBusiness(a.business) : undefined;
        const closeDate = a.close_date === undefined ? undefined : a.close_date.trim() === "" ? null : localDate(new Date(parseWhen(a.close_date, tz)!), tz);
        const text = (v: string | undefined) => (v === undefined ? undefined : v.trim() || null);
        const numbers = {
          address: text(a.address),
          price: a.price,
          price_label: text(a.price_label),
          commission_pct: a.commission_pct,
          commission_amount: a.commission_amount,
          close_date: closeDate,
          system_kw: a.system_kw,
          value_notes: text(a.value_notes),
        };
        const pickNumbers = (cur?: BoxRow) =>
          Object.fromEntries(Object.entries(numbers).map(([k, v]) => [k, v !== undefined ? v : (cur?.[k as keyof BoxRow] ?? null)])) as Pick<
            BoxRow,
            keyof typeof numbers
          >;
        const priority = a.priority ? { high: 1, normal: 2, low: 3 }[a.priority] : undefined;
        const due = a.due !== undefined ? parseWhen(a.due, tz) : undefined;
        const stmts: D1PreparedStatement[] = [];
        let b: BoxRow;
        let cur: BoxRow | undefined;
        let created = false;

        if (!a.box) {
          if (!a.title) throw new UserError("To create a box, pass a title. To update one, pass `box`.");
          await assertRoom(ctx.store, ctx.env, "boxes");
          const id = newId("box");
          const slug = await ctx.store.uniqueSlug("boxes", a.title);
          b = {
            id,
            slug,
            title: a.title,
            business: business ?? null,
            kind: a.kind ?? "project",
            status: a.status ?? "active",
            priority: priority ?? 2,
            summary: a.summary ?? null,
            next_step: a.next_step ?? null,
            due_at: due ?? null,
            body: [a.body, a.append_body].filter(Boolean).join("\n\n"),
            ...pickNumbers(),
            created_at: now,
            updated_at: now,
            archived_at: null,
          };
          stmts.push(ctx.store.insertBox(b, BOX_FIELDS));
          stmts.push(ctx.store.audit("create", "box", id, a));
          created = true;
        } else {
          cur = await ctx.store.resolveBox(a.box);
          const body =
            a.body !== undefined
              ? a.body
              : a.append_body
                ? `${cur.body.trimEnd()}${cur.body.trim() ? "\n\n" : ""}${a.append_body}`
                : cur.body;
          b = {
            ...cur,
            title: a.title ?? cur.title,
            business: business !== undefined ? business : cur.business,
            kind: a.kind ?? cur.kind,
            status: a.status ?? cur.status,
            priority: priority ?? cur.priority,
            summary: a.summary ?? cur.summary,
            next_step: a.next_step ?? cur.next_step,
            due_at: due !== undefined ? due : cur.due_at,
            body,
            ...pickNumbers(cur),
            updated_at: now,
          };
          stmts.push(ctx.store.updateBox(b, BOX_FIELDS));
        }

        // Attachments: record exactly which rows this write adds or removes, so undo can reverse them.
        const haveContacts = created ? [] : await ctx.store.linkRows("box_contacts", b.id);
        const havePlaybooks = created ? [] : await ctx.store.linkRows("box_playbooks", b.id);
        const links = { attached: [] as LinkChange[], detached: [] as LinkChange[] };
        const attached: string[] = [];
        for (const p of a.contacts ?? []) {
          const c = await ctx.store.resolveContact(p.contact);
          const row = { box_id: b.id, contact_id: c.id, relation: p.relation || "involved", created_at: now };
          if (haveContacts.some((r) => r.contact_id === c.id && r.relation === row.relation)) continue;
          stmts.push(ctx.store.insertLinkRow("box_contacts", row));
          links.attached.push({ table: "box_contacts", row });
          attached.push(`${c.name} as ${row.relation}`);
        }
        const detached: string[] = [];
        for (const p of a.detach_contacts ?? []) {
          const c = await ctx.store.resolveContact(p.contact, { includeArchived: true });
          const rows = haveContacts.filter((r) => r.contact_id === c.id && (!p.relation || r.relation === p.relation));
          if (!rows.length) throw new UserError(`${c.name} isn't on this box${p.relation ? ` as ${p.relation}` : ""}.`);
          for (const row of rows) {
            stmts.push(ctx.store.deleteLinkRow("box_contacts", row));
            links.detached.push({ table: "box_contacts", row });
            detached.push(`${c.name} as ${row.relation}`);
          }
        }
        const attachPb = await Promise.all((a.attach_playbooks ?? []).map((r) => ctx.store.resolvePlaybook(r)));
        const detachPb = await Promise.all((a.detach_playbooks ?? []).map((r) => ctx.store.resolvePlaybook(r)));
        const pbAttached: Array<{ id: string; slug: string }> = [];
        const pbDetached: string[] = [];
        for (const p of attachPb) {
          if (havePlaybooks.some((r) => r.playbook_id === p.id) || pbAttached.some((x) => x.id === p.id)) continue;
          const row = { box_id: b.id, playbook_id: p.id, created_at: now };
          stmts.push(ctx.store.insertLinkRow("box_playbooks", row));
          links.attached.push({ table: "box_playbooks", row });
          pbAttached.push(p);
        }
        for (const p of detachPb) {
          const row = havePlaybooks.find((r) => r.playbook_id === p.id);
          if (!row || pbDetached.includes(p.slug)) continue;
          stmts.push(ctx.store.deleteLinkRow("box_playbooks", row));
          links.detached.push({ table: "box_playbooks", row });
          pbDetached.push(p.slug);
        }
        const linkData = links.attached.length || links.detached.length ? { links } : {};
        if (cur) {
          stmts.push(ctx.store.audit("update", "box", b.id, { ...changes(BOX_FIELDS, cur, b), ...linkData, ...(a.source ? { source: a.source } : {}) }));
        }
        // Playbook triggers: status, deal-number and attach changes create "Run playbook" tasks, once each.
        const fires = firesForBoxWrite(await ctx.store.playbooks(), cur ?? null, b, pbAttached.map((p) => p.id));
        const fired = fireStatements(ctx.store, fires, b, tz);
        const lines = [`${created ? "Created" : "Updated"} box [${b.slug}] ${b.title} · ${b.status}${b.business ? ` · ${b.business}` : ""}`];
        if (b.next_step) lines.push(`next step: ${b.next_step}`);
        if (b.due_at) lines.push(`due: ${human(b.due_at, tz)}`);
        if (attached.length) lines.push(`attached: ${attached.join("; ")}`);
        if (detached.length) lines.push(`detached: ${detached.join("; ")}`);
        if (pbAttached.length) lines.push(`playbooks attached: ${pbAttached.map((p) => p.slug).join(", ")}`);
        if (pbDetached.length) lines.push(`playbooks detached: ${pbDetached.join(", ")}`);
        const fireLines = fired.fired.map((f) => ({
          index: stmts.length + f.index,
          taskId: f.taskId,
          line: `playbook fired (${f.fire.why}): task (${f.taskId}) ${fireTaskTitle(f.fire.playbook, b)}`,
        }));
        return { stmts: [...stmts, ...fired.stmts], result: lines.join("\n"), fires: fireLines };
      }),
    )),
  );

  // ---------------------------------------------------------------- contacts
  server.registerTool(
    "boxbook_save_contact",
    DEF_SAVE_CONTACT,
    guarded(gate(ctx, "write", async (a) =>
      ctx.store.idempotentWrite("boxbook_save_contact", a.idempotency_key, async () => {
        const now = nowIso();
        const business = a.business !== undefined ? await ctx.store.ensureBusiness(a.business) : undefined;
        const incoming = { ...a, phone_cell: a.phone_cell ?? a.phone };
        // An email can belong to one live contact (main or alt).
        const assertEmailsFree = async (emails: Array<string | null | undefined>, except?: ContactRow) => {
          const mine = [except?.email, except?.email_alt].map((e) => e?.toLowerCase());
          const fresh = emails.map((e) => e?.trim().toLowerCase()).filter((e): e is string => !!e && !mine.includes(e));
          if (!fresh.length) return;
          const dupe = await ctx.store.emailOwner(fresh, except?.id ?? "");
          if (dupe) throw new UserError(`${dupe.name} [${dupe.slug}] already has ${fresh.join(" / ")}. Update that contact instead.`);
        };
        const stmts: D1PreparedStatement[] = [];
        let c: ContactRow;
        let moves: string[] = [];

        if (!a.contact) {
          if (!a.name) throw new UserError("To create a contact, pass a name. To update one, pass `contact`.");
          await assertRoom(ctx.store, ctx.env, "contacts");
          await assertEmailsFree([a.email, a.email_alt]);
          const id = newId("contact");
          const slug = await ctx.store.uniqueSlug("contacts", a.name);
          const { next } = mergeDetails({}, incoming, { today: localDate(ctx.now(), tz) });
          c = {
            id,
            slug,
            name: a.name,
            role: a.role ?? "other",
            ...next,
            business: business ?? null,
            tags: JSON.stringify(a.tags ?? []),
            summary: a.summary ?? null,
            body: [a.body, a.append_body].filter(Boolean).join("\n\n"),
            last_contact_at: null,
            followup_days: a.followup_days ?? null,
            created_at: now,
            updated_at: now,
            archived_at: null,
          };
          stmts.push(ctx.store.insertContact(c, CONTACT_FIELDS));
          stmts.push(ctx.store.audit("create", "contact", id, a));
        } else {
          const cur = await ctx.store.resolveContact(a.contact);
          const merged = mergeDetails(cur, incoming, { today: localDate(ctx.now(), tz), source: a.source });
          await assertEmailsFree([merged.next.email, merged.next.email_alt], cur);
          moves = merged.moves;
          let body =
            a.body !== undefined
              ? a.body
              : a.append_body
                ? `${cur.body.trimEnd()}${cur.body.trim() ? "\n\n" : ""}${a.append_body}`
                : cur.body;
          if (merged.previous.length) body = `${body.trimEnd()}${body.trim() ? "\n\n" : ""}${merged.previous.join("\n")}`;
          c = {
            ...cur,
            ...merged.next,
            name: a.name ?? cur.name,
            role: a.role ?? cur.role,
            business: business !== undefined ? business : cur.business,
            tags: a.tags ? JSON.stringify(a.tags) : cur.tags,
            summary: a.summary ?? cur.summary,
            followup_days: a.followup_days !== undefined ? a.followup_days : cur.followup_days,
            body,
            updated_at: now,
          };
          stmts.push(ctx.store.updateContact(c, CONTACT_FIELDS));
          stmts.push(ctx.store.audit("update", "contact", c.id, { ...changes(CONTACT_FIELDS, cur, c), ...(a.source ? { source: a.source } : {}) }));
        }
        const head = `${a.contact ? "Updated" : "Created"} contact [${c.slug}] ${c.name} · ${c.role}${c.company ? ` · ${c.company}` : ""}`;
        return { stmts, result: moves.length ? `${head}\n${moves.join("; ")}` : head };
      }),
    )),
  );

  // ---------------------------------------------------------------- notes
  server.registerTool(
    "boxbook_log",
    DEF_LOG,
    guarded(gate(ctx, "write", async (a) =>
      ctx.store.idempotentWrite("boxbook_log", a.idempotency_key, async () => {
        if (!a.box && !a.contact) throw new UserError("Pass a box, a contact, or both.");
        const b = a.box ? await ctx.store.resolveBox(a.box) : null;
        const c = a.contact ? await ctx.store.resolveContact(a.contact) : null;
        await assertRoom(ctx.store, ctx.env, "notes");
        const id = newId("note");
        const when = parseWhen(a.occurred_at, tz) ?? nowIso();
        // `source` is the channel when it names one, alone or after a "who: " lead ("acme-website: call");
        // anything else says who asked, and goes to the audit trail only.
        const named = a.source.slice(a.source.lastIndexOf(": ") + (a.source.includes(": ") ? 2 : 1)).trim();
        const channel = (CHANNELS as readonly string[]).includes(named) ? named : "chat";
        const stmts = [
          ctx.store.insertNote({ id, box_id: b?.id ?? null, contact_id: c?.id ?? null, body: a.body, source: channel, external: a.external ? 1 : 0, occurred_at: when }),
          ctx.store.audit("create", "note", id, { box: b?.slug, contact: c?.slug, channel, ...(channel === a.source ? {} : { source: a.source }) }),
        ];
        if (b) stmts.push(ctx.store.touchBox(b.id));
        // Talking to someone (any log on them) resets their "gone quiet" clock.
        if (c) stmts.push(ctx.store.touchContact(c.id, when));
        const where = [b && `box ${b.slug}`, c && `contact ${c.slug}`].filter(Boolean).join(" and ");
        return { stmts, result: `Logged ${channel} note (${id}) on ${where}.` };
      }),
    )),
  );

  // ---------------------------------------------------------------- links
  server.registerTool(
    "boxbook_link",
    DEF_LINK,
    guarded(gate(ctx, "write", async (a) => {
      if (!a.box && !a.contact) throw new UserError("Pass a box, a contact, or both.");
      const b = a.box ? await ctx.store.resolveBox(a.box) : null;
      const c = a.contact ? await ctx.store.resolveContact(a.contact) : null;
      const now = nowIso();
      const existing = await ctx.store.findLink(a.kind, a.ref, b?.id ?? null, c?.id ?? null);
      const id = existing?.id ?? newId("link");
      await ctx.store.batch([
        existing
          ? ctx.store.refreshLink(id, a.title ?? null, a.summary ?? null)
          : ctx.store.insertLink({ id, box_id: b?.id ?? null, contact_id: c?.id ?? null, kind: a.kind, ref: a.ref, title: a.title ?? null, summary: a.summary ?? null }),
        ctx.store.audit(existing ? "update" : "create", "link", id, {
          kind: a.kind,
          ref: a.ref,
          box: b?.slug,
          contact: c?.slug,
          ...(a.source ? { source: a.source } : {}),
          ...(existing
            ? changes(LINK_FIELDS, existing, { title: a.title ?? existing.title, summary: a.summary ?? existing.summary, checked_at: now, archived_at: null })
            : {}),
        }),
      ]);
      return `${existing ? "Updated" : "Linked"} ${a.kind} ${a.title ?? a.ref} to ${[b && `box ${b.slug}`, c && `contact ${c.slug}`].filter(Boolean).join(" and ")}.`;
    })),
  );

  // ---------------------------------------------------------------- tasks
  server.registerTool(
    "boxbook_task",
    DEF_TASK,
    guarded(gate(ctx, "write", async (a) =>
      ctx.store.idempotentWrite("boxbook_task", a.idempotency_key, async () => {
        const now = nowIso();
        const due = a.due !== undefined ? parseWhen(a.due, tz) : undefined;
        const remind = a.remind_at !== undefined ? parseWhen(a.remind_at, tz) : undefined;
        const repeat = a.repeat === undefined ? undefined : a.repeat.trim() === "" ? null : normalizeRepeat(a.repeat);
        if (repeat === null && a.repeat?.trim()) throw new UserError(`Can't read repeat "${a.repeat}". ${REPEAT_HELP}`);
        const b = a.box ? await ctx.store.resolveBox(a.box) : undefined;
        const c = a.contact ? await ctx.store.resolveContact(a.contact) : undefined;
        const needsDate = "A repeating task needs a due date or reminder time to repeat from. Pass `due` or `remind_at` too.";

        if (!a.task) {
          if (!a.title) throw new UserError("To create a task, pass a title. To update one, pass `task` with its id.");
          if (repeat && !due && !remind) throw new UserError(needsDate);
          const id = newId("task");
          const stmts = [
            ctx.store.insertTask({ id, box_id: b?.id ?? null, contact_id: c?.id ?? null, title: a.title, due_at: due ?? null, remind_at: remind ?? null, repeat: repeat ?? null }),
            ctx.store.audit("create", "task", id, a),
          ];
          const bits = [`Added task (${id}) ${a.title}`];
          if (due) bits.push(`due ${human(due, tz)}`);
          if (remind) bits.push(`reminder ${human(remind, tz)}`);
          if (repeat) bits.push(`repeats ${repeat}`);
          if (b) bits.push(`box ${b.slug}`);
          if (c) bits.push(`contact ${c.slug}`);
          return { stmts, result: bits.join(" · ") };
        }

        const cur = await ctx.store.task(a.task);
        if (!cur) throw new UserError(`No task with id ${a.task}. Task ids look like tsk_... (see boxbook_agenda or boxbook_get).`);
        const status = a.status ?? cur.status;
        const completed = status === "open" ? null : status !== cur.status ? now : cur.completed_at;
        const title = a.title ?? cur.title;
        const boxId = b ? b.id : cur.box_id;
        const contactId = c ? c.id : cur.contact_id;
        const newDue = due !== undefined ? due : cur.due_at;
        const newRemind = remind !== undefined ? remind : cur.remind_at;
        const remindedAt = remind !== undefined ? null : cur.reminded_at; // re-arm when the reminder time changes
        const newRepeat = repeat !== undefined ? repeat : cur.repeat;
        if (newRepeat && !newDue && !newRemind) throw new UserError(needsDate);
        const after = {
          title,
          box_id: boxId,
          contact_id: contactId,
          status,
          due_at: newDue,
          remind_at: newRemind,
          reminded_at: remindedAt,
          completed_at: completed,
          repeat: newRepeat,
        };
        const stmts = [ctx.store.updateTask(cur.id, after)];
        // Finishing an occurrence of a series schedules the next one (only on the open -> done transition).
        let next = "";
        let spawned: string | undefined;
        // Re-finishing a reopened task must not start a second copy of the series.
        const prior = newRepeat && status === "done" && cur.status === "open"
          ? await ctx.store.openSpawnOf(cur.id)
          : null;
        if (prior) next = ` · the next one is already scheduled (${prior.id})`;
        else if (newRepeat && status === "done" && cur.status === "open") {
          const nextId = newId("task");
          spawned = nextId;
          // The next occurrence is the first one after now, so a late finish doesn't spawn an
          // overdue copy (or an immediate reminder). Due and reminder move together.
          let nextDue = newDue;
          let nextRemind = newRemind;
          for (let i = 0; i < 1000; i++) {
            nextDue = nextDue && nextOccurrence(nextDue, newRepeat, tz);
            nextRemind = nextRemind && nextOccurrence(nextRemind, newRepeat, tz);
            if ((nextDue ?? nextRemind)! > now) break;
          }
          stmts.push(
            ctx.store.insertTask({ id: nextId, box_id: boxId, contact_id: contactId, title, due_at: nextDue, remind_at: nextRemind, repeat: newRepeat }),
            ctx.store.audit("create", "task", nextId, { repeat_of: cur.id, due_at: nextDue, remind_at: nextRemind, repeat: newRepeat }),
          );
          next = ` · next: (${nextId}) ${nextDue ? `due ${human(nextDue, tz)}` : `reminder ${human(nextRemind, tz)}`}`;
        }
        stmts.splice(
          1,
          0,
          ctx.store.audit("update", "task", cur.id, { ...changes(TASK_FIELDS, cur, after), ...(spawned ? { spawned } : {}), ...(a.source ? { source: a.source } : {}) }),
        );
        return { stmts, result: `Updated task (${cur.id}) ${title} · ${status}${next}` };
      }),
    )),
  );

  // ---------------------------------------------------------------- overview
  server.registerTool(
    "boxbook_update_overview",
    DEF_UPDATE_OVERVIEW,
    guarded(gate(ctx, "heavy", async (a) => {
      if (a.replace === undefined && !a.append && !a.businesses?.length) throw new UserError("Nothing to change.");
      const now = nowIso();
      const stmts: D1PreparedStatement[] = [];
      if (a.replace !== undefined || a.append) {
        const cur = await ctx.store.overview();
        const next = a.replace !== undefined ? a.replace : `${(cur?.body ?? "").trimEnd()}\n\n${a.append}`;
        stmts.push(ctx.store.putOverview(next));
        stmts.push(
          ctx.store.audit(a.replace !== undefined ? "replace" : "append", "doc", "overview", {
            v: 2,
            before: { body: cur?.body ?? null },
            after: { body: next },
            ...(a.source ? { source: a.source } : {}),
          }),
        );
      }
      for (const biz of a.businesses ?? []) {
        const slug = slugify(biz.slug);
        // Old values (null for a new business) and new ones, so undo can put them back or archive it.
        const cur = await ctx.store.business(slug);
        const before = cur ? { name: cur.name, summary: cur.summary, archived_at: cur.archived_at } : null;
        const after = { name: biz.name, summary: biz.summary ?? cur?.summary ?? null, archived_at: null };
        stmts.push(ctx.store.upsertBusiness(slug, biz.name, biz.summary ?? null));
        stmts.push(ctx.store.audit("upsert", "business", slug, { v: 2, before, after, ...(a.source ? { source: a.source } : {}) }));
      }
      await ctx.store.batch(stmts);
      return `Overview updated${a.businesses?.length ? `; businesses: ${a.businesses.map((b) => slugify(b.slug)).join(", ")}` : ""}.`;
    })),
  );

  // ---------------------------------------------------------------- archive
  server.registerTool(
    "boxbook_archive",
    DEF_ARCHIVE,
    guarded(gate(ctx, "heavy", async (a) => {
      let id: string;
      let label: string;
      if (a.type === "box") {
        const b = await ctx.store.resolveBox(a.ref, { includeArchived: true });
        id = b.id;
        label = `box [${b.slug}] ${b.title}`;
      } else if (a.type === "contact") {
        const c = await ctx.store.resolveContact(a.ref, { includeArchived: true });
        id = c.id;
        label = `contact [${c.slug}] ${c.name}`;
      } else if (a.type === "playbook") {
        const p = await ctx.store.resolvePlaybook(a.ref, { includeArchived: true });
        id = p.id;
        label = `playbook [${p.slug}] ${p.title}`;
      } else {
        const row = await ctx.store.row(a.type, a.ref.trim());
        if (!row) throw new UserError(`No ${a.type} with id ${a.ref}.`);
        id = String(row.id);
        label = `${a.type} ${id}`;
      }
      const verb = a.restore ? "restore" : "archive";
      if (!a.confirm) return `Would ${verb} ${label}. Call again with confirm=true to proceed.`;
      await ctx.store.batch([
        ctx.store.setArchived(a.type, id, a.restore ? null : nowIso()),
        ctx.store.audit(verb, a.type, id, a.source ? { source: a.source } : undefined),
      ]);
      return `${a.restore ? "Restored" : "Archived"} ${label}.`;
    })),
  );
}
