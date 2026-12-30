/**
 * Contact details: the "never silently overwrite" merge and phone matching by digits.
 */

export const DETAIL_FIELDS = [
  "company",
  "title",
  "email",
  "email_alt",
  "phone_cell",
  "phone_office",
  "phone_other",
  "address",
  "website",
  "preferred_contact",
] as const;
export type DetailField = (typeof DETAIL_FIELDS)[number];

export const PHONE_FIELDS = ["phone_cell", "phone_office", "phone_other"] as const;

/** Where a replaced value goes if that slot is free. */
const SPARE: Partial<Record<DetailField, DetailField>> = { email: "email_alt", phone_cell: "phone_other", phone_office: "phone_other" };

/** Digits only, without a leading US country code: "+1 (555) 010-4477" -> "5550104477". */
export function phoneDigits(s: string): string {
  const d = s.replace(/\D/g, "");
  return d.length === 11 && d.startsWith("1") ? d.slice(1) : d;
}

function norm(field: DetailField, v: string | null | undefined): string {
  const t = (v ?? "").trim();
  if (!t) return "";
  if ((PHONE_FIELDS as readonly string[]).includes(field)) return phoneDigits(t);
  if (field === "email" || field === "email_alt") return t.toLowerCase();
  if (field === "website") return t.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  return t.replace(/\s+/g, " ").toLowerCase();
}

/**
 * Apply incoming detail values on top of the current ones without losing anything: a value that
 * only differs in formatting is no change; a replaced value moves to its spare slot (email ->
 * email_alt, phone_cell/phone_office -> phone_other) when that's free, otherwise it's kept as a
 * "previous ..." line for the profile body. An empty string clears a field the same way.
 */
export function mergeDetails(
  current: Partial<Record<DetailField, string | null>>,
  incoming: Partial<Record<DetailField, string | undefined>>,
  note: { today: string; source?: string },
): { next: Record<DetailField, string | null>; previous: string[]; moves: string[] } {
  const next = Object.fromEntries(DETAIL_FIELDS.map((f) => [f, current[f] ?? null])) as Record<DetailField, string | null>;
  const previous: string[] = [];
  const moves: string[] = [];
  for (const f of DETAIL_FIELDS) {
    const raw = incoming[f];
    if (raw === undefined) continue;
    const val = raw.trim() || null;
    const old = next[f];
    if (norm(f, old) === norm(f, val)) continue;
    next[f] = val;
    if (!old) continue;
    const spare = SPARE[f];
    if (spare) {
      const there = next[spare];
      if (norm(spare, there) === norm(f, old)) continue; // already kept there
      if (!there || norm(spare, there) === norm(f, val)) {
        next[spare] = old;
        moves.push(`kept previous ${f} in ${spare}`);
        continue;
      }
    }
    previous.push(`previous ${f}: ${old} (replaced ${note.today}${note.source ? `, source: ${note.source}` : ""})`);
    moves.push(`noted previous ${f} in the profile`);
  }
  return { next, previous, moves };
}
