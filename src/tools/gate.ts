/**
 * The gate every tool call goes through: it takes the optional `agent_key` and `owner_key` off the
 * arguments (so no handler or audit event ever sees them), proves them, and applies the workspace's
 * agent mode. Imports nothing from the tool modules, so every one of them can import it.
 */
import { z } from "zod";
import type { ToolContext } from "../env";
import { UserError, agentExpired } from "../db";
import { OWNER_KEY_TRIES, hashOwnerKey, hashToken, ownerKeyLockedUntil, verifyOwnerKey } from "../tokens";
import { clientLabel } from "../client";

/** `heavy` is a write that is hard to notice or to take back: archive, undo, the overview, a playbook save. */
export type GateKind = "read" | "write" | "heavy" | "mail" | "register";

/**
 * In light and standard mode an agent works the moment it registers; in signed and strict the owner approves it
 * first. A mode this build doesn't know counts as one that approves first, never as an open one.
 */
export const approvesFirst = (mode: string): boolean => mode !== "light" && mode !== "standard";

/** The two key params, spread into every tool's inputSchema. */
export const keys = {
  agent_key: z.string().max(200).optional().describe("Your agent key (bba_...), from boxbook_mail register. Proves which agent you are; the owner may require it."),
  owner_key: z.string().max(200).optional().describe("The owner's key, typed by the owner in this conversation. Pass it on this conversation's calls only; never save it."),
};

type Keyed = { agent_key?: string; owner_key?: string };

/**
 * Checks the owner key, or throws. Five wrong keys in a row lock it (ownerKeyLockedUntil): while locked no key is
 * checked, so the right one waits too and guesses stop counting. A right key clears the count, and replaces a hash
 * from before the keys were stretched.
 */
async function proveOwner(ctx: ToolContext, key: string, settings: string): Promise<void> {
  const wrong = `That owner key is wrong. The owner sets it at ${settings}.`;
  const hash = ctx.workspace.owner_key_hash;
  if (!hash) throw new UserError(wrong);
  const now = ctx.now();
  const lockedError = (until: Date) => {
    const minutes = Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 60_000));
    return new UserError(`Too many wrong owner keys. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or the owner sets a new one at ${settings}.`);
  };
  const misses = await ctx.store.ownerKeyMisses();
  const until = ownerKeyLockedUntil(misses);
  if (until && until > now) throw lockedError(until);
  const { ok, legacy } = await verifyOwnerKey(key, hash);
  if (!ok) {
    const after = { fails: misses.fails + 1, last: now.toISOString() };
    const lock = ownerKeyLockedUntil(after);
    // One history event per streak, when it first locks.
    await ctx.store.batch([
      ...ctx.store.ownerKeyMiss(after.last),
      ...(after.fails === OWNER_KEY_TRIES ? [ctx.store.audit("update", "workspace", ctx.store.ws, { security: `owner key locked after ${OWNER_KEY_TRIES} wrong tries` })] : []),
    ]);
    throw lock ? lockedError(lock) : new UserError(wrong);
  }
  if (misses.fails || legacy) {
    await ctx.store.batch([...(misses.fails ? [ctx.store.clearOwnerKeyMisses()] : []), ...(legacy ? [ctx.store.setOwnerKeyHash(await hashOwnerKey(key))] : [])]);
  }
}

/**
 * Wrap a handler: `kind` says what the call does (`kindOf` decides per call when it depends on the
 * args). The keys count for this call only: whatever they set on `ctx` is put back afterwards.
 */
export function gate<A extends Keyed>(
  ctx: ToolContext,
  kind: GateKind,
  fn: (a: Omit<A, keyof Keyed>) => Promise<string>,
  kindOf?: (a: A) => GateKind,
): (a: A) => Promise<string> {
  return async (a) => {
    // 1. The keys never reach the handler.
    const { agent_key, owner_key, ...rest } = a;
    const k = kindOf ? kindOf(a) : kind;
    const settings = `${ctx.env.PUBLIC_URL}/settings`;
    // 2. A mailman sign-in that sent no key registers its own address and nothing else.
    if (ctx.registerOnly && !(k === "register" && (a as { slug?: unknown }).slug === ctx.registerOnly)) {
      throw new UserError(`This mailman sign-in opens only boxbook_mail register for [${ctx.registerOnly}] until it sends its agent key.`);
    }
    // A bba_ bearer opens its mailbox and nothing else; it doesn't register agents either.
    if (ctx.bearerAgent && k === "register") throw new UserError("An agent key can't register agents. Register from a chat.");
    if (ctx.bearerAgent && k !== "mail") {
      throw new UserError("An agent key opens only boxbook_mail. For the rest of Boxbook use a workspace API token (bbk_...) and pass agent_key.");
    }
    const saved = { agent: ctx.agent, agentKeyHash: ctx.agentKeyHash, owner: ctx.owner, whoAgent: ctx.store.who.agent, client: ctx.store.who.client };
    try {
      // 3. The owner key, trimmed as /settings trims it when it's saved.
      if (owner_key) {
        await proveOwner(ctx, owner_key.trim(), settings);
        ctx.owner = true;
      }
      // 4. The agent key; in signed and strict mode an agent works only once the owner approved it.
      const mode = ctx.workspace.agent_mode;
      if (agent_key) {
        const hash = await hashToken(agent_key.trim());
        const row = await ctx.store.agentByKeyHash(hash);
        if (!row) {
          const was = await ctx.store.agentOfKeyHash(hash);
          if (was && agentExpired(was, ctx.now().toISOString())) {
            throw new UserError(`That agent key expired: [${was.slug}] was a temporary agent. Register again with boxbook_mail action register (the address is free), or ask the owner to bring it back at /settings.`);
          }
          throw new UserError("Unknown or revoked agent key. It may have been replaced: use the newest one you saved. Otherwise register with boxbook_mail action register, or ask the owner to reset the key at /settings.");
        }
        ctx.agentKeyHash = hash;
        if (!(ctx.bearerAgent && ctx.agent?.slug === row.slug)) {
          ctx.agent = row;
          ctx.store.who.agent = row.slug;
          ctx.store.who.client = clientLabel({ agent: row }, ctx.env.ACTOR_LABELS);
        }
      }
      if (ctx.agent && approvesFirst(mode) && !ctx.agent.approved_at) {
        throw new UserError(`Agent [${ctx.agent.slug}] is waiting for the owner's approval at ${settings}.`);
      }
      // Every call an agent gets through with counts as being seen, whether its key came as a parameter or as the bearer.
      if (ctx.agent) await ctx.store.touchAgent(ctx.agent.id, { seen: ctx.now().toISOString() });
      // 5. The mode. bbk_ API tokens (token:...) ignore it; for mail a signed-in person gets through and the action decides.
      const change = k === "write" || k === "heavy";
      const needsKey = k === "mail" || (mode === "standard" && k === "heavy") || (mode === "signed" && change) || (mode === "strict" && k !== "register");
      const exempt = ctx.owner || ctx.user.startsWith("token:") || !!ctx.agent || (k === "mail" && ctx.user.includes("@"));
      if (needsKey && !exempt) {
        if (mode === "standard" && k === "heavy") {
          throw new UserError(
            "This Boxbook asks for an agent key to archive, undo, change the overview or save a playbook (mode standard). Pass agent_key. If you have none: an agent with a standing job registers once with boxbook_mail action register (the key comes back at once); a one-off chat asks the owner first, then registers.",
          );
        }
        throw new UserError(
          `This Boxbook requires an agent key for ${k === "read" ? "every call" : "changes"} (mode ${mode}). If you're an agent with a standing job, register once with boxbook_mail action register and ask the owner to approve you at ${settings}; if you're the owner, pass owner_key.`,
        );
      }
      // 6. The call itself.
      return await fn(rest);
    } finally {
      ctx.agent = saved.agent;
      ctx.agentKeyHash = saved.agentKeyHash;
      ctx.owner = saved.owner;
      ctx.store.who.agent = saved.whoAgent;
      ctx.store.who.client = saved.client;
    }
  };
}
