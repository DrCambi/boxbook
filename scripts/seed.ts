/**
 * Load businesses, contacts and boxes from a JSON file into D1.
 *   npx tsx scripts/seed.ts private/seed.json                          # local, workspace "main"
 *   npx tsx scripts/seed.ts private/seed.json --workspace <slug> --remote # production
 * Existing slugs are skipped (ON CONFLICT DO NOTHING; other constraint errors fail loudly) and an overview somebody
 * has edited is kept, so re-running is safe.
 * Format: see examples/seed.example.json; examples/playbook.example.json adds a playbook.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { newId, slugify } from "../src/db";
import { STARTER_OVERVIEW } from "../src/onboarding";

interface Seed {
  overview?: string;
  overview_file?: string; // path relative to the seed file, e.g. "overview.md"
  businesses?: Array<{ slug: string; name: string; summary?: string }>;
  contacts?: Array<{
    name: string;
    slug?: string;
    role?: string;
    company?: string;
    title?: string;
    email?: string;
    email_alt?: string;
    phone?: string; // older name for phone_cell
    phone_cell?: string;
    phone_office?: string;
    phone_other?: string;
    address?: string;
    website?: string;
    preferred_contact?: "call" | "text" | "email";
    business?: string;
    summary?: string;
    body?: string;
    tags?: string[];
  }>;
  boxes?: Array<{
    title: string;
    slug?: string;
    business?: string;
    kind?: string;
    status?: string;
    priority?: "high" | "normal" | "low";
    summary?: string;
    next_step?: string;
    body?: string;
    contacts?: Array<{ contact: string; relation?: string }>;
    address?: string;
    price?: number;
    price_label?: string;
    commission_pct?: number;
    commission_amount?: number;
    close_date?: string; // YYYY-MM-DD
    system_kw?: number;
    value_notes?: string;
  }>;
  playbooks?: Array<{
    title: string;
    slug?: string;
    business?: string;
    when?: string;
    steps?: string;
    audience?: { role?: string; tags?: string[]; business?: string; relation?: string };
    template?: string;
    triggers?: unknown[];
    enabled?: boolean;
  }>;
}

const [file, ...flags] = process.argv.slice(2);
if (!file) throw new Error("usage: tsx scripts/seed.ts <seed.json> [--workspace <slug>] [--remote]");
const remote = flags.includes("--remote");
const ws = flags.includes("--workspace") ? flags[flags.indexOf("--workspace") + 1] : "main";
const seed = JSON.parse(readFileSync(file, "utf8")) as Seed;
if (seed.overview_file) seed.overview = readFileSync(join(dirname(file), seed.overview_file), "utf8");

const txt = (v: string) => `'${v.replace(/'/g, "''")}'`;
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? String(v) : "NULL");
const s = (v: unknown) => (v === undefined || v === null || v === "" ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);
const sql: string[] = [];

if (seed.overview) {
  sql.push(`INSERT INTO docs (workspace, key, body) VALUES (${s(ws)}, 'overview', ${s(seed.overview)}) ON CONFLICT(workspace, key) DO UPDATE SET body = excluded.body, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE trim(docs.body) = '' OR docs.body = ${s(STARTER_OVERVIEW)};`);
}
for (const b of seed.businesses ?? []) {
  sql.push(`INSERT OR IGNORE INTO businesses (workspace, slug, name, summary) VALUES (${s(ws)}, ${s(slugify(b.slug))}, ${s(b.name)}, ${s(b.summary)});`);
}
for (const c of seed.contacts ?? []) {
  const slug = c.slug ?? slugify(c.name);
  sql.push(
    `INSERT INTO contacts (workspace, id, slug, name, role, company, title, email, email_alt, phone_cell, phone_office, phone_other, address, website, preferred_contact, business, tags, summary, body) VALUES (${s(ws)}, ${s(newId("contact"))}, ${s(slug)}, ${s(c.name)}, ${s(c.role ?? "other")}, ${s(c.company)}, ${s(c.title)}, ${s(c.email)}, ${s(c.email_alt)}, ${s(c.phone_cell ?? c.phone)}, ${s(c.phone_office)}, ${s(c.phone_other)}, ${s(c.address)}, ${s(c.website)}, ${s(c.preferred_contact)}, ${s(c.business && slugify(c.business))}, ${s(JSON.stringify(c.tags ?? []))}, ${s(c.summary)}, ${txt(c.body ?? "")}) ON CONFLICT(workspace, slug) DO NOTHING;`,
  );
}
for (const b of seed.boxes ?? []) {
  const slug = b.slug ?? slugify(b.title);
  const pr = { high: 1, normal: 2, low: 3 }[b.priority ?? "normal"];
  sql.push(
    `INSERT INTO boxes (workspace, id, slug, title, business, kind, status, priority, summary, next_step, body, address, price, price_label, commission_pct, commission_amount, close_date, system_kw, value_notes) VALUES (${s(ws)}, ${s(newId("box"))}, ${s(slug)}, ${s(b.title)}, ${s(b.business && slugify(b.business))}, ${s(b.kind ?? "project")}, ${s(b.status ?? "active")}, ${pr}, ${s(b.summary)}, ${s(b.next_step)}, ${txt(b.body ?? "")}, ${s(b.address)}, ${num(b.price)}, ${s(b.price_label)}, ${num(b.commission_pct)}, ${num(b.commission_amount)}, ${s(b.close_date)}, ${num(b.system_kw)}, ${s(b.value_notes)}) ON CONFLICT(workspace, slug) DO NOTHING;`,
  );
  for (const p of b.contacts ?? []) {
    sql.push(
      `INSERT OR IGNORE INTO box_contacts (workspace, box_id, contact_id, relation) SELECT ${s(ws)}, b.id, c.id, ${s(p.relation ?? "involved")} FROM boxes b, contacts c WHERE b.workspace = ${s(ws)} AND c.workspace = ${s(ws)} AND b.slug = ${s(slug)} AND c.slug = ${s(slugify(p.contact))};`,
    );
  }
}
for (const p of seed.playbooks ?? []) {
  sql.push(
    `INSERT INTO playbooks (workspace, id, slug, title, business, when_text, steps, audience, template, triggers, enabled) VALUES (${s(ws)}, ${s(newId("playbook"))}, ${s(slugify(p.slug ?? p.title))}, ${s(p.title)}, ${s(p.business && slugify(p.business))}, ${txt(p.when ?? "")}, ${txt(p.steps ?? "")}, ${s(p.audience ? JSON.stringify(p.audience) : null)}, ${s(p.template)}, ${txt(JSON.stringify(p.triggers ?? []))}, ${p.enabled === false ? 0 : 1}) ON CONFLICT(workspace, slug) DO NOTHING;`,
  );
}
sql.push(`INSERT INTO events (workspace, actor, action, entity, entity_id, data) VALUES (${s(ws)}, 'seed', 'seed', 'doc', ${s(file)}, NULL);`);

const dir = mkdtempSync(join(tmpdir(), "boxbook-seed-"));
const out = join(dir, "seed.sql");
try {
  writeFileSync(out, sql.join("\n"), { mode: 0o600 });
  execFileSync("npx", ["wrangler", "d1", "execute", "DB", remote ? "--remote" : "--local", "--file", out], { stdio: "inherit" });
} finally {
  rmSync(dir, { recursive: true, force: true }); // it holds people's contact details
}
if (seed.overview) console.log("An overview you have already edited is kept as it is.");
console.log(`Seeded ${seed.businesses?.length ?? 0} businesses, ${seed.contacts?.length ?? 0} contacts, ${seed.boxes?.length ?? 0} boxes, ${seed.playbooks?.length ?? 0} playbooks into ${ws}${remote ? " (remote)" : " (local)"}.`);
