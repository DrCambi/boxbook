/**
 * Contact search ranking, done in JS over the owner's contacts (the dataset is small). Each query
 * term is matched against, best first: an exact email or phone number, name words (exact > prefix >
 * contains > typo), the boxes the contact is on (box words and the relation, "seller 27 linden"), and
 * other details (company, title, email, address). Text found by the SQL whole-query match (summary,
 * body, tags, links) counts too.
 */
import { PHONE_FIELDS, phoneDigits } from "./contacts";
import type { ContactRow } from "./db";

export type Searchable = Pick<
  ContactRow,
  "id" | "name" | "company" | "title" | "email" | "email_alt" | "phone_cell" | "phone_office" | "phone_other" | "address" | "archived_at"
> & { whole?: number };

/** A contact's link to a live box, with what's needed to match and show it. */
export interface BoxLink {
  contact_id: string;
  relation: string;
  slug: string;
  title: string;
  address: string | null;
  status: string;
  updated_at: string;
}

export interface ContactHit<C> {
  c: C;
  matched: number;
  score: number;
  /** Every term matched exactly: email, phone, a whole name word, or one of the contact's boxes. */
  strong: boolean;
  /** Some term matched only through a typo. */
  typo: boolean;
  /** Some term matched exactly or by a name's start (or by email or phone). */
  close: boolean;
  /** The box that matched part of the query, else the contact's main box. */
  box: BoxLink | null;
  boxes: number;
}

const S = { phone: 10, exact: 8, prefix: 6, box: 5, contains: 4, field: 3, typo: 2 } as const;
const STOP = new Set(["a", "an", "and", "at", "for", "from", "in", "is", "of", "on", "the", "to", "who", "whos", "what", "whats", "with"]);

/** Lowercase words without accents, possessives or apostrophes: "O'Brien-Smith's" -> ["obrien", "smith"]. */
export function words(s: string): string[] {
  return s
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/['’]s\b/g, "")
    .replace(/['’]/g, "")
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Optimal string alignment distance: insert, delete, substitute, or swap two adjacent letters. */
export function editDistance(a: string, b: string): number {
  let prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) cur[j] = Math.min(cur[j], prev2[j - 2] + 1);
    }
    [prev2, prev] = [prev, cur];
  }
  return prev[b.length];
}

/** Same number: the last 10 digits match (country codes differ), or the last 7 when either has no area code. */
export function samePhone(a: string, b: string): boolean {
  if (a.length < 7 || b.length < 7) return false;
  const n = a.length >= 10 && b.length >= 10 ? 10 : 7;
  return a.slice(-n) === b.slice(-n);
}

/** Split a query into an email, a phone number (7+ digits in a row, any formatting) and the remaining words. */
export function parseQuery(query: string): { email: string | null; phone: string | null; words: string[] } {
  let rest = query;
  const email = rest.match(/[^\s<>(),;:"']+@[^\s<>(),;:"']+/)?.[0] ?? null;
  if (email) rest = rest.replace(email, " ");
  const run = (rest.match(/(?<![a-z0-9])\+?[\d(][\d\s().\-/]*\d(?![a-z0-9])/gi) ?? []).find((r) => phoneDigits(r).length >= 7);
  if (run) rest = rest.replace(run, " ");
  return {
    email: email?.toLowerCase().replace(/\.$/, "") ?? null,
    phone: run ? phoneDigits(run) : null,
    words: words(rest).filter((w) => !STOP.has(w)).slice(0, 8),
  };
}

export type Field = "phone" | "email" | "address" | "title";
const FIELD_WORDS: Record<string, Field> = {
  phone: "phone",
  phones: "phone",
  cell: "phone",
  number: "phone",
  numbers: "phone",
  email: "email",
  emails: "email",
  address: "address",
  title: "title",
};

/**
 * Field words in a query become fields: "rita smith phone" -> query "rita smith", fields ["phone"].
 * They stay search words when nothing else would be left ("phone" alone), and inside an email.
 */
export function fieldWords(query: string): { query: string; fields: Field[] } {
  const fields = new Set<Field>();
  const rest = query.replace(/(?<![\w@.-])[a-z]+(?![\w@-]|\.\w)/gi, (w) => {
    const f = FIELD_WORDS[w.toLowerCase()];
    if (f) fields.add(f);
    return f ? " " : w;
  });
  const left = parseQuery(rest);
  if (!fields.size || (!left.words.length && !left.phone && !left.email)) return { query, fields: [] };
  return { query: rest.replace(/\s+/g, " ").trim(), fields: [...fields] };
}

const typoLimit = (w: string) => (/^\d+$/.test(w) ? 0 : w.length >= 6 ? 2 : w.length >= 4 ? 1 : 0);

function nameScore(w: string, names: string[]): number {
  let best = 0;
  for (const n of names) {
    if (n === w) return S.exact;
    if (w.length >= 2 && n.startsWith(w)) best = Math.max(best, S.prefix);
    else if (w.length >= 3 && n.includes(w)) best = Math.max(best, S.contains);
    else if (!best && typoLimit(w) && shares3(w, n) && editDistance(w, n) <= typoLimit(w)) best = S.typo;
  }
  return best;
}

/** Three letters in a row in common: a typo has to keep part of the word ("halloren" ~ "halloran", not "brannen" ~ "brennan"). */
const shares3 = (w: string, n: string) => [...Array(Math.max(w.length - 2, 0)).keys()].some((i) => n.includes(w.slice(i, i + 3)));

/** A word in a list of words: exact, or a prefix of 3+ letters ("harb" -> "harbor"; numbers must be exact). */
const hasWord = (list: string[], w: string) => list.some((x) => x === w || (w.length >= 3 && /\D/.test(w) && x.startsWith(w)));

/**
 * Rank contacts against a query. Only contacts that match every term are returned; when none do,
 * the closest partial matches are (`complete` says which). An empty query matches everyone.
 */
export function rankContacts<C extends Searchable>(query: string, contacts: C[], links: BoxLink[]): { hits: ContactHit<C>[]; complete: boolean } {
  const q = parseQuery(query);
  const terms = q.words.length + (q.phone ? 1 : 0) + (q.email ? 1 : 0);
  const linksOf = new Map<string, BoxLink[]>();
  for (const l of links) linksOf.set(l.contact_id, [...(linksOf.get(l.contact_id) ?? []), l]);

  const hits: ContactHit<C>[] = [];
  for (const c of contacts) {
    const own = linksOf.get(c.id) ?? [];
    const main = mainBox(own);
    const boxes = new Set(own.map((l) => l.slug)).size;
    if (!terms) {
      if (query.trim() && !c.whole) continue; // only filler words ("the"): plain text match
      hits.push({ c, matched: 0, score: 0, strong: false, typo: false, close: false, box: main, boxes });
      continue;
    }
    const names = words(c.name);
    const details = words([c.company, c.title, c.email, c.email_alt, c.address].filter(Boolean).join(" "));
    const nameS = q.words.map((w) => nameScore(w, names));
    let scores = q.words.map((w, i) => Math.max(nameS[i], hasWord(details, w) ? S.field : 0));
    let exact = nameS.map((s) => s === S.exact);

    // Box context: the box words and relation of one of the contact's boxes. Box words alone don't
    // make a hit ("linden" isn't everyone on 27 Linden Ave); they need a name or relation match with them.
    let box: BoxLink | null = null;
    const named = nameS.some(Boolean);
    let best = { matched: count(scores), score: sum(scores) };
    for (const l of own) {
      const rel = words(l.relation);
      const place = words(`${l.title} ${l.slug} ${l.address ?? ""}`);
      const relHit = q.words.map((w) => hasWord(rel, w));
      if (!named && !relHit.some(Boolean)) continue;
      const hit = q.words.map((w, i) => relHit[i] || hasWord(place, w));
      const s = scores.map((v, i) => Math.max(v, hit[i] ? S.box : 0));
      const better = count(s) > best.matched || (count(s) === best.matched && sum(s) > best.score);
      if (!better) continue;
      best = { matched: count(s), score: sum(s) };
      [box, scores] = [l, s];
      exact = nameS.map((v, i) => v === S.exact || hit[i]);
    }

    if (q.phone) {
      const nums = PHONE_FIELDS.map((f) => phoneDigits(c[f] ?? "")).filter(Boolean);
      const same = nums.some((d) => samePhone(q.phone!, d));
      scores.push(same ? S.phone : nums.some((d) => d.includes(q.phone!)) ? S.contains : 0);
      exact.push(same);
    }
    if (q.email) {
      const same = [c.email, c.email_alt].some((e) => e?.trim().toLowerCase() === q.email);
      scores.push(same ? S.phone : 0);
      exact.push(same);
    }
    if (c.whole) scores = scores.map((v) => Math.max(v, S.field));

    const matched = count(scores);
    if (!matched) continue;
    const strong = matched === terms && exact.every(Boolean);
    hits.push({ c, matched, score: sum(scores), strong, typo: scores.includes(S.typo), close: scores.some((v) => v >= S.prefix), box: box ?? main, boxes });
  }

  hits.sort((a, b) => Number(!!a.c.archived_at) - Number(!!b.c.archived_at) || b.matched - a.matched || b.score - a.score);
  // Typos are a fallback. A contact that matches every word exactly drops every typo hit ("rita"
  // isn't "Ritz" then); any exact or prefix match drops the hits that are only typo guesses.
  const sure = hits.some((h) => h.strong)
    ? hits.filter((h) => !h.typo)
    : hits.some((h) => h.close)
      ? hits.filter((h) => !h.typo || h.close)
      : hits;
  const all = sure.filter((h) => h.matched === terms);
  return all.length ? { hits: all, complete: true } : { hits: sure, complete: false };
}

/** The open box the contact was touched on last, else the last one. */
function mainBox(links: BoxLink[]): BoxLink | null {
  const closed = (l: BoxLink) => Number(["done", "cancelled"].includes(l.status));
  return [...links].sort((a, b) => closed(a) - closed(b) || b.updated_at.localeCompare(a.updated_at))[0] ?? null;
}

const count = (s: number[]) => s.filter(Boolean).length;
const sum = (s: number[]) => s.reduce((a, b) => a + b, 0);
