/**
 * Never Orphaned: dump the whole Boxbook to plain markdown you can read without the app.
 *   npx tsx scripts/export-markdown.ts            # local dev database
 *   npx tsx scripts/export-markdown.ts --remote   # production D1
 * Output: export/<timestamp>/workspaces.json and <workspace>/{OVERVIEW.md, boxes/*.md, contacts/*.md, playbooks/*.md, mail/*.md, tasks.md, data.json}.
 * Key hashes never leave (EXPORT_OMIT in src/export.ts).
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EXPORT_TABLES, type ExportData, type Row, renderWorkspace, scrubRows } from "../src/export";

const remote = process.argv.includes("--remote");
const DB = process.env.BOXBOOK_DB ?? "boxbook";

function q(sql: string): Row[] {
  const out = execFileSync("npx", ["wrangler", "d1", "execute", DB, remote ? "--remote" : "--local", "--json", "--command", sql], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const parsed = JSON.parse(out) as Array<{ results: Row[] }>;
  return parsed.flatMap((p) => p.results);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const all = Object.fromEntries(EXPORT_TABLES.map((t) => [t, q(`SELECT * FROM ${t}`)])) as ExportData;
const root = join("export", stamp);
const names = q("SELECT workspace, substr(key, 11) AS thread, value FROM meta WHERE substr(key, 1, 10) = 'chat_name:'");
mkdirSync(root, { recursive: true });
writeFileSync(join(root, "workspaces.json"), JSON.stringify(scrubRows("workspaces", q("SELECT * FROM workspaces")), null, 2)); // renderWorkspace scrubs the rest
for (const ws of q("SELECT slug FROM workspaces ORDER BY slug").map((w) => String(w.slug))) {
  const data = Object.fromEntries(EXPORT_TABLES.map((t) => [t, all[t].filter((r) => r.workspace === ws)])) as ExportData;
  for (const f of renderWorkspace(data, Object.fromEntries(names.filter((n) => n.workspace === ws).map((n) => [String(n.thread), String(n.value)])))) {
    mkdirSync(dirname(join(root, ws, f.path)), { recursive: true });
    writeFileSync(join(root, ws, f.path), f.content);
  }
  console.log(`Exported ${data.boxes.length} boxes, ${data.contacts.length} contacts, ${data.tasks.length} tasks to ${join(root, ws)}`);
}
