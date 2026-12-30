/**
 * Never Orphaned: one workspace as plain markdown you can read without the app, plus its raw rows
 * as JSON. Used by `npm run export` (scripts/export-markdown.ts) and by /settings "Export my data".
 * Files: OVERVIEW.md, boxes/<slug>.md, contacts/<slug>.md, playbooks/<slug>.md, mail/<thread>.md, tasks.md, data.json.
 */
export type Row = Record<string, string | number | null>;
export const EXPORT_TABLES = ["businesses", "contacts", "boxes", "box_contacts", "links", "notes", "tasks", "docs", "playbooks", "box_playbooks", "agents", "mail"] as const;
export type ExportData = Record<(typeof EXPORT_TABLES)[number], Row[]>;
/** Columns that never leave Boxbook, whichever way it's exported: key hashes. */
export const EXPORT_OMIT: Record<string, readonly string[]> = { agents: ["key_hash"], workspaces: ["owner_key_hash"] };
/** `rows` of `table` without its EXPORT_OMIT columns (new objects; the input is left alone). */
export function scrubRows(table: string, rows: Row[]): Row[] {
  const omit = EXPORT_OMIT[table];
  return omit ? rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !omit.includes(k)))) : rows;
}
export interface ExportFile {
  path: string;
  content: string;
}

const fm = (obj: Record<string, unknown>) =>
  `---\n${Object.entries(obj)
    .filter(([, v]) => v !== null && v !== undefined && v !== "")
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}`)
    .join("\n")}\n---\n`;

/** `chatNames`: what the owner called their chats, by thread. */
export function renderWorkspace(raw: ExportData, chatNames: Record<string, string> = {}): ExportFile[] {
  const data = Object.fromEntries(Object.entries(raw).map(([t, rows]) => [t, scrubRows(t, rows)])) as ExportData;
  const files: ExportFile[] = [];
  files.push({ path: "data.json", content: JSON.stringify({ ...data, chat_names: chatNames }, null, 2) });

  const overview = data.docs.find((d) => d.key === "overview");
  files.push({ path: "OVERVIEW.md", content: String(overview?.body ?? "") });

  const byId = <T extends Row>(rows: T[]) => new Map(rows.map((r) => [String(r.id), r]));
  const contacts = byId(data.contacts);
  const boxes = byId(data.boxes);

  const section = (title: string, lines: string[]) => (lines.length ? `\n## ${title}\n${lines.join("\n")}\n` : "");
  const notesFor = (col: "box_id" | "contact_id", id: string) =>
    data.notes
      .filter((n) => n[col] === id && !n.archived_at)
      .sort((a, b) => String(b.occurred_at).localeCompare(String(a.occurred_at)))
      .map((n) => `- ${n.occurred_at} · ${n.source}${n.external ? " · external" : ""}: ${n.body}`);
  const linksFor = (col: "box_id" | "contact_id", id: string) =>
    data.links.filter((l) => l[col] === id && !l.archived_at).map((l) => `- ${l.kind}: ${l.title ?? ""} ${l.ref}${l.summary ? ` · ${l.summary}` : ""}`);
  const tasksFor = (col: "box_id" | "contact_id", id: string) =>
    data.tasks.filter((t) => t[col] === id).map((t) => `- [${t.status === "done" ? "x" : " "}] ${t.title}${t.due_at ? ` (due ${t.due_at})` : ""}${t.repeat ? ` (repeats ${t.repeat})` : ""} ${t.status !== "open" ? t.status : ""}`);

  for (const b of data.boxes) {
    const id = String(b.id);
    const people = data.box_contacts
      .filter((bc) => bc.box_id === id)
      .map((bc) => {
        const c = contacts.get(String(bc.contact_id));
        return c ? `- ${bc.relation}: [[contacts/${c.slug}]] ${c.name}` : "";
      })
      .filter(Boolean);
    const md =
      fm({
        id,
        title: b.title,
        business: b.business,
        kind: b.kind,
        status: b.status,
        priority: b.priority,
        due_at: b.due_at,
        address: b.address,
        price: b.price,
        price_label: b.price_label,
        commission_pct: b.commission_pct,
        commission_amount: b.commission_amount,
        close_date: b.close_date,
        system_kw: b.system_kw,
        value_notes: b.value_notes,
        archived_at: b.archived_at,
      }) +
      `\n# ${b.title}\n\n${b.summary ? `${b.summary}\n\n` : ""}${b.next_step ? `**Next:** ${b.next_step}\n\n` : ""}${b.body ?? ""}\n` +
      section("People", people) +
      section("Tasks", tasksFor("box_id", id)) +
      section("Links", linksFor("box_id", id)) +
      section("Notes", notesFor("box_id", id));
    files.push({ path: `boxes/${b.slug}.md`, content: md });
  }

  for (const c of data.contacts) {
    const id = String(c.id);
    const inBoxes = data.box_contacts
      .filter((bc) => bc.contact_id === id)
      .map((bc) => {
        const b = boxes.get(String(bc.box_id));
        return b ? `- [[boxes/${b.slug}]] ${b.title} (${bc.relation})` : "";
      })
      .filter(Boolean);
    const md =
      fm({
        id,
        name: c.name,
        role: c.role,
        company: c.company,
        title: c.title,
        email: c.email,
        email_alt: c.email_alt,
        phone_cell: c.phone_cell,
        phone_office: c.phone_office,
        phone_other: c.phone_other,
        address: c.address,
        website: c.website,
        preferred_contact: c.preferred_contact,
        business: c.business,
        tags: c.tags,
        last_contact_at: c.last_contact_at,
        archived_at: c.archived_at,
      }) +
      `\n# ${c.name}\n\n${c.summary ? `${c.summary}\n\n` : ""}${c.body ?? ""}\n` +
      section("Boxes", inBoxes) +
      section("Tasks", tasksFor("contact_id", id)) +
      section("Links", linksFor("contact_id", id)) +
      section("Notes", notesFor("contact_id", id));
    files.push({ path: `contacts/${c.slug}.md`, content: md });
  }

  const threads = new Map<string, Row[]>();
  for (const m of data.mail) threads.set(String(m.thread_id), [...(threads.get(String(m.thread_id)) ?? []), m]);
  for (const [thread, rows] of threads) {
    rows.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)) || String(a.id).localeCompare(String(b.id)));
    const sends = new Map<string, { row: Row; to: string[] }>();
    for (const r of rows) {
      const k = String(r.message_id);
      sends.set(k, { row: r, to: [...(sends.get(k)?.to ?? []), String(r.to_agent)] });
    }
    const first = rows[0];
    const lines = [...sends.values()].map(({ row, to }) => `- ${row.created_at} · ${row.from_agent} → ${[...to].sort().join(", ")}: ${row.body}`);
    files.push({ path: `mail/${thread}.md`, content: fm({ thread, name: chatNames[thread], subject: first.subject, box: first.box }) + `\n${lines.join("\n")}\n` });
  }

  const open = data.tasks
    .filter((t) => t.status === "open")
    .sort((a, b) => String(a.due_at ?? "9999").localeCompare(String(b.due_at ?? "9999")))
    .map((t) => `- [ ] ${t.title}${t.due_at ? ` (due ${t.due_at})` : ""}${t.repeat ? ` (repeats ${t.repeat})` : ""}`);
  files.push({ path: "tasks.md", content: `# Open tasks\n\n${open.join("\n")}\n` });

  for (const p of data.playbooks) {
    const md =
      fm({ id: p.id, title: p.title, business: p.business, when: p.when_text, audience: p.audience, triggers: p.triggers, enabled: p.enabled, archived_at: p.archived_at }) +
      `\n# ${p.title}\n\n${p.steps ?? ""}\n` +
      (p.template ? `\n## Template\n\n${p.template}\n` : "");
    files.push({ path: `playbooks/${p.slug}.md`, content: md });
  }

  return files;
}
