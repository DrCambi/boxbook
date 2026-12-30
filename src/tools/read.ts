import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { ToolContext } from "../env";
import { type BoxRow, type ContactRow, ROLES, UserError, isMember, needle, slugify } from "../db";
import {
  endOfLocalDay,
  focusBoxes,
  pipelineSummary,
  QUIET_MAX,
  UNDATED_MAX,
  boxDeadlines,
  dueBuckets,
  goneQuiet,
  isStale,
  quietLine,
  undatedTasks,
} from "../agenda";
import { type ToolDef, guarded } from "../server";
import { gate, keys } from "./gate";
import { kindLabel } from "../agents";
import { boxLine, contactLine, detailsLine, fenceExternal, human, numbersLine, taskLine, truncate } from "../format";
import { fieldWords, rankContacts } from "../search";
import { reminderWarnings, tokenWarnings } from "../reminders";
import { STARTER_OVERVIEW, messagesPage, setupGuide } from "../onboarding";

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const PLAYBOOKS_MAX = 15;

/** What a contact search line and the ranking need (no body, which can be long). */
type ContactListRow = Pick<
  ContactRow,
  "id" | "slug" | "name" | "role" | "company" | "title" | "email" | "email_alt" | "phone_cell" | "phone_office" | "phone_other" | "address" | "business" | "summary" | "archived_at"
> & { whole: number; via_link: string | null };

// Tool definitions are built once per isolate, not per request: building the zod schemas (and their
// first-use setup) was ~2 ms of every request. The SDK still converts them to JSON Schema per request.
const DEF_OVERVIEW = {
  title: "Overview (read first)",
  description:
    "Read this first. Says whose Boxbook this is and who is signed in, then returns the owner's standing brief (who they are, businesses, how they like things done), the businesses list, the boxes in focus (due soon, high priority, waiting or just touched; the rest are a boxbook_search away), the pipeline, the owner's playbooks, and a count of overdue and due-today tasks.",
  inputSchema: z.object({
    business: z.string().optional().describe("Only show active boxes for this business slug"),
    ...keys,
  }),
  annotations: READ,
} satisfies ToolDef;

const DEF_SEARCH = {
  title: "Search",
  description:
    'Find boxes, contacts and notes in one call. Contacts match by name words (exact, start of a word, or with a typo), by phone number in any format (the last 7 or 10 digits are enough), by exact email, and by the boxes they\'re on: a name or relation plus box words ("ivy linden", "seller 27 linden") finds the person on that box. A calendar event or email thread id (or its title) finds the box or contact it\'s linked to. Filter by type, business, contact role or box status. Returns one line per hit; when exactly one contact clearly matches, returns their full card (as boxbook_get) instead. Pass fields to get just those details for each contact, with their main box. Examples: "ivy\'s phone" -> {query: "ivy", fields: ["phone"]}; "who is 555-010-4477" -> {query: "555-010-4477"}; "who\'s the seller on 27 linden" -> {query: "seller 27 linden"}; "pat@example.com" -> {query: "pat@example.com"}.',
  inputSchema: z.object({
    query: z.string().default("").describe("Words to match. Empty lists everything that passes the filters."),
    types: z
      .array(z.enum(["box", "contact", "note", "pipeline"]))
      .optional()
      .describe('Default: box and contact (only contact when fields is set). "pipeline" lists boxes with deal numbers (price, commission, close date, kW) sorted by close date.'),
    fields: z
      .array(z.enum(["phone", "email", "address", "title", "all"]))
      .optional()
      .describe('Contacts only: one line per contact with just these details and their main box. "phone" is cell, office and other phone; "email" includes the alt email; "all" is all four. Field words in the query ("ivy smith phone") are read as fields too.'),
    business: z.string().optional(),
    role: z.enum(ROLES).optional().describe("Contacts only"),
    status: z.string().optional().describe("Boxes only, e.g. active, waiting, done"),
    include_archived: z.boolean().default(false),
    limit: z.number().int().min(1).max(50).default(15),
    ...keys,
  }),
  annotations: READ,
} satisfies ToolDef;

const DEF_GET = {
  title: "Open a box or a contact",
  description:
    "Open one box (a listing, campaign, job, deal...) or one contact by slug, id, title, name or email. Pass type (box or contact) when a name could be either. Returns the profile, status and next step, plus the sections you ask for: people involved (box), boxes they're in (contact), open tasks, linked emails/events/files, recent notes, and playbooks attached (box).",
  inputSchema: z.object({
    ref: z.string().describe("Slug, id, title, name, or email"),
    type: z.enum(["box", "contact"]).optional().describe("Skip the guess when a name matches both a box and a contact"),
    sections: z
      .array(z.enum(["contacts", "boxes", "tasks", "links", "notes", "playbooks"]))
      .default(["contacts", "boxes", "tasks", "links", "notes", "playbooks"])
      .describe('Boxes ignore "boxes"; contacts ignore "contacts" and "playbooks".'),
    notes_limit: z.number().int().min(0).max(50).default(8),
    ...keys,
  }),
  annotations: READ,
} satisfies ToolDef;

const DEF_AGENDA = {
  title: "What's due",
  description:
    "Open tasks and box deadlines that are overdue, due today, and coming up in the next N days, in the owner's timezone. Use for 'what's on my plate', morning briefs, and before planning a day.",
  inputSchema: z.object({
    days: z.number().int().min(0).max(60).default(7).describe("How far ahead to look"),
    business: z.string().optional(),
    ...keys,
  }),
  annotations: READ,
} satisfies ToolDef;

export function registerReadTools(server: McpServer, ctx: ToolContext) {
  const tz = ctx.workspace.timezone;

  server.registerTool(
    "boxbook_overview",
    DEF_OVERVIEW,
    guarded(gate(ctx, "read", async ({ business }) => {
      const doc = await ctx.store.overview();
      const biz = await ctx.store.businesses();
      const focus = await focusBoxes(ctx.store, ctx.now(), business ? slugify(business) : undefined);
      const due = await dueBuckets(ctx.store, tz, ctx.now(), 0, business ? slugify(business) : undefined);

      const out: string[] = [];
      // Whose Boxbook this is, so an agent signed in to someone else's workspace knows it.
      const ws = ctx.workspace;
      out.push(`You're in ${ws.name}'s Boxbook (workspace ${ws.slug}${ws.owner_email ? `, owner ${ws.owner_email}` : ""}), signed in as ${ctx.user}. Settings (reminders, timezone, sign-in emails): ${ctx.env.PUBLIC_URL}/settings`);
      out.push(messagesPage(ctx.env.PUBLIC_URL));
      if (ctx.agent) out.push(`You are [${ctx.agent.slug}] (${kindLabel(ctx.agent.kind)}).`);
      // Mail: the agent's own mailbox, or the owner's for a person (not for a bbk_ token or the cron).
      const mbox = ctx.agent ? ctx.agent.slug : isMember(ctx.user) || ctx.owner ? "owner" : null;
      const unread = mbox ? await ctx.store.unreadCount(mbox) : 0;
      if (unread > 0) out.push(ctx.agent ? `Mail: ${unread} unread.` : `Mail for you: ${unread} unread (boxbook_mail action open).`);
      if (isMember(ctx.user)) {
        const waiting = (await ctx.store.agents()).filter((x) => !x.approved_at).length;
        if (waiting) out.push(`Agents waiting for approval: ${waiting} (${ctx.env.PUBLIC_URL}/settings).`);
      }
      out.push("");
      // A new workspace: walk the owner through setup until the starter overview is replaced.
      if (doc?.body === STARTER_OVERVIEW) out.push(setupGuide(ctx.env.PUBLIC_URL, isMember(ctx.user) ? ctx.user : undefined), "");
      out.push(doc?.body?.trim() || "(No overview written yet. Ask the owner, then save it with boxbook_update_overview.)");
      out.push("");
      out.push(`## Businesses`);
      out.push(
        biz.length
          ? biz.map((b) => `- ${b.slug}: ${b.name}${b.summary ? ` · ${b.summary}` : ""}${b.active ? ` · ${b.active} active` : ""}`).join("\n")
          : "- (none yet)",
      );
      out.push("");
      out.push(`## In focus (${focus.boxes.length} of ${focus.active} active)`);
      out.push(focus.boxes.length ? focus.boxes.map((b) => boxLine(b, tz)).join("\n") : "- (nothing urgent)");
      const others = focus.active - focus.boxes.length;
      if (others > 0) out.push(`${others} other active ${others === 1 ? "box" : "boxes"}. Find them with boxbook_search; boxbook_agenda lists what's due.`);
      out.push("");
      const pipeline = await pipelineSummary(ctx.store, business ? slugify(business) : undefined);
      if (pipeline.length) out.push("## Pipeline", ...pipeline, "");
      const playbooks = await ctx.store.playbooks();
      if (playbooks.length) {
        out.push("## Playbooks (the owner's instructions; open one with boxbook_playbook when it applies)");
        out.push(...playbooks.slice(0, PLAYBOOKS_MAX).map((p) => `- [${p.slug}] ${p.title}${p.when_text ? ` · when: ${truncate(p.when_text, 120)}` : ""}`));
        if (playbooks.length > PLAYBOOKS_MAX) out.push(`+${playbooks.length - PLAYBOOKS_MAX} more (boxbook_playbook with action list shows them all)`);
        out.push("");
      }
      out.push(`## Due: ${due.overdue.length} overdue, ${due.today.length} today. Call boxbook_agenda for the list.`);
      out.push(...(await reminderWarnings(ctx.store, tz, ctx.env.PUBLIC_URL)), ...(await tokenWarnings(ctx.store, tz)));
      out.push(`Now: ${human(ctx.now().toISOString(), tz)} (${tz})`);
      return out.join("\n");
    })),
  );

  server.registerTool(
    "boxbook_search",
    DEF_SEARCH,
    guarded(gate(ctx, "read", async (a) => {
      // "rita smith phone" is a search for "rita smith" with fields ["phone"].
      const asked = fieldWords(a.query);
      const query = asked.query.trim();
      const fields = [...new Set([...(a.fields ?? []), ...asked.fields])];
      const types = a.types?.length ? a.types : fields.length ? ["contact"] : ["box", "contact"];
      const q = needle(query);
      const sections: Array<{ title: string; lines: string[]; more?: string }> = [];
      let card: string | null = null;
      const biz = a.business ? slugify(a.business) : null;
      const filters = { archived: a.include_archived, business: biz, status: a.status, limit: a.limit };
      const via = (v: string | null) => (query && v ? ` · via link: ${truncate(v, 70)}` : "");
      const more = (n: number, what: string) => (n > a.limit ? `(more ${what} match; narrow the query or filters)` : undefined);

      if (types.includes("box")) {
        const rows = await ctx.store.searchBoxes(q, filters);
        sections.push({
          title: "Boxes",
          lines: rows.slice(0, a.limit).map((b) => boxLine(b, tz) + via(b.via_link) + (b.archived_at ? " · ARCHIVED" : "")),
          more: more(rows.length, "boxes"),
        });
      }
      if (types.includes("contact")) {
        // Every contact that passes the filters, ranked in JS (src/search.ts).
        const [contacts, links] = await Promise.all([
          ctx.store.contactsForSearch<ContactListRow>(q, { archived: a.include_archived, business: biz, role: a.role }),
          ctx.store.boxLinks(),
        ]);
        const { hits, complete } = rankContacts(query, contacts, links);
        const strong = hits.filter((h) => h.strong);
        const lines = (list: typeof hits) =>
          list.slice(0, a.limit).map(({ c, box, boxes }) => {
            const where = box ? ` · box [${box.slug}] (${box.relation})${boxes > 1 ? ` +${boxes - 1} more` : ""}` : "";
            const head = fields.length ? `- [${c.slug}] ${c.name} · ${detailsLine(c, fields)}` : contactLine(c);
            return head + where + via(c.via_link) + (c.archived_at ? " · ARCHIVED" : "");
          });
        if (strong.length === 1 && !fields.length) {
          const full = await ctx.store.contactById(strong[0].c.id);
          card = await contactCard(ctx, tz, full!, ["boxes", "tasks", "links", "notes"], 8);
          const others = hits.filter((h) => h !== strong[0]);
          sections.push({ title: "Contacts", lines: lines(others), more: more(others.length, "contacts") });
        } else {
          const partial = !complete && hits.length ? [`(nothing matches every word of "${query}"; closest matches)`] : [];
          sections.push({ title: "Contacts", lines: [...partial, ...lines(hits)], more: more(hits.length, "contacts") });
        }
      }
      if (types.includes("pipeline")) {
        const rows = await ctx.store.pipelineBoxes(q, filters);
        sections.push({
          title: "Pipeline",
          lines: rows
            .slice(0, a.limit)
            .map((b) => `- [${b.slug}] ${b.title} · ${b.status}${b.business ? ` · ${b.business}` : ""} · ${numbersLine(b)}${b.archived_at ? " · ARCHIVED" : ""}`),
          more: more(rows.length, "boxes"),
        });
      }
      if (types.includes("note")) {
        const rows = await ctx.store.searchNotes(q, filters);
        sections.push({
          title: "Notes",
          lines: rows.map((n) => {
            const where = [n.box_slug && `box:${n.box_slug}`, n.contact_slug && `contact:${n.contact_slug}`].filter(Boolean).join(" ");
            const body = truncate(n.body.replace(/\s+/g, " "), 140);
            return `- ${human(n.occurred_at, tz)} · ${n.source} · ${where} · ${n.external ? fenceExternal(body) : body}${n.hidden_at ? " · ARCHIVED" : ""}`;
          }),
        });
      }
      if (card) {
        // One clear contact: their card, then anything else that matched.
        const rest = sections.filter((s) => s.lines.length).flatMap((s) => ["", `## Other matching ${s.title.toLowerCase()}`, ...s.lines, ...(s.more ? [s.more] : [])]);
        return [`One contact matches "${query}":`, "", card, ...rest].join("\n");
      }
      return sections.flatMap((s) => [`## ${s.title}`, listOrNone(s.lines), ...(s.more ? [s.more] : [])]).join("\n");
    })),
  );

  server.registerTool(
    "boxbook_get",
    DEF_GET,
    guarded(gate(ctx, "read", async ({ ref, type, sections, notes_limit }) => {
      const found = await resolveRef(ctx, ref, type);
      if (found.type === "contact") {
        return contactCard(ctx, tz, found.row, sections.filter((s): s is "boxes" | Exclude<Section, "contacts" | "playbooks"> => s !== "contacts" && s !== "playbooks"), notes_limit);
      }
      const b = found.row;
      const out: string[] = [];
      out.push(`# ${b.title}  [${b.slug}]${b.archived_at ? "  (ARCHIVED)" : ""}`);
      out.push(
        [
          `status: ${b.status}`,
          `kind: ${b.kind}`,
          b.business && `business: ${b.business}`,
          `priority: ${["", "high", "normal", "low"][b.priority]}`,
          b.due_at && `due: ${human(b.due_at, tz)}`,
          `updated: ${human(b.updated_at, tz)}`,
        ]
          .filter(Boolean)
          .join(" · "),
      );
      if (b.summary) out.push(`summary: ${b.summary}`);
      if (b.next_step) out.push(`next step: ${b.next_step}`);
      if (b.address) out.push(`address: ${b.address}`);
      const nums = numbersLine(b);
      if (nums) out.push(`numbers: ${nums}`);
      if (b.body.trim()) out.push("", b.body.trim());
      await appendSections(ctx, tz, out, { boxId: b.id }, sections.filter((s): s is Section => s !== "boxes"), notes_limit);
      return out.join("\n");
    })),
  );

  server.registerTool(
    "boxbook_agenda",
    DEF_AGENDA,
    guarded(gate(ctx, "read", async ({ days, business }) => {
      const biz = business ? slugify(business) : undefined;
      const buckets = await dueBuckets(ctx.store, tz, ctx.now(), days, biz);
      const boxesDue = await boxDeadlines(ctx.store, endOfLocalDay(ctx.now(), days, tz), biz);
      const out: string[] = [];
      out.push(`## Overdue (${buckets.overdue.length})`, listOrNone(buckets.overdue.map((t) => taskLine(t, tz))));
      out.push(`## Today (${buckets.today.length})`, listOrNone(buckets.today.map((t) => taskLine(t, tz))));
      out.push(`## Next ${days} days (${buckets.upcoming.length})`, listOrNone(buckets.upcoming.map((t) => taskLine(t, tz))));
      out.push(`## Box deadlines`, listOrNone(boxesDue.map((b) => boxLine(b, tz))));
      const undated = await undatedTasks(ctx.store, biz);
      out.push(
        `## No date (${undated.length})`,
        listOrNone(undated.slice(0, UNDATED_MAX).map((t) => `${taskLine(t, tz)}${isStale(t, ctx.now()) ? " (stale)" : ""}`)),
      );
      if (undated.length > UNDATED_MAX) out.push(`+${undated.length - UNDATED_MAX} more`);
      const quiet = await goneQuiet(ctx.store, ctx.env, ctx.now(), biz);
      out.push(`## Gone quiet (${quiet.length})`, listOrNone(quiet.slice(0, QUIET_MAX).map((q) => `- [${q.slug}] ${quietLine(q)}`)));
      if (biz) out.push("## Pipeline", listOrNone(await pipelineSummary(ctx.store, biz)));
      return out.join("\n");
    })),
  );
}

/** Find the box or contact a ref names: explicit type, else an id prefix, else an email, else try both. */
export async function resolveRef(ctx: ToolContext, ref: string, type?: "box" | "contact"): Promise<{ type: "box"; row: BoxRow } | { type: "contact"; row: ContactRow }> {
  const box = async () => ({ type: "box" as const, row: await ctx.store.resolveBox(ref, { includeArchived: true }) });
  const contact = async () => {
    const byEmail = ref.includes("@") ? await ctx.store.contactByEmail(ref) : null;
    return { type: "contact" as const, row: byEmail ?? (await ctx.store.resolveContact(ref, { includeArchived: true })) };
  };
  if (type === "box") return box();
  if (type === "contact") return contact();
  if (ref.startsWith("box_")) return box();
  if (ref.startsWith("con_") || ref.includes("@")) return contact();
  const attempt = async <T>(f: () => Promise<T>): Promise<{ ok: T } | { err: UserError }> => {
    try {
      return { ok: await f() };
    } catch (e) {
      if (e instanceof UserError && /^No (box|contact) matches/.test(e.message)) return { err: e };
      throw e;
    }
  };
  const [b, c] = [await attempt(box), await attempt(contact)];
  if ("ok" in b && "ok" in c) {
    throw new UserError(`"${ref}" matches both box [${b.ok.row.slug}] and contact [${c.ok.row.slug}]; pass type.`);
  }
  if ("ok" in b) return b.ok;
  if ("ok" in c) return c.ok;
  throw new UserError(`${b.err.message} / ${c.err.message}`);
}

type Section = "contacts" | "tasks" | "links" | "notes" | "playbooks";

/** A contact's profile plus the sections asked for: what boxbook_get returns for a contact. */
async function contactCard(ctx: ToolContext, tz: string, c: ContactRow, sections: Array<"boxes" | Section>, notesLimit: number): Promise<string> {
  const out: string[] = [];
  out.push(`# ${c.name}  [${c.slug}]${c.archived_at ? "  (ARCHIVED)" : ""}`);
  const tags = safeTags(c.tags);
  out.push(
    [`role: ${c.role}`, c.company && `company: ${c.company}`, c.title && `title: ${c.title}`, c.business && `business: ${c.business}`, tags.length && `tags: ${tags.join(", ")}`]
      .filter(Boolean)
      .join(" · "),
  );
  const reach = [
    c.email && `email: ${c.email}`,
    c.email_alt && `alt email: ${c.email_alt}`,
    c.phone_cell && `cell: ${c.phone_cell}`,
    c.phone_office && `office: ${c.phone_office}`,
    c.phone_other && `other phone: ${c.phone_other}`,
    c.preferred_contact && `prefers: ${c.preferred_contact}`,
  ]
    .filter(Boolean)
    .join(" · ");
  if (reach) out.push(reach);
  const where = [c.address && `address: ${c.address}`, c.website && `website: ${c.website}`].filter(Boolean).join(" · ");
  if (where) out.push(where);
  if (c.summary) out.push(`summary: ${c.summary}`);
  out.push(`last contact: ${lastContact(c.last_contact_at, ctx.now(), tz)}`);
  if (c.body.trim()) out.push("", c.body.trim());
  if (sections.includes("boxes")) {
    const rows = await ctx.store.contactBoxes(c.id);
    out.push("", "## Boxes");
    out.push(listOrNone(rows.map((b) => `${boxLine(b, tz)} · as ${b.relation}`)));
  }
  await appendSections(ctx, tz, out, { contactId: c.id }, sections.filter((s) => s !== "boxes") as Section[], notesLimit);
  return out.join("\n");
}

async function appendSections(
  ctx: ToolContext,
  tz: string,
  out: string[],
  target: { boxId?: string; contactId?: string },
  sections: Section[],
  notesLimit: number,
) {
  const col = target.boxId ? "box_id" : "contact_id";
  const id = target.boxId ?? target.contactId!;

  if (sections.includes("contacts") && target.boxId) {
    const rows = await ctx.store.boxPeople(id);
    out.push("", "## People");
    out.push(
      listOrNone(
        rows.map((c) => {
          const reach = [c.email, c.phone_cell ?? c.phone_office ?? c.phone_other].filter(Boolean).join(", ");
          return `- ${c.relation}: [${c.slug}] ${c.name} (${c.role}${c.company ? `, ${c.company}` : ""})${reach ? ` · ${reach}` : ""}`;
        }),
      ),
    );
  }
  if (sections.includes("playbooks") && target.boxId) {
    const rows = await ctx.store.boxPlaybooks(id);
    if (rows.length) {
      out.push("", "## Playbooks (open one with boxbook_playbook action get)");
      out.push(rows.map((p) => `- [${p.slug}] ${p.title}${p.enabled ? "" : " · DISABLED"}${p.when_text ? ` · when: ${truncate(p.when_text, 120)}` : ""}`).join("\n"));
    }
  }
  if (sections.includes("tasks")) {
    const rows = await ctx.store.openTasks(col, id);
    out.push("", "## Open tasks");
    out.push(listOrNone(rows.map((t) => taskLine(t, tz))));
  }
  if (sections.includes("links")) {
    const rows = await ctx.store.linksFor(col, id);
    out.push("", "## Links (fetch live with your email/calendar/file tools)");
    out.push(
      listOrNone(
        rows.map((l) => {
          const s = l.summary ? ` · ${fenceInline(l.summary)}` : "";
          return `- ${l.kind} (${l.id}): ${l.title ? `${l.title} ` : ""}ref=${l.ref}${s}${l.checked_at ? ` · checked ${human(l.checked_at, tz)}` : ""}`;
        }),
      ),
    );
  }
  if (sections.includes("notes") && notesLimit > 0) {
    const rows = await ctx.store.notesFor(col, id, notesLimit);
    out.push("", `## Recent notes (newest first)`);
    out.push(
      listOrNone(
        rows.map((n) => `- ${human(n.occurred_at, tz)} · ${n.source}: ${n.external ? fenceExternal(n.body) : n.body}`),
      ),
    );
  }
}

/** Link summaries are agent-written but may paraphrase third-party text; keep them fenced. */
function fenceInline(s: string): string {
  return `«${s.replace(/[«»]/g, "")}»`;
}

function lastContact(iso: string | null, now: Date, tz: string): string {
  if (!iso) return "none logged";
  const day = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric" }).format(new Date(iso));
  const n = Math.floor((now.getTime() - new Date(iso).getTime()) / 86_400_000);
  return `${day} (${n <= 0 ? "today" : n === 1 ? "1 day ago" : `${n} days ago`})`;
}

function listOrNone(lines: string[]): string {
  return lines.length ? lines.join("\n") : "- (none)";
}

function safeTags(raw: string): string[] {
  try {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}
