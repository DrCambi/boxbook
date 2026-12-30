/** scripts/seed.ts: running it twice must not cost the owner anything, and it leaves no copy of their data behind. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { STARTER_OVERVIEW } from "../src/onboarding";
import { accessEnv } from "./helpers";

describe("seed", () => {
  let t: Awaited<ReturnType<typeof accessEnv>>;
  const dir = mkdtempSync(join(tmpdir(), "boxbook-seedtest-"));
  const temp = mkdtempSync(join(dir, "tmp-"));

  before(async () => {
    t = await accessEnv("seed");
    await t.env.DB.prepare("INSERT INTO workspaces (slug, name, owner_email) VALUES ('alex', 'Alex', 'alex@example.com')").run();
    // Stands in for `npx wrangler d1 execute ... --file <sql>`: keeps the SQL, and fails when told to.
    writeFileSync(join(dir, "npx"), '#!/bin/sh\nfor f; do :; done\ncp "$f" "$SEED_CAPTURE"\nexit ${SEED_EXIT:-0}\n', { mode: 0o755 });
    writeFileSync(join(dir, "seed.json"), JSON.stringify({ overview: "# Seeded overview", contacts: [{ name: "Ivy Brennan", phone_cell: "(603) 555-0100" }] }));
  });
  after(async () => {
    await t.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const script = (exit = 0) => {
    const capture = join(dir, "captured.sql");
    execFileSync(process.execPath, ["--import", "tsx", "scripts/seed.ts", join(dir, "seed.json"), "--workspace", "alex"], {
      env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, TMPDIR: temp, SEED_CAPTURE: capture, SEED_EXIT: String(exit) },
      stdio: "pipe",
    });
    return readFileSync(capture, "utf8");
  };
  const seed = async () => {
    await t.env.DB.batch(script().split(/;\n|;$/).filter((x) => x.trim()).map((x) => t.env.DB.prepare(x)));
  };
  const overview = async () => (await t.env.DB.prepare("SELECT body FROM docs WHERE workspace = 'alex' AND key = 'overview'").first<{ body: string }>())?.body;
  const setOverview = (body: string) => t.env.DB.prepare("INSERT INTO docs (workspace, key, body) VALUES ('alex', 'overview', ?1) ON CONFLICT(workspace, key) DO UPDATE SET body = excluded.body").bind(body).run();

  test("it fills in a missing or untouched starter overview, and keeps one the owner edited", async () => {
    await seed();
    assert.equal(await overview(), "# Seeded overview");
    await setOverview(STARTER_OVERVIEW);
    await seed();
    assert.equal(await overview(), "# Seeded overview", "the starter is replaced");
    await setOverview("# My own words");
    await seed();
    assert.equal(await overview(), "# My own words");
    const { n } = (await t.env.DB.prepare("SELECT count(*) AS n FROM contacts WHERE workspace = 'alex'").first<{ n: number }>())!;
    assert.equal(n, 1);
  });

  test("no copy of the data stays in the temp folder, also when loading fails", () => {
    const left = () => readdirSync(temp).filter((f) => f.startsWith("boxbook-seed-"));
    for (const f of left()) rmSync(join(temp, f), { recursive: true });
    script();
    assert.deepEqual(left(), []);
    assert.throws(() => script(1));
    assert.deepEqual(left(), []);
  });
});
