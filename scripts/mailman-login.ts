/**
 * `mailman login`: set up one agent's mailbox from one sign-in link. Run by the agent from its project:
 *   npm --prefix <boxbook checkout> run mailman -- login [--dir <folder>] [--slug <address>] [--name <name>] [--url <boxbook url>]
 *   ... login --slug <address> --finish ['<line the owner pasted>']
 *   ... login --slug <address> --logout
 *   ... rotate [--slug <address>] [--runner codex]      a new agent key in place of a leaked one
 * `login` prints a link and returns; the owner signs in on any device. A browser on this machine hands
 * the result to a short-lived local listener; from another device the page shows a line to paste, which
 * `--finish` takes. Then it writes the sign-in and agent files. Only Claude setup edits .mcp.json.
 * No token, verifier or agent key is ever printed. See docs/superpowers/specs/2026-12-10-mailman-login-design.md.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { envFilePath, parseEnvFile, slugOfEnvFile } from "../src/mailman";
import {
  type Pending, REFUSAL, authLink, envFileText, lapsed, mergeMcpJson, newState, parsePaste, portOf, redirectFor, sh, slugFromFolder, validSlug,
} from "../src/mailman-login";
import { codexBinding } from "./codex-mailbox";
import { configDir, envPath, form, loginPath, oauthMeta, readLogin, revokeLogin, saveLogin, withLock, writePrivate } from "./login-file";
import { type MailEnv, mailResult, toolCall } from "./mail-client";

export type LoginIo = {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  fetch?: typeof fetch;
  /** Starts the detached listener for a pending sign-in (tests pass a stub). */
  spawnListener?: (slug: string) => void;
  now?: () => Date;
  /** The Boxbook checkout this script runs from. */
  checkout?: string;
};
type Result = { ok: boolean; lines: string[] };

const CALLBACK = "/boxbook-mailman/callback";
const PORT = 8976;
const HERE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const pendingPath = (slug: string) => join(configDir(), `mailman-${slug}.pending.json`);
const resultPath = (slug: string) => join(configDir(), `mailman-${slug}.result.json`);
const readJson = <T>(path: string): T | null => {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
};
/**
 * Save values in an agent's env file as it is now, unless another key than `was` landed there while Boxbook was asked
 * (someone edited it, or took over a lock that went stale): then false, and the file stays as it is.
 */
function saveKey(file: string, was: string, set: Record<string, string>): boolean {
  const now = existsSync(file) ? readFileSync(file, "utf8") : "";
  if ((parseEnvFile(now).BOXBOOK_AGENT_KEY ?? "") !== was) return false;
  writePrivate(file, envFileText(now, set));
  return true;
}
const readEnvFile = (slug: string, codex = false) => (existsSync(envPath(slug, codex)) ? readFileSync(envPath(slug, codex), "utf8") : "");

function flags(argv: string[]) {
  const f: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!m) throw new Error(`Unexpected "${argv[i]}". Options: --runner codex, --dir, --slug, --name, --url, --finish, --logout.`);
    if (!["dir", "slug", "name", "url", "finish", "logout", "listen", "runner"].includes(m[1])) throw new Error(`Unknown option --${m[1]}. Options: --runner codex, --dir, --slug, --name, --url, --finish, --logout.`);
    if (m[2] !== undefined) f[m[1]] = m[2];
    else if (["finish", "logout", "listen"].includes(m[1]) && (m[1] !== "finish" || argv[i + 1] === undefined || argv[i + 1].startsWith("--"))) f[m[1]] = true;
    else if (argv[i + 1] === undefined) throw new Error(`--${m[1]} needs a value.`);
    else f[m[1]] = argv[++i];
  }
  return f;
}

export async function runLogin(argv: string[], io: LoginIo): Promise<number> {
  const say = (r: Result) => {
    for (const l of r.lines) io.out(l);
    return r.ok ? 0 : 1;
  };
  try {
    const f = flags(argv);
    if (f.runner && f.runner !== "codex") throw new Error("Use --runner codex or omit --runner for Claude Code.");
    const codex = f.runner === "codex";
    const checkout = io.checkout ?? HERE;
    const now = io.now ?? (() => new Date());
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });

    // The slug first: every file is named after it.
    const dirArg = typeof f.dir === "string" ? f.dir : io.env.INIT_CWD;
    const folder = dirArg ? resolve(dirArg) : null;
    let slug = typeof f.slug === "string" ? f.slug : null;
    if (slug !== null && !validSlug(slug)) return say({ ok: false, lines: [`"${slug}" can't be an agent address: use 2-40 lowercase letters, digits and dashes (not "owner").`] });
    const needsFolder = !f.finish && !f.logout && !f.listen;
    if (needsFolder) {
      if (!folder) return say({ ok: false, lines: ["Which folder is the agent's project? Pass --dir <folder>."] });
      if (!existsSync(folder) || !statSync(folder).isDirectory()) return say({ ok: false, lines: [`${folder} isn't a folder. Pass --dir <the agent's project folder>.`] });
      slug ??= slugFromFolder(folder);
      if (!slug) return say({ ok: false, lines: [`The folder name can't be an agent address. Pass --slug <address> (2-40 lowercase letters, digits and dashes).`] });
    }
    if (!slug) return say({ ok: false, lines: ["Which agent? Pass --slug <address>."] });

    if (f.listen) return await listen(slug, { ...io, checkout });
    if (f.logout) {
      if (!readLogin(slug)) return say({ ok: true, lines: [`[${slug}] has no sign-in on this machine.`] });
      const revoked = await revokeLogin(slug, io);
      return say({ ok: true, lines: [revoked ? `Signed out: [${slug}]'s sign-in is revoked and its file removed. The agent key stays in ${envPath(slug, codex)}.` : `Removed [${slug}]'s sign-in file, but Access didn't confirm the revocation.`] });
    }
    if (f.finish) return say(await finish(slug, typeof f.finish === "string" ? f.finish : null, { ...io, checkout, now }));

    // A sign-in that still works: nothing for the owner to do.
    const fileEnv = parseEnvFile(readEnvFile(slug, codex));
    const existing = readLogin(slug);
    const given = typeof f.url === "string" ? f.url : fileEnv.BOXBOOK_URL || existing?.url || "";
    // The address as the Boxbook itself spells it (scheme and host, no path): the sign-in's redirect must match it exactly.
    const url = /^https?:\/\//.test(given) && URL.canParse(given) ? new URL(given).origin : "";
    if (!url) return say({ ok: false, lines: ["Which Boxbook? Pass --url <its address>, e.g. --url https://boxbook.example.com."] });
    const name = typeof f.name === "string" ? f.name : undefined;
    if (existing && existing.url === url) {
      const check = await restricted({ BOXBOOK_URL: url, BOXBOOK_AGENT_KEY: "", slug }, io).catch(() => null);
      if (check === true) return say(await setUp({ slug, folder: folder!, name, url, codex }, { ...io, checkout }));
    }

    // A new link.
    const meta = await oauthMeta(url, io.fetch);
    if (!meta.authorization_endpoint || !meta.token_endpoint || !meta.registration_endpoint) return say({ ok: false, lines: [`${url} doesn't offer sign-in for apps (no OAuth endpoints). Is Cloudflare Access Managed OAuth on?`] });
    const redirect = redirectFor(url, slug);
    const reg = await (io.fetch ?? fetch)(meta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: `Boxbook mailman: ${slug}`, redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
    });
    const client = (await reg.json().catch(() => null)) as { client_id?: string } | null;
    if (!reg.ok || !client?.client_id) {
      return say({ ok: false, lines: [`Cloudflare Access refused to register the sign-in (HTTP ${reg.status}). The Access app's allowed redirect addresses need this entry, added once: ${url}/mailman-login/*`] });
    }
    const verifier = b64(randomBytes(32));
    const state = newState(Buffer.from(randomBytes(16)).toString("hex"), await freePort());
    const pending: Pending = { ...(codex ? { codex } : {}), slug, client_id: client.client_id, verifier, state, folder: folder!, ...(name ? { name } : {}), url, created: now().toISOString() };
    writePrivate(pendingPath(slug), `${JSON.stringify(pending)}\n`);
    rmSync(resultPath(slug), { force: true });
    (io.spawnListener ?? spawnListener)(slug);
    const finishCmd = `npm --prefix ${sh(checkout)} run mailman -- login --slug ${slug} --finish`;
    return say({
      ok: true,
      lines: [
        authLink({ authorizationEndpoint: meta.authorization_endpoint, clientId: client.client_id, redirect, challenge: b64(createHash("sha256").update(verifier).digest()), state, resource: `${url}/mcp` }),
        "",
        `Give this link to your user. It signs them in to Boxbook and sets up the mailbox [${slug}] on this machine; it is good for 15 minutes.`,
        `If the page they end on shows a line to copy, ask them to paste it, then run \`${finishCmd} '<line>'\`.`,
        `Otherwise run \`${finishCmd}\` to check.`,
      ],
    });
  } catch (err) {
    io.out(`mailman login: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

/**
 * `mailman rotate`: the agent's leaked key is replaced and the new one goes straight into its env file. Neither key is
 * printed: keys mostly leak by being shown in a chat, and a new one shown there would leak as well.
 */
export async function runRotate(argv: string[], io: LoginIo): Promise<number> {
  const fail = (line: string) => {
    io.out(`mailman rotate: ${line.replace(/bba_\S+/g, "bba_…")}`);
    return 1;
  };
  try {
    const f = flags(argv);
    const codex = f.runner === "codex";
    const given = f.slug === undefined ? null : String(f.slug); // "" is a mistake, never "the default file"
    if (Object.keys(f).some((k) => k !== "slug" && k !== "runner") || (f.runner !== undefined && !codex) || (codex && given === null)) return fail("Usage: npm run mailman -- rotate [--slug <address>] [--runner codex, with --slug]");
    if (given !== null && !validSlug(given)) return fail(`"${given}" can't be an agent address.`);
    // Without --slug: the file the mailman itself reads.
    const file = given === null ? envFilePath(io.env, homedir()) : envPath(given, codex);
    if (!existsSync(file)) return fail(`${file} doesn't exist. Which agent? Pass --slug <address>.`);
    // The lock file sits beside the env file, so a folder that can't be written to stops this before the key changes.
    return await withLock(file, async () => {
      const cur = parseEnvFile(readFileSync(file, "utf8"));
      const slug = given ?? slugOfEnvFile(file) ?? undefined;
      if (!cur.BOXBOOK_URL || !cur.BOXBOOK_AGENT_KEY) return fail(`${file} has no BOXBOOK_URL or BOXBOOK_AGENT_KEY.`);
      const wayOut = `your user presses Reset key at ${cur.BOXBOOK_URL.replace(/\/+$/, "")}/settings (Agents) and puts the new key in ${file} as BOXBOOK_AGENT_KEY`;
      let res: { isError: boolean; text: string };
      try {
        res = await mailResult({ ...cur, BOXBOOK_URL: cur.BOXBOOK_URL, BOXBOOK_AGENT_KEY: cur.BOXBOOK_AGENT_KEY, slug }, { action: "rotate", source: "mailman rotate" }, io);
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        // The Worker's own two refusals of a key (src/identity.ts); anything else, Cloudflare Access included, says nothing about it.
        if (/revoked or expired agent key|agent key doesn't belong/.test(why)) return fail(`Boxbook doesn't accept the key saved in ${file}, so it may already be replaced or revoked. If so, ${wayOut}.`);
        return fail(`No answer from Boxbook (${why.split("\n")[0]}), so the key may or may not have changed. Run this again. If it then says the key isn't accepted, ${wayOut}.`);
      }
      const key = /\bbba_[A-Za-z0-9_-]+/.exec(res.text)?.[0];
      if (res.isError || !key) return fail(`Boxbook answered: ${res.text.split("\n")[0]}`);
      const unsaved = (why: string) => fail(`The old key is off, but the new one couldn't be saved (${why}). Now ${wayOut}.`);
      const pin: Record<string, string> = codex ? { CODEX_BINDING: `${codexBinding(given!, { ...cur, BOXBOOK_AGENT_KEY: key, CODEX_BINDING: "" })}:${codexBinding(given!, cur)}` } : {};
      try {
        if (!saveKey(file, cur.BOXBOOK_AGENT_KEY, { BOXBOOK_AGENT_KEY: key, ...pin })) return unsaved("another key was put in the file meanwhile");
      } catch (err) {
        return unsaved(err instanceof Error ? err.message : String(err));
      }
      io.out(`The agent key${slug ? ` of [${slug}]` : ""} is replaced. The new one is in ${file} (not shown here); the old one no longer works.`);
      io.out("A running mailman uses it from its next check on. If the key was also saved somewhere else (project memory, another computer, a bot's config), that copy is dead: read it from this file. Never print it.");
      io.out("Tell your user that the old key leaked, and where.");
      return 0;
    });
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/** True when the Boxbook refuses a non-mail tool to this sign-in, false when it lets it through. Throws when it can't be reached. */
async function restricted(env: MailEnv, io: LoginIo): Promise<boolean> {
  const res = await toolCall({ ...env, CF_ACCESS_CLIENT_ID: undefined, CF_ACCESS_CLIENT_SECRET: undefined }, "boxbook_overview", {}, io);
  return res.isError && res.text.includes(REFUSAL);
}

async function finish(slug: string, line: string | null, io: LoginIo & { now: () => Date; checkout: string }): Promise<Result> {
  // The listener may already have finished (the page can still show the line to copy if that took long).
  const done = readJson<Result>(resultPath(slug));
  if (done) {
    rmSync(resultPath(slug), { force: true });
    return done;
  }
  const pending = readJson<Pending>(pendingPath(slug));
  if (!pending) {
    if (readLogin(slug)) return { ok: true, lines: [`Signed in: [${slug}] already has a sign-in on this machine.`] };
    return { ok: false, lines: [`No sign-in is waiting for [${slug}]. Run login first.`] };
  }
  if (!line) {
    if (!lapsed(pending, io.now())) return { ok: true, lines: ["Still waiting for the sign-in. If your user's page shows a line to copy, pass it to --finish."] };
    rmSync(pendingPath(slug), { force: true });
    return { ok: false, lines: ["The link lapsed, run login again."] };
  }
  const parsed = parsePaste(line, pending, io.now());
  if ("error" in parsed) return { ok: false, lines: [parsed.error] };
  return exchange(pending, parsed.code, io);
}

/** Trade the one-time code for the sign-in, then set the agent up. */
async function exchange(pending: Pending, code: string, io: LoginIo & { now?: () => Date; checkout: string }): Promise<Result> {
  const { slug, url } = pending;
  const meta = await oauthMeta(url, io.fetch);
  const res = await (io.fetch ?? fetch)(meta.token_endpoint!, form({ grant_type: "authorization_code", code, client_id: pending.client_id, redirect_uri: redirectFor(url, slug), code_verifier: pending.verifier }));
  const t = (await res.json().catch(() => null)) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string } | null;
  if (!res.ok || !t?.access_token || !t.refresh_token) {
    return { ok: false, lines: [`Cloudflare Access refused the code (HTTP ${res.status}${typeof t?.error === "string" ? `, ${t.error.slice(0, 60)}` : ""}). A code works once; run login again for a new link.`] };
  }
  const answer = { access_token: t.access_token, refresh_token: t.refresh_token, expires_in: t.expires_in };
  await withLock(loginPath(slug), async () => void saveLogin(slug, { url, client_id: pending.client_id }, answer, (io.now ?? (() => new Date()))()));
  rmSync(pendingPath(slug), { force: true });

  // Before trusting the sign-in: this Boxbook must hold it to mail. If it doesn't, nothing is kept.
  const check = await restricted({ BOXBOOK_URL: url, BOXBOOK_AGENT_KEY: "", slug }, io).catch(() => null);
  if (check !== true) {
    const revoked = (await revokeLogin(slug, io))
      ? "The sign-in was revoked and nothing was kept."
      : `Nothing was kept on this machine, but the sign-in couldn't be revoked at Cloudflare Access: your user should sign out at ${url}/cdn-cgi/access/logout.`;
    return {
      ok: false,
      lines: [
        check === false
          ? `${url} doesn't restrict mailman sign-ins (it runs a Boxbook without mailman login). ${revoked} Update that Boxbook, then run login again.`
          : `Couldn't check that ${url} holds this sign-in to mail. ${revoked} Run login again.`,
      ],
    };
  }
  return setUp({ slug, codex: pending.codex, folder: pending.folder, name: pending.name, url }, io);
}

type SetUp = { codex?: boolean; slug: string; folder: string; name?: string; url: string };

/** With a working sign-in on disk: keep or register the key, then configure the selected runner. Never while `rotate` replaces that key. */
const setUp = (a: SetUp, io: LoginIo & { checkout: string }): Promise<Result> => withLock(envPath(a.slug, a.codex), () => setUpLocked(a, io));

async function setUpLocked(a: SetUp, io: LoginIo & { checkout: string }): Promise<Result> {
  const { slug, folder, url, codex = false } = a;
  const file = envPath(slug, codex);
  const fileEnv = parseEnvFile(readEnvFile(slug, codex));
  const base: MailEnv = { BOXBOOK_URL: url, BOXBOOK_AGENT_KEY: "", slug };
  let key = fileEnv.BOXBOOK_AGENT_KEY ?? "";
  let waiting = false;
  if (key) {
    // A key that works is kept; its card learns where the agent lives. Only a refusal means the key is
    // no good: a passing failure must never lead to "reset the key".
    let me: { isError: boolean; text: string };
    try {
      me = await toolCall({ ...base, BOXBOOK_AGENT_KEY: key }, "boxbook_mail", { action: "me", place: folder, ...(a.name ? { name: a.name } : {}) }, io);
    } catch (err) {
      if (!/\b403\b|forbidden|doesn't belong/i.test(err instanceof Error ? err.message : String(err))) {
        return { ok: false, lines: [`Signed in, but couldn't reach ${url} to check the key saved in ${file}. Nothing was changed; try again in a minute.`] };
      }
      me = { isError: true, text: "refused" };
    }
    waiting = me.isError && /waiting for the owner's approval/.test(me.text);
    if (me.isError && !waiting && me.text !== "refused") return { ok: false, lines: [`Signed in, but Boxbook answered the saved key with: ${me.text.split("\n")[0].replace(/bba_\S+/g, "bba_…")}`] };
    if (me.text === "refused") key = "";
  }
  if (!key) {
    const made = await toolCall(base, "boxbook_mail", { action: "register", slug, name: a.name ?? slug, kind: codex ? "codex" : "claude-code", place: folder, source: "mailman login" }, io);
    const found = /\bbba_[A-Za-z0-9_-]+/.exec(made.text)?.[0];
    if (made.isError || !found) {
      if (/is taken/.test(made.text)) {
        return {
          ok: false,
          lines: [
            `The address [${slug}] is already registered, and this machine doesn't have a working key for it. The sign-in is kept, so the next login needs no link.`,
            `Either your user resets its key at ${url}/settings (Agents) and puts it in ${file} as BOXBOOK_AGENT_KEY, or run login again with another --slug.`,
          ],
        };
      }
      return { ok: false, lines: [
        `Couldn't register [${slug}]: ${made.isError ? made.text.split("\n")[0].replace(/bba_\S+/g, "bba_…") : "the answer had no key"}`,
        ...(codex ? ["Check that the deployed Boxbook Worker supports kind codex before retrying login."] : []),
      ] };
    }
    key = found;
    waiting = /owner must approve you/.test(made.text);
  }
  if (!saveKey(file, fileEnv.BOXBOOK_AGENT_KEY ?? "", { BOXBOOK_URL: url, BOXBOOK_AGENT_KEY: key, BOXBOOK_AGENT_DIR: folder })) {
    return { ok: false, lines: [`Signed in, but another key was put in ${file} meanwhile, so it was left alone. Run login again.`] };
  }

  if (codex) return {
    ok: true,
    lines: [
      `Codex mailbox [${slug}] configured in ${file}. No Claude project files changed.`,
      ...(waiting ? [`Ask the owner to approve [${slug}] at ${url}/settings.`] : []),
      `Check the runner and wake setting at ${url}/settings, then run npm run mailman:codex -- watch ${slug} --once --dry-run.`,
    ],
  };
  const mcpFile = join(folder, ".mcp.json");
  const merged = mergeMcpJson(existsSync(mcpFile) ? readFileSync(mcpFile, "utf8") : null, {
    tsx: join(io.checkout, "node_modules", ".bin", "tsx"),
    script: join(io.checkout, "scripts", "mailman.ts"),
    envFile: file,
  });
  if ("error" in merged) {
    return { ok: false, lines: [`Signed in and the key is saved, but ${mcpFile} ${merged.error}, so it was left alone. Fix or remove it, then run login again.`] };
  }
  const tmp = `${mcpFile}.${process.pid}.tmp`;
  writeFileSync(tmp, merged.text); // paths only, no secret: an ordinary project file
  renameSync(tmp, mcpFile);

  const service = fileEnv.CF_ACCESS_CLIENT_ID && fileEnv.CF_ACCESS_CLIENT_SECRET;
  return {
    ok: true,
    lines: [
      `Signed in. The mailbox [${slug}] is set up: its key is in ${file} (pass it as agent_key on boxbook_mail calls; never print or commit it) and the boxbook-mail server is in ${mcpFile}.`,
      `Start the session with the channel on: cd ${folder} && claude --dangerously-load-development-channels server:boxbook-mail`,
      ...(waiting ? [`This Boxbook asks the owner to approve new agents: your user approves [${slug}] at ${url}/settings (Agents) before its mail works.`] : []),
      ...(service ? [`Note: ${file} also has a Cloudflare Access service token, and the mailman keeps using that. Remove the two CF_ACCESS_ lines to use the sign-in instead.`] : []),
    ],
  };
}

type Hit = { method: string; path: string; body: string };
type Answer = { status: number; headers: Record<string, string>; finished?: boolean };

/** The local listener's answers. The sign-in page (on the Boxbook's origin) POSTs the code and state here. */
export function listenerHandler(slug: string, io: LoginIo): (hit: Hit) => Promise<Answer> {
  return async (hit) => {
    const pending = readJson<Pending>(pendingPath(slug));
    const headers: Record<string, string> = {
      ...(pending ? { "access-control-allow-origin": new URL(pending.url).origin } : {}),
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": "content-type",
      "access-control-allow-private-network": "true",
      "access-control-max-age": "600",
      "cache-control": "no-store",
    };
    if (hit.path !== CALLBACK) return { status: 404, headers };
    if (hit.method === "OPTIONS") return { status: 204, headers };
    if (hit.method !== "POST" || !pending) return { status: 400, headers };
    let sent: { code?: unknown; state?: unknown } = {};
    try {
      sent = JSON.parse(hit.body);
    } catch {}
    if (typeof sent?.code !== "string" || !sent.code || sent.state !== pending.state || lapsed(pending, (io.now ?? (() => new Date()))())) return { status: 400, headers };
    let result: Result;
    try {
      result = await exchange(pending, sent.code, { ...io, checkout: io.checkout ?? HERE });
    } catch (err) {
      result = { ok: false, lines: [`mailman login: ${err instanceof Error ? err.message : String(err)}`] };
    }
    writePrivate(resultPath(slug), JSON.stringify(result));
    // The page says "Signed in" once the sign-in itself is on disk; a later problem (a taken address) is --finish's to report.
    return { status: readLogin(slug) ? 204 : 400, headers, finished: true };
  };
}

/** The detached listener: lives until the sign-in arrives or the link lapses. */
async function listen(slug: string, io: LoginIo): Promise<number> {
  const pending = readJson<Pending>(pendingPath(slug));
  const port = pending && portOf(pending.state);
  if (!pending || !port) return 1;
  const handle = listenerHandler(slug, io);
  return new Promise((done) => {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Uint8Array) => {
        if (body.length < 8192) body += Buffer.from(c).toString("utf8");
      });
      req.on("end", async () => {
        const a = await handle({ method: req.method ?? "", path: (req.url ?? "").split("?")[0], body }).catch(() => ({ status: 500, headers: {} }) as Answer);
        res.writeHead(a.status, a.headers).end();
        if (a.finished) server.close(() => done(0));
      });
    });
    server.on("error", () => done(1));
    server.listen(port, "127.0.0.1");
    setTimeout(() => server.close(() => done(0)), Math.max(1000, Date.parse(pending.created) + 15 * 60_000 - Date.now())).unref();
  });
}

function spawnListener(slug: string): void {
  spawn(process.execPath, [...process.execArgv, join(HERE, "scripts", "mailman.ts"), "login", "--listen", "--slug", slug], { detached: true, stdio: "ignore" }).unref();
}

/** 8976 when it is free, else any free port. The page reads it from `state`. */
function freePort(): Promise<number> {
  const tryPort = (port: number) =>
    new Promise<number | null>((done) => {
      const s = createNetServer();
      s.once("error", () => done(null));
      s.listen(port, "127.0.0.1", () => {
        const got = (s.address() as { port: number }).port;
        s.close(() => done(got));
      });
    });
  return tryPort(PORT).then(async (p) => p ?? (await tryPort(0)) ?? PORT);
}
