/**
 * The one owner of an agent's sign-in file (~/.config/boxbook/mailman-<slug>.login.json, written by
 * `mailman login`). Access replaces the refresh token on every refresh, and the agent's mailman and
 * the waker may both be running, so a refresh happens under a lock file and the answer is written to
 * disk before anyone uses it. Nothing here prints or throws a token.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Login, needsRefresh, refreshOutcome } from "../src/mailman-login";

/** Thrown when Access says the sign-in is over (or there is none): the owner signs in again. */
export class SignInEnded extends Error {
  constructor() {
    super("Boxbook sign-in ended");
    this.name = "SignInEnded";
  }
}

type Net = { fetch?: typeof fetch; now?: () => Date };
type TokenAnswer = { access_token: string; refresh_token?: string; expires_in?: number };

export const configDir = (): string => process.env.BOXBOOK_CONFIG_DIR || join(homedir(), ".config", "boxbook");
export const envPath = (slug: string, codex = false) => join(configDir(), `${codex ? "codex" : "mailman"}-${slug}.env`);
export const loginPath = (slug: string): string => join(configDir(), `mailman-${slug}.login.json`);

/** Mode 600, written to a temp file beside it and renamed, so a reader never sees half a file. */
export function writePrivate(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true }); // it may hold a working key
    throw err;
  }
}

export function readLogin(slug: string): Login | null {
  try {
    const l = JSON.parse(readFileSync(loginPath(slug), "utf8")) as Login;
    return l && typeof l.url === "string" && typeof l.client_id === "string" && typeof l.access_token === "string" && typeof l.refresh_token === "string" ? l : null;
  } catch {
    return null;
  }
}

/** Write a token answer to the sign-in file; a refresh that sends no new refresh token keeps the old one. */
export function saveLogin(slug: string, base: { url: string; client_id: string; refresh_token?: string }, t: TokenAnswer, now: Date): Login {
  const login: Login = {
    url: base.url.replace(/\/+$/, ""),
    client_id: base.client_id,
    access_token: t.access_token,
    refresh_token: t.refresh_token || base.refresh_token || "",
    expires_at: new Date(now.getTime() + (Number(t.expires_in) > 0 ? Number(t.expires_in) : 900) * 1000).toISOString(),
  };
  writePrivate(loginPath(slug), `${JSON.stringify(login, null, 2)}\n`);
  return login;
}

export type OAuthMeta = { authorization_endpoint?: string; token_endpoint?: string; registration_endpoint?: string; revocation_endpoint?: string };

/** The Boxbook's OAuth endpoints (served by Cloudflare Access in front of it). */
export async function oauthMeta(url: string, fetch_: typeof fetch = fetch): Promise<OAuthMeta> {
  const res = await fetch_(`${url.replace(/\/+$/, "")}/.well-known/oauth-authorization-server`, { signal: AbortSignal.timeout(NET_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`no OAuth metadata at ${url} (HTTP ${res.status})`);
  return (await res.json()) as OAuthMeta;
}

/** No call to Access may outlive the lock (LOCK_STALE_MS). */
const NET_TIMEOUT_MS = 10_000;
export const form = (o: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString(), signal: AbortSignal.timeout(NET_TIMEOUT_MS) });

const LOCK_STALE_MS = 30_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Run `fn` holding a file's lock: the sign-in file's (also taken by a new sign-in and by logout, so a refresh in flight
 * can't undo them), or an agent's env file's (login and rotate). A lock older than LOCK_STALE_MS can be taken over.
 */
export async function withLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  const mine = `${process.pid}.${Buffer.from(randomBytes(8)).toString("hex")}`;
  const holder = () => {
    try {
      return readFileSync(lock, "utf8");
    } catch {
      return null;
    }
  };
  for (let waited = 0; ; waited += 100) {
    try {
      writeFileSync(lock, mine, { flag: "wx", mode: 0o600 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let age = LOCK_STALE_MS + 1;
      const seen = holder();
      try {
        age = Date.now() - statSync(lock).mtimeMs;
      } catch {}
      // Its holder died. Remove it only if it is still the lock we judged stale (another waiter may have just taken over).
      if (age > LOCK_STALE_MS) {
        if (holder() === seen) rmSync(lock, { force: true });
      } else if (waited > LOCK_STALE_MS + 5000) throw new Error(`${path} is in use by another process. Try again in a minute.`);
      else await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    if (holder() === mine) rmSync(lock, { force: true }); // never someone else's
  }
}

/**
 * The access token to send, refreshed first when it is about to expire. Throws SignInEnded when the
 * owner has to sign in again; any other error is passing (the network, Access down) and the file is
 * left as it was for the next try.
 */
export async function accessToken(slug: string, o: Net = {}): Promise<string> {
  const now = o.now ?? (() => new Date());
  const first = readLogin(slug);
  if (!first) throw new SignInEnded();
  if (!needsRefresh(first, now())) return first.access_token;
  return withLock(loginPath(slug), async () => {
    const login = readLogin(slug); // someone else may have refreshed while we waited
    if (!login) throw new SignInEnded();
    if (!needsRefresh(login, now())) return login.access_token;
    for (let attempt = 0; attempt < 2; attempt++) {
      let status: number | null = null;
      let body: unknown = null;
      try {
        const endpoint = (await oauthMeta(login.url, o.fetch)).token_endpoint;
        if (!endpoint) throw new Error("no token endpoint");
        const res = await (o.fetch ?? fetch)(endpoint, form({ grant_type: "refresh_token", refresh_token: login.refresh_token, client_id: login.client_id }));
        status = res.status;
        body = await res.json().catch(() => null);
      } catch {}
      const outcome = refreshOutcome(status, body);
      if (outcome === "ended") throw new SignInEnded();
      if (outcome === "ok") return saveLogin(slug, login, body as TokenAnswer, now()).access_token;
    }
    throw new Error("couldn't refresh the Boxbook sign-in (network or Cloudflare Access). Will try again.");
  });
}

/** Revoke the sign-in at Access (the refresh token; that ends the access token too) and delete the file. True when Access confirmed. */
export async function revokeLogin(slug: string, o: Net = {}): Promise<boolean> {
  return withLock(loginPath(slug), async () => {
    const login = readLogin(slug);
    let revoked = false;
    if (login) {
      try {
        const endpoint = (await oauthMeta(login.url, o.fetch)).revocation_endpoint;
        if (endpoint) revoked = (await (o.fetch ?? fetch)(endpoint, form({ token: login.refresh_token, client_id: login.client_id }))).ok;
      } catch {}
    }
    if (existsSync(loginPath(slug))) rmSync(loginPath(slug), { force: true });
    return revoked;
  });
}
