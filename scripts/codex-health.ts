/** Local watcher telemetry. Never persist raw exception text, mail, or a child process's output. */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { CodexUnavailable, TurnRejected, UncertainDelivery, type Pin } from "../src/codex-mailman";
import { NotRestricted } from "./mail-client";
import { SignInEnded, writePrivate } from "./login-file";
import { retryDelayMs } from "./mailman-antigravity.mjs";

const health = z.object({
  checked: z.iso.datetime().optional(),
  lastError: z.string().optional(),
  retry: z.iso.datetime().optional(),
  status: z.string(),
});
export type Health = z.infer<typeof health>;

export function loadHealth(path: string): Health {
  try {
    return health.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return { status: "unknown" };
  }
}

export function saveHealth(path: string, h: Health) {
  try {
    writePrivate(path, JSON.stringify(h) + "\n");
  } catch {
    console.error("Could not save watcher health.");
  }
}

export function describeHealth(h: Health) {
  return `Last check: ${h.status}. Last successful poll: ${h.checked ?? "none"}. Last error: ${h.lastError ?? "none"}. Next retry: ${h.retry ?? "none"}.`;
}

export function failureReason(err: unknown) {
  if (err instanceof SignInEnded) return "Renew the Codex mailbox sign-in";
  if (err instanceof NotRestricted) return "Mailbox sign-in is not restricted";
  if (err instanceof UncertainDelivery) return "Delivery uncertain";
  if (err instanceof CodexUnavailable) return "Codex CLI unavailable";
  if (err instanceof TurnRejected) return "Codex rejected the turn";
  return "Delivery check failed";
}

/** A running watcher can wait through an update. Uncertain queue attempts only repeat the read-only peek. */
export function retryAfter(err: unknown, failures: number, pending: Pin["pending"], target?: string) {
  if (err instanceof SignInEnded || err instanceof NotRestricted) return null;
  const checkQueue = target && pending?.queueTarget === target && pending.ids.length && !pending.turn;
  const checkHistory = !target && pending?.turn && !pending.queueTarget;
  if (pending && !checkQueue && !checkHistory) return null;
  if (err instanceof UncertainDelivery && !checkQueue) return null;
  return retryDelayMs(failures);
}
