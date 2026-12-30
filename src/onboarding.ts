/**
 * A new person's first request: any email the Cloudflare Access policy lets through gets its own
 * workspace, with a starter overview. While the overview is still the starter, boxbook_overview
 * tells the agent the workspace is new and walks the owner through setup with the existing tools.
 */
import { slugify } from "./db";

export const STARTER_OVERVIEW = `# Overview

## Who I am
(Name, what you do, where you're based.)

## Businesses
(Each business or area of life to keep track of.)

## How I work
(How you like messages, drafts, follow-ups and reminders handled.)

## Where things live
(Email, calendar, files.)
`;

/** Slugs the workspaces table refuses (they were URL paths). */
const RESERVED = ["mcp", "authorize", "oauth"];

/** "jane.doe+work@example.com" -> "jane-doe": the email's local part as a workspace slug (2-40 characters). */
export function slugFromEmail(email: string): string {
  const local = email.split("@")[0].replace(/\+.*$/, "");
  const slug = slugify(local).slice(0, 34).replace(/-+$/, "");
  if (slug.length < 2) return `${slug}book`; // "a@x.com" -> "abook"
  return RESERVED.includes(slug) ? `${slug}-book` : slug;
}

/** "jane.doe@example.com" -> "Jane Doe". */
export function nameFromEmail(email: string): string {
  return email
    .split("@")[0]
    .replace(/\+.*$/, "")
    .split(/[._-]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ") || "My";
}

/** In every boxbook_overview and what a new agent gets back, with the address: the server instructions can't name it, and some clients cut those short. */
export const messagesPage = (publicUrl: string): string =>
  `Messages page (the owner reads what agents sent and writes to them there, without an AI app): ${publicUrl}/messages. To keep it at hand they open it, sign in, and bookmark it once their chats show: iPhone, in Safari: Share, Add Bookmark; Android, in Chrome: menu, the star; computer: Ctrl+D, or Cmd+D on a Mac. On a phone they can also put it among their apps, from the same menu: Add to Home Screen.`;

/**
 * Shown at the top of boxbook_overview while the overview is still the starter. `email` is the signed-in person's
 * (absent for a token): step 0 names it, because a second email that signs in unlinked gets its own, separate Boxbook.
 */
export function setupGuide(publicUrl: string, email?: string): string {
  const whichEmail = email
    ? `0. First tell the owner: they are signed in as ${email}, and this Boxbook belongs to that email. If they also use another email, they should link it first at ${publicUrl}/settings (Link another email), before signing in with it: a new email that signs in without being linked gets its own, separate Boxbook.\n`
    : "";
  return `## New Boxbook: set it up with the owner first
This Boxbook was just created and is empty. Before anything else, walk the owner through setup, one short question at a time, and save each answer as you go:
${whichEmail}1. Who they are: name, what they do, where they're based. Replace the starter overview below with boxbook_update_overview (replace).
2. Their businesses or areas of life: boxbook_update_overview with businesses [{slug, name, summary}].
3. How they work: tone for drafts, how they like follow-ups and reminders. Add it to the overview (append).
4. Where things live: email, calendar, files. Add it to the overview.
5. Reminders and the morning digest on their phone: they connect Telegram themselves at ${publicUrl}/settings. Never ask for a bot token, API key or password in chat.
6. Their Messages page, ${publicUrl}/messages: they can write to their agents there from any browser. Help them bookmark it now, on the phone too (the steps are in the Messages page line above).
Then offer to add their first contacts (boxbook_save_contact) and boxes (boxbook_save_box).`;
}
