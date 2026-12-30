/**
 * Per-workspace caps, a backstop so a runaway agent can't fill the shared D1; generous on purpose. Configurable
 * with vars; rows count whether archived or not, since they still take space.
 */
import { UserError } from "./db";
import type { Env } from "./env";
import type { Store } from "./store";

export const DEFAULT_LIMITS = { boxes: 20000, contacts: 100000, notes: 500000, playbooks: 500, agents: 100, mail: 50000, requestsPerMinute: 600 } as const;

const num = (v: string | undefined, fallback: number) => {
  const n = Number.parseInt(v ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

export function limits(env: Pick<Env, "MAX_BOXES" | "MAX_CONTACTS" | "MAX_NOTES" | "MAX_PLAYBOOKS" | "MAX_AGENTS" | "MAX_MAIL" | "MAX_REQUESTS_PER_MINUTE">) {
  return {
    boxes: num(env.MAX_BOXES, DEFAULT_LIMITS.boxes),
    contacts: num(env.MAX_CONTACTS, DEFAULT_LIMITS.contacts),
    notes: num(env.MAX_NOTES, DEFAULT_LIMITS.notes),
    playbooks: num(env.MAX_PLAYBOOKS, DEFAULT_LIMITS.playbooks),
    agents: num(env.MAX_AGENTS, DEFAULT_LIMITS.agents),
    mail: num(env.MAX_MAIL, DEFAULT_LIMITS.mail),
    requestsPerMinute: num(env.MAX_REQUESTS_PER_MINUTE, DEFAULT_LIMITS.requestsPerMinute),
  };
}

/** Throw a UserError the agent can relay when creating `adding` more rows would pass the cap. */
export async function assertRoom(store: Store, env: Parameters<typeof limits>[0], kind: "boxes" | "contacts" | "notes" | "playbooks" | "agents" | "mail", adding = 1): Promise<void> {
  const max = limits(env)[kind];
  if ((await store.count(kind)) + adding <= max) return;
  const name = { boxes: "MAX_BOXES", contacts: "MAX_CONTACTS", notes: "MAX_NOTES", playbooks: "MAX_PLAYBOOKS", agents: "MAX_AGENTS", mail: "MAX_MAIL" }[kind];
  throw new UserError(`This Boxbook has reached its limit of ${max} ${kind} (${name}, archived ones included). Ask the owner before going further; the limit is a setting of the Boxbook deployment.`);
}
