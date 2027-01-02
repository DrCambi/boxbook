/**
 * /messages: the owner's mailbox as a page. Read what agents sent, answer, and start a conversation with one of
 * them. It shows what `boxbook_mail` shows a person and sends through the same `sendMail`, so the two can't differ.
 *
 * Every app connected to Boxbook signs in as the owner's email, so the page takes only a browser's own sign-in: what
 * is written here ("via Boxbook website") came from a browser signed in as them. Forms are protected like those at /settings.
 * `?show=all` adds the chats agents have among themselves, to read only: opening one changes nothing in it.
 */
import { isOnline, OFFLINE_AFTER_MS, mailStatus, mailboxOf, statusLine, viaSegment } from "./agents";
import { UserError } from "./db";
import type { Env, ToolContext } from "./env";
import type { Caller } from "./identity";
import { mailSentOf } from "./mcp";
import { crossSite, csrfToken, esc, html, isPerson } from "./settings";
import { type MailRow, Store, type ThreadRow, type WaitingWebhook } from "./store";
import { hashToken } from "./tokens";
import { CHAT_NAME } from "./tools/history";
import { holderOf, sendMail } from "./tools/mail";
import { postWake } from "./wake";

const THREADS_MAX = 50;
const ALL_MAX = 200; // with the agents' own chats
const TEXT_MAX = 20_000; // boxbook_mail's own limit for a body
const WEBSITE = "Boxbook website";

const AT = "/messages";
const NAME_MAX = 60;

const STYLE = `<style>
:root{--mine:#0b65d8;--other:#ececf0;--soft:#f5f5f7}@media(prefers-color-scheme:dark){:root{--other:#2c2c30;--soft:#2c2c30}}
body{margin:0 auto;padding:0 max(1rem,env(safe-area-inset-right)) 0 max(1rem,env(safe-area-inset-left));min-height:100dvh;display:flex;flex-direction:column}
#live{flex:1}h1{font-size:1.05rem;line-height:1.3;margin:0}a{color:inherit;text-decoration:none}.one{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
header{position:sticky;top:0;z-index:2;background:var(--bg);border-bottom:1px solid var(--line);padding:env(safe-area-inset-top) 0 0;min-height:3.5rem;display:flex;align-items:center;gap:.25rem}
header.big{border:0}header.big h1{flex:1;font-size:1.9rem;letter-spacing:-.02em}
.tap{display:flex;align-items:center;justify-content:center;min-width:2.75rem;height:2.75rem;color:var(--mine);font-size:1.05rem}.back{font-size:2.2rem;margin-left:-.75rem;padding-bottom:.3rem;box-sizing:border-box}
@media(prefers-color-scheme:dark){.tap{color:#5aa2ff}}.round{background:var(--mine);color:#fff;border-radius:50%;font-size:1.6rem;margin-left:.5rem;padding-bottom:.15rem;box-sizing:border-box}
.face{flex:none;width:2.9rem;height:2.9rem;position:relative;display:block}.face b{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;border-radius:50%;color:#fff;font-size:1rem;font-weight:600;letter-spacing:.02em}
.face.two b{width:68%;height:68%;font-size:.72rem;box-shadow:0 0 0 2px var(--bg)}.face.two b:first-child{inset:0 auto auto 0}.face.two b:last-child{inset:auto 0 0 auto}.face.sm{width:2.3rem;height:2.3rem}.face.sm b{font-size:.8rem}.face.sm.two b{font-size:.58rem}
.tabs{display:flex;gap:.25rem;background:var(--soft);border-radius:.8rem;padding:.2rem;margin:.25rem 0 .5rem}.tabs a{flex:1;text-align:center;line-height:2.4rem;border-radius:.65rem}.tabs [aria-current]{background:var(--bg);font-weight:600;box-shadow:0 1px 3px #0003}
.ask{background:var(--soft);border-radius:.8rem;padding:.75rem 1rem;margin:.25rem 0 .75rem}.ask p{margin:0 0 .5rem}.ask button{margin:0;min-height:2.75rem;border-radius:.8rem}.ask .yes{background:var(--mine);color:#fff}
.find{margin:.25rem 0 .5rem}input.find,input.name{box-sizing:border-box;width:100%;font:inherit;color:inherit;background:var(--soft);border:1px solid transparent;border-radius:.8rem;padding:.55rem .9rem}
.chat{display:flex;gap:.8rem;align-items:center;padding:.65rem 0}.chat>div{flex:1;min-width:0;border-bottom:1px solid var(--line);padding-bottom:.7rem;margin-bottom:-.7rem}.chat p{margin:0;display:flex;gap:.5rem;align-items:baseline}.chat p>:first-child{flex:1}
.activity{display:block;font-size:.8rem;color:var(--muted);line-height:1.45;overflow-wrap:anywhere}
.activity:before{content:"";display:inline-block;width:.5rem;height:.5rem;border-radius:50%;background:currentColor;margin-right:.38rem;vertical-align:.05rem}
.activity.online:before{background:#16a34a}.member{padding:.4rem 0;overflow-wrap:anywhere}.member+.member{border-top:1px solid var(--line)}
.who{font-weight:600}.badge{background:var(--mine);color:#fff;border-radius:1rem;min-width:.55rem;text-align:center;padding:0 .42rem;font-size:.8rem;line-height:1.35rem}
details.info{flex:1;min-width:0}details.info>summary{display:flex;gap:.6rem;align-items:center;cursor:pointer;list-style:none;min-height:3.25rem}summary::-webkit-details-marker{display:none}.info>summary>div{flex:1;min-width:0}
.panel{position:absolute;left:0;right:0;top:100%;background:var(--bg);border-bottom:1px solid var(--line);box-shadow:0 1rem 1.5rem #0003;padding:.75rem 0 1rem;max-height:65dvh;overflow:auto}.panel h2{font-size:.9rem;margin:1rem 0 .25rem;border:0;padding:0;color:var(--muted);font-weight:600}
.panel .set{display:flex;gap:.5rem}.panel button{margin:0;border-radius:.8rem;background:var(--soft);color:inherit}
label.check{gap:.75rem;margin:0;padding:.35rem 0;min-height:2.75rem;box-sizing:border-box;cursor:pointer}label.check>span:nth-child(2){flex:1;min-width:0}label.check input{width:1.35rem;height:1.35rem;margin:0 .25rem 0 0;accent-color:var(--mine)}
.day{text-align:center;color:var(--muted);font-size:.8rem;margin:1.1rem 0 .4rem}.msg{max-width:84%;width:fit-content;margin:.15rem 0}.mine{margin-left:auto}.from{color:var(--muted);font-size:.8rem;margin:.75rem 0 .15rem .85rem}
.text{width:fit-content;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--other);border-radius:1.2rem;padding:.5rem .9rem}.mine .text{margin-left:auto;background:var(--mine);color:#fff}
.last .text{border-bottom-left-radius:.35rem}.mine.last .text{border-radius:1.2rem 1.2rem .35rem 1.2rem}
.state{color:var(--muted);font-size:.8rem;text-align:right;margin:.15rem .4rem .5rem}.state summary,.goes summary{cursor:pointer;list-style:none}.goes{color:var(--muted);font-size:.8rem;text-align:center;margin:1rem 0 .5rem}.goes p,.state p{margin:0}
form.write{position:sticky;bottom:0;z-index:1;background:var(--bg);padding:.5rem 0 max(.6rem,env(safe-area-inset-bottom))}.keys form.write{padding-bottom:.6rem}
.send{display:flex;gap:.5rem;align-items:end}.send button{flex:none;margin:0;width:2.6rem;height:2.6rem;padding:0;border:0;border-radius:50%;background:var(--mine);color:#fff;font-size:1.35rem;line-height:1}
textarea{flex:1;min-width:0;box-sizing:border-box;font:inherit;color:inherit;background:var(--soft);padding:.5rem 1rem;border:1px solid var(--line);border-radius:1.3rem;resize:none;field-sizing:content;min-height:2.6rem;max-height:40dvh}
#joining{margin:0 0 .4rem;font-size:.9rem;font-weight:600}#joining:empty{display:none}:focus-visible{outline:2px solid var(--mine);outline-offset:2px}
@supports not (field-sizing:content){textarea{min-height:4.5rem}}[hidden]{display:none!important}
</style>`;

/**
 * While the page is visible, every 5 seconds in a chat and 15 elsewhere: swap in what's new (never the text being
 * typed, nor an open panel) and a fresh form token. A chat opens at its end and stays there, also when the phone's
 * keyboard opens, until you scroll up. Naming a chat goes in the background, so it doesn't cost you a typed message.
 */
const SCRIPT = `
const $ = (s, from = document) => from.querySelector(s), all = (s) => [...document.querySelectorAll(s)];
const chat = /\\/msg_/.test(location.pathname), page = document.documentElement, view = window.visualViewport;
const atEnd = () => page.scrollHeight - (view ? view.pageTop + view.height : scrollY + innerHeight) < 80;
const toEnd = () => scrollTo(0, page.scrollHeight);
let busy = false, seen = $("#live").innerHTML, following = chat;
const show = (id) => { for (const x of ["offline", "expired"]) $("#" + x).hidden = x !== id; };
const find = () => { const q = ($("input.find")?.value ?? "").trim().toLowerCase(); for (const x of all(".chat, .pick label")) x.hidden = !x.textContent.toLowerCase().includes(q); };
const refresh = async () => {
  if (document.hidden || busy) return;
  busy = true;
  try {
    const res = await fetch(location.pathname + location.search, { redirect: "manual" });
    if (res.type === "opaqueredirect") return show("expired"); // the sign-in page, not this one
    if (!res.ok) throw new Error();
    const next = new DOMParser().parseFromString(await res.text(), "text/html"), now = $("#live", next);
    if (!now) throw new Error(); // some other page
    if (now.innerHTML !== seen) { // compared with what came last, so opened details and selected text stay
      seen = now.innerHTML;
      const stay = chat && atEnd();
      $("#live").replaceWith(now);
      find();
      if (stay) toEnd();
    }
    for (const x of ["h1", "#people"]) if ($(x) && $(x, next)) $(x).textContent = $(x, next).textContent;
    // Refresh activity outside #live without replacing the open panel, draft or checked recipients.
    for (const x of all("[data-refresh]")) {
      const fresh = next.getElementById(x.id);
      if (fresh && fresh.outerHTML !== x.outerHTML) x.replaceWith(fresh);
      if (!fresh && x.id.startsWith("pick-")) x.textContent = "Agent changed. Reload to refresh.";
    }
    for (const x of all("[name=csrf]")) x.value = $("[name=csrf]", next)?.value ?? x.value;
    show("");
  } catch {
    show("offline");
  } finally {
    busy = false;
  }
};
// No room for the home bar while the keyboard covers it. Not by focus: Send would move away under your finger.
view?.addEventListener("resize", () => page.classList.toggle("keys", innerHeight - view.height > 150));
setInterval(refresh, chat ? 5000 : 15000);
document.addEventListener("visibilitychange", refresh);
if (chat) {
  history.scrollRestoration = "manual";
  toEnd();
  addEventListener("scroll", () => { following = atEnd(); }, { passive: true });
  view?.addEventListener("resize", () => following && toEnd());
}
$("input.find")?.addEventListener("input", find);
document.addEventListener("change", (e) => {
  if (e.target.name !== "to" || !$("#joining")) return;
  const names = all("[name=to]:checked").map((x) => x.value.split("@")[0]);
  $("#joining").textContent = names.length ? (chat ? "Adding " : "To ") + names.join(", ") : "";
});
$("form.set")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const res = await fetch(location.pathname, { method: "POST", body: new URLSearchParams(new FormData(e.target)) });
    if (!res.ok) throw new Error();
    $("details.info").open = false;
    await refresh();
  } catch { show("offline"); }
});
$("textarea")?.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing || !matchMedia("(pointer: fine)").matches) return;
  e.preventDefault();
  if ($("button", e.target.form)) e.target.form.requestSubmit(); // no button: nobody to send it to
});
`;

const HUES = ["#9a3412", "#854d0e", "#166534", "#0f766e", "#1d4ed8", "#6d28d9", "#a21caf", "#be123c"];
/** One circle, or two for a group: the last word's first letters, on a colour that stays the same for an address. */
const face = (slugs: string[], small = false) => {
  const one = (s: string) => `<b style="background:${HUES[[...s].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % HUES.length]}">${esc((s.split("-").pop() || s).slice(0, 2).toUpperCase())}</b>`;
  return `<span class="face${slugs.length > 1 ? " two" : ""}${small ? " sm" : ""}" aria-hidden="true">${slugs.slice(0, 2).map(one).join("") || one("?")}</span>`;
};
const time = (iso: string, timeZone: string) => new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(new Date(iso));
/** "Today", "Yesterday" or "Mon, Dec 28". */
const day = (iso: string, timeZone: string, now: Date) => {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short", month: "short", day: "numeric" });
  const d = f.format(new Date(iso));
  return d === f.format(now) ? "Today" : d === f.format(new Date(now.getTime() - 86_400_000)) ? "Yesterday" : d;
};
/** A group goes by its subject, a chat with one agent by the agent, unless the owner named it. */
const titleOf = (name: string | undefined, others: string[], subject: string) => name || (others.length > 1 ? subject : others[0]) || subject;

export async function handleMessages(request: Request, env: Env, caller: Caller, exec?: ExecutionContext, send: typeof fetch = fetch): Promise<Response> {
  if (!isPerson(caller)) return new Response("Messages are for people signed in with a browser. An app or an agent uses boxbook_mail.", { status: 403 });
  if (!env.SECRETS_KEY) return new Response("This Boxbook has no SECRETS_KEY set, so messages can't be sent from here. Ask whoever runs it.", { status: 503 });
  if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  const { user: email, workspace } = caller;
  const now = () => new Date();
  const store = new Store(env.DB, workspace.slug, { user: email, client: WEBSITE, now });
  const url = new URL(request.url);
  const place = url.pathname.slice(AT.length + 1); // "" is the list, "new" a new chat, else a thread
  const id = place === "new" ? "" : place;
  const form = request.method === "POST" ? await request.formData() : null;
  if (!place && form && !form.has("approve") && !form.has("decline")) return new Response("Method not allowed", { status: 405, headers: { allow: "GET" } });
  if (form && (await crossSite(request, env, email, form))) return new Response("This form expired or came from another site. Go back, copy your text, and reload the page.", { status: 403 });

  const all = url.searchParams.get("show") === "all", show = all ? "?show=all" : ""; // links keep the view you are in
  const rows = id ? await store.thread(id, "owner", all) : [];
  // The newest message the owner sent or got: what a reply answers. Without one, this isn't
  // the owner's conversation: only the All view shows it, and nothing can be posted to it.
  const last = rows.findLast((r) => r.to_agent === "owner" || mailboxOf(r.from_agent) === "owner");
  const newest = last ?? (all && !form ? rows.at(-1) : undefined);
  if (id && !newest) return html(`<h1>Not found</h1><p>There is no such conversation in your messages. <a href="${AT}">All chats</a></p>`, 404, "Messages");

  const field = (n: string) => String(form?.get(n) ?? "").replace(/\r\n?/g, "\n").trim();
  // Who the page said it goes to, as holderOf() keys. In a new chat that's everyone ticked (`to`). In a chat, `audience`
  // is everyone a reply goes to and `to` only who was ticked to join, so someone who has left since is a mismatch in
  // sendMail(), never an addition.
  const ticked = (form?.getAll("to") ?? []).map(String).filter(Boolean);
  const shown = [...new Set([...field("audience").split(",").filter(Boolean), ...ticked])];
  if (last && form?.has("name")) {
    // One line, however it was typed. The `settings` mark keeps undo away from it: it is the person's own, made on the website.
    const name = [...field("name").replace(/\s+/g, " ")].slice(0, NAME_MAX).join("").trim();
    await store.batch([store.nameChat(id, name), store.audit("update", "mail", id, { settings: CHAT_NAME, before: (await store.chatNames())[id] ?? "", after: name })]);
    return new Response(null, { status: 303, headers: { location: `${AT}/${id}${show}` } });
  }
  const draft = { to: form ? ticked.map((k) => k.split("@")[0]) : id ? [] : url.searchParams.getAll("to"), text: field("text"), error: "" };
  if (form && place) {
    try {
      if (!id && !draft.to.length) throw new UserError("Pick who it goes to.");
      if (!draft.text) throw new UserError("Write a message first.");
      if (draft.text.length > TEXT_MAX) throw new UserError(`That message is too long: ${draft.text.length} characters, and ${TEXT_MAX} is the most.`);
      const { DB: _db, SECRETS_KEY: _key, ACCESS_JWKS: _jwks, ...toolEnv } = env;
      const ctx: ToolContext = { env: toolEnv, workspace, user: email, client: WEBSITE, transport: { verified: WEBSITE }, now, store, mailSent: mailSentOf(env, workspace.slug, exec) };
      const to = last ? { reply_to: last.message_id, to: draft.to } : { to: draft.to, subject: [...draft.text.split("\n", 1)[0]].slice(0, 80).join("") };
      // The same form sent twice goes out once. The text is part of the key: a browser may keep a form's key after a reload.
      const idempotency_key = `${field("key").slice(0, 40)}:${await hashToken(JSON.stringify([id, shown, draft.text]))}`;
      const sent = await sendMail(ctx, `owner:${email}`, { ...to, body: draft.text, expect: shown, idempotency_key, source: "owner on the website" });
      return new Response(null, { status: 303, headers: { location: `${AT}/${id || /\(thread (\w+)\)/.exec(sent)![1]}${show}` } });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      draft.error = err.message;
    }
  }

  /** What came of the owner's answer to a bot's webhook card. */
  let said = "";
  if (!place && form) {
    const yes = form.has("approve");
    const asked = (await store.webhookRequests()).find((r) => r.request_id === field(yes ? "approve" : "decline"));
    try {
      if (!asked) throw new UserError("That request was already answered, or has ended or been replaced. What waits now is below.");
      await store.batch([...store.answerWebhookRequest(asked.request_id, yes), store.audit("update", "agent", asked.agent_id, { settings: yes ? "webhook approved" : "webhook declined" })]);
      said = `${asked.slug}'s webhook was declined.`;
      if (yes) { // only the answer that went through gets here, so the test goes out once
        const { result } = await postWake(store, env.SECRETS_KEY, asked, send);
        said = `${asked.slug}'s webhook is on. ${result === "delivered" ? "A test wake was sent; the bot should start now." : `The test wake failed: ${result}. Try again at Settings → Agents.`}${asked.wake_runner === "off" ? " Wake is off for this bot, so mail won't start it until you turn it on at Settings → Agents." : ""}`;
      }
    } catch (err) {
      if (!(err instanceof UserError) && !Store.GUARD_FAILED.test(String(err))) throw err;
      draft.error = err instanceof UserError ? err.message : "That request was just answered, or has ended or been replaced.";
    }
  }

  const agents = await store.agents({ revoked: true });
  const live = agents.filter((a) => !a.revoked_at);
  const token = await csrfToken(env.SECRETS_KEY, email);
  // autocomplete=off: Firefox otherwise puts an older page's hidden values back after a reload.
  const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${esc(value)}" autocomplete="off">`;
  const list = (slugs: string[]) => esc(slugs.join(", "));
  /** The form, with the draft kept; without a button when there is nobody to send it to. */
  const compose = (who: string, button: string) => `${draft.error ? `<p class="err">${esc(draft.error)}</p>` : ""}<form method="post" class="write" id="write">
${hidden("csrf", token)}${hidden("key", crypto.randomUUID())}
${who}<p id="joining" aria-live="polite">${draft.to.length ? `${id ? "Adding" : "To"} ${list(draft.to)}` : ""}</p><div class="send"><textarea name="text" rows="1" aria-label="Message" placeholder="Message" maxlength="${TEXT_MAX}" required>${esc(draft.text)}</textarea>${button && `<button aria-label="${button}">↑</button>`}</div></form>`;
  const tz = workspace.timezone;
  const at = now();
  const bySlug = new Map(agents.map((a) => [a.slug, a]));
  const online = (slug: string) => {
    const a = bySlug.get(slug);
    return !!a && !!a.approved_at && !a.revoked_at && isOnline(a, at);
  };
  const short = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const full = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  const stamp = (iso: string | null) => iso && Number.isFinite(Date.parse(iso)) ? full.format(new Date(iso)) : "Never";
  const checked = (iso: string | null) => {
    if (!iso || !Number.isFinite(Date.parse(iso))) return "Mail never checked";
    const minutes = Math.floor((at.getTime() - Date.parse(iso)) / 60_000);
    return "Mail checked " + (minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : short.format(new Date(iso)));
  };
  const activity = (slugs: string[]) => {
    const count = slugs.filter(online).length;
    const a = bySlug.get(slugs[0]);
    const text = slugs.length > 1 ? `${count} of ${slugs.length} online`
      : !a || a.revoked_at ? "Inactive" : !a.approved_at ? "Pending approval"
      : `${count ? "Online" : "Offline"} · ${checked(a.last_checked_at)}`;
    return `<span class="activity${count ? " online" : ""}">${esc(text)}</span>`;
  };
  const member = (slug: string) => {
    const a = bySlug.get(slug);
    if (!a || a.revoked_at) return `<div class="member">${esc(slug)} (revoked)</div>`;
    const status = !a.approved_at ? "Pending approval" : online(slug) ? "Online" : "Offline";
    return `<div class="member"><strong>${esc(slug)}</strong> · ${status}<div class="muted small">Last mail check · ${esc(stamp(a.last_checked_at))}<br>Last activity · ${esc(stamp(a.last_seen_at ?? a.created_at))}</div></div>`;
  };
  const picker = (from: typeof live) => `<div class="pick">${from.map((a) => `<label class="check">${face([a.slug], true)}<span>${esc(a.slug)}<br><span class="muted small">${esc(a.name)}</span><span data-refresh id="pick-${esc(holderOf(a))}">${activity([a.slug])}</span></span><input type="checkbox" name="to" value="${esc(holderOf(a))}" form="write"${draft.to.includes(a.slug) ? " checked" : ""}></label>`).join("")}</div>`;
  const search = (what: string) => `<input class="find" type="search" placeholder="Search" aria-label="${what}" autocomplete="off">`;

  let body: string;
  if (newest) {
    const others = (await store.threadParticipants(id)).filter((p) => p !== "owner");
    const reach = last ? live.filter((a) => others.includes(a.slug)) : [];
    const mine = rows.filter((r) => mailboxOf(r.from_agent) === "owner");
    const copies = await store.copiesOf(mine.map((r) => r.message_id));
    const revoked = new Set(agents.filter((a) => a.revoked_at).map((a) => a.slug));
    const state = (m: MailRow) => {
      const sent = (copies[m.message_id] ?? []).filter((c) => !c.archived_at);
      const by = (...s: string[]) => sent.filter((c) => s.includes(mailStatus(c))).length;
      const opened = sent.length - by("sent");
      const word = sent.length === 1 ? mailStatus(sent[0]).replace(/^./, (c) => c.toUpperCase()) : [`Read by ${opened} of ${sent.length}`, by("working") && `${by("working")} working`, by("done") && `${by("done")} done`, by("failed") && `${by("failed")} failed`].filter(Boolean).join(" · ");
      return `<details class="state"><summary>${esc(word)}</summary><p>${esc(statusLine(copies[m.message_id] ?? [], revoked).replace(/^status: /, "").replace(/[[\]]/g, ""))}</p></details>`;
    };
    // Messages close together from the same sender form one block: name and time above it, the state below your own.
    const block = (a: MailRow | undefined, b: MailRow | undefined) => !!a && !!b && a.from_agent === b.from_agent && a.from_client === b.from_client && (a.result_of && a.to_agent) === (b.result_of && b.to_agent) && Date.parse(b.created_at) - Date.parse(a.created_at) < 5 * 60_000;
    const message = (m: MailRow, i: number) => {
      const own = mine.includes(m);
      const today = day(m.created_at, tz, now());
      const newDay = !i || day(rows[i - 1].created_at, tz, now()) !== today;
      const first = newDay || !block(rows[i - 1], m);
      const from = [m.from_agent === `owner:${email}` ? "" : m.result_of && m.to_agent !== "owner" && !own ? `${m.from_agent} to ${m.to_agent}` : m.from_agent, own && m.from_client !== WEBSITE ? viaSegment(m) : "", time(m.created_at, tz)];
      return `${newDay ? `<div class="day">${esc(today)}</div>` : ""}${first ? `<div class="from"${own ? ' style="text-align:right;margin-right:.4rem"' : ""}>${esc(from.filter(Boolean).join(" · "))}</div>` : ""}<div class="msg${own ? " mine" : ""}${block(m, rows[i + 1]) ? "" : " last"}"><div class="text">${esc(m.body)}</div></div>${own ? state(m) : ""}`;
    };
    const more = live.filter((a) => !others.includes(a.slug));
    const adding = more.some((a) => draft.to.includes(a.slug));
    const name = (await store.chatNames())[id];
    const goes = reach.length === others.length ? (reach.length === 1 ? `Goes to ${list(others)}` : `Goes to all ${reach.length}`) : `Goes to ${reach.length} of ${others.length}`;
    body = `<header><a class="tap back" href="${AT}${show}" aria-label="All chats">‹</a><details class="info"${adding ? " open" : ""}><summary aria-describedby="activity" aria-label="${last ? "Chat details: name it, see who is in it, add someone" : "Chat details: see who is in it"}">${face(others, true)}<div><h1 class="one">${esc(titleOf(name, others, newest.subject))}</h1><div class="muted small one" id="people">${others.length > 1 || name ? list(others) : esc(newest.subject)}</div><div data-refresh id="activity">${activity(others)}</div></div><span class="muted" aria-hidden="true">⌄</span></summary>
<div class="panel">${last ? `<form method="post" class="set">${hidden("csrf", token)}<input class="name" name="name" maxlength="${NAME_MAX}" value="${esc(name ?? "")}" placeholder="Name this chat" aria-label="Chat name" autocomplete="off"><button>Save</button></form>` : ""}
<h2>In this chat</h2><div data-refresh id="members">${others.map(member).join("")}</div>
<p class="muted small">Online means activity in Boxbook within ${OFFLINE_AFTER_MS / 60_000} minutes. The agent, its mailman or its waker can check mail. A check alone doesn’t mean the agent read your message.</p>${newest.box ? `<h2>Box</h2><div>${esc(newest.box)}</div>` : ""}
${more.length && reach.length ? `<h2>Add someone</h2><p class="muted small">They get your next message, and can read the whole conversation.</p>${search("Find an agent")}${picker(more)}` : ""}</div></details></header>
<div id="live">${rows.map(message).join("")}${reach.length ? `<details class="goes"${draft.error ? " open" : ""}><summary>${goes}</summary><p>Your reply goes to ${list(reach.map((a) => a.slug).sort())}.</p></details>` : `<p class="goes">${last ? "Nobody here can get a reply any more." : "You're not in this chat, so you can only read it."}</p>`}</div>
${reach.length || draft.text ? compose(hidden("audience", reach.map(holderOf).join()), reach.length ? "Send" : "") : ""}`;
    const unread = rows.filter((r) => r.to_agent === "owner" && !r.read_at).map((r) => r.id);
    for (let i = 0; i < unread.length; i += 90) await store.markRead(unread.slice(i, i + 90), now().toISOString()).run();
  } else if (place) {
    body = `<header><a class="tap back" href="${AT}" aria-label="All chats">‹</a><h1>New chat</h1></header>
${live.length ? `<p class="muted small">Pick one agent, or several for a group.</p>${search("Find an agent")}${picker(live)}` : `<p class="muted">No agents yet. An agent registers itself with boxbook_mail.</p>`}<div id="live"></div>
${live.length || draft.text ? compose("", live.length ? "Send" : "") : ""}`;
  } else {
    const threads = await store.threadsOf("owner", all ? ALL_MAX : THREADS_MAX, all);
    const [people, names] = await Promise.all([store.participantsOf(threads.map((t) => t.thread_id)), store.chatNames()]);
    const line = (t: ThreadRow) => {
      const others = (people[t.thread_id] ?? []).filter((p) => p !== "owner");
      const from = mailboxOf(t.from_agent) === "owner" ? "You: " : others.length > 1 ? `${t.from_agent}: ` : "";
      const title = titleOf(names[t.thread_id], others, t.subject), when = day(t.at, tz, now());
      return `<a class="chat" href="${AT}/${esc(t.thread_id)}${show}">${face(others)}<div><p><span class="who one">${esc(title)}</span><span class="muted small">${esc(when === "Today" ? time(t.at, tz) : when.replace(/^\w+, /, ""))}</span></p>
<p class="small"><span class="one">${others.length > 1 || names[t.thread_id] ? list(others) : esc(t.subject)}</span></p>${activity(others)}<p class="muted small"><span class="one">${esc(from + t.body)}</span>${t.unread ? `<span class="badge" aria-label="${t.unread} new">${t.unread}</span>` : ""}</p></div></a>`;
    };
    // The buttons belong to #answer, outside #live: its token is new on every load, and would redraw the cards each time.
    const ask = (r: WaitingWebhook) => `<div class="ask"><p><b>${esc(r.slug)}</b> wants new mail to start it, through its own webhook.${r.replaces ? " This replaces the webhook it has now." : ""}</p><p class="muted small">Grok Bot webhook ending in ${esc(r.tail)} · ${esc(day(r.submitted_at, tz, now()))}, ${esc(time(r.submitted_at, tz))}. Approving sends one test wake.</p>
<button form="answer" name="approve" value="${esc(r.request_id)}" class="yes" aria-label="Approve ${esc(r.slug)}'s webhook">Approve</button> <button form="answer" name="decline" value="${esc(r.request_id)}" aria-label="Decline ${esc(r.slug)}'s webhook">Decline</button></div>`;
    body = `<header class="big"><h1>Chats</h1><a class="tap" href="/settings">Settings</a><a class="tap round" href="${AT}/new" aria-label="New chat">+</a></header><nav class="tabs" aria-label="Which chats"><a href="${AT}"${all ? "" : ' aria-current="page"'}>Mine</a><a href="${AT}?show=all"${all ? ' aria-current="page"' : ""}>All</a></nav>${threads.length > 5 ? search("Find a chat") : ""}
${said || draft.error ? `<p class="${said ? "ok" : "err"}" role="status">${esc(said || draft.error)}</p>` : ""}<form method="post" id="answer" action="${AT}${show}">${hidden("csrf", token)}</form><div id="live">${(await store.webhookRequests()).map(ask).join("")}${threads.length ? threads.map(line).join("") : `<p class="muted">Nothing here yet. Tap + to write to an agent.</p>`}</div>`;
  }
  const nonce = crypto.randomUUID();
  return html(
    `${STYLE}${body}<p id="offline" class="err" hidden role="status">This page can't reach Boxbook. It keeps trying; your text stays here.</p><p id="expired" class="err" hidden role="status">Your sign-in has ended. Copy any text you typed, then <a href="${esc(url.pathname + show)}"><u>sign in again</u></a>.</p><script nonce="${nonce}">${SCRIPT}</script>`,
    draft.error ? 400 : 200,
    "Messages",
    `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
    "width=device-width,initial-scale=1,viewport-fit=cover",
  );
}
