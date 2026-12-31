/** WSL watcher and optional systemd user service. See docs/CODEX-MAILMAN.md. No model turn until pin or fresh mail. */
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { type Pin, deliver, tick, TurnRejected } from "../src/codex-mailman";
import { validSlug } from "../src/mailman-login";
import { codexExecutable, queueNotice } from "./codex-cli";
import { installCodex } from "./codex-service";
import { describeHealth, failureReason, loadHealth, retryAfter, saveHealth } from "./codex-health";
import { mailbox, serveMailbox } from "./codex-mailbox";
import { Session, windowsFolder } from "./codex-session";
import { configDir, writePrivate } from "./login-file";

const ids = z.array(z.string().regex(/^msg_[a-z0-9]+$/));
const state = z.object({
  binding: z.string().length(64), thread: z.string().uuid(), seen: ids,
  lastQueuedTo: z.string().uuid().optional(),
  pending: z.object({ ids, turn: z.string().optional(), queueTarget: z.string().uuid().optional() }).optional(),
});

function describePin(slug: string, pin: Pin) {
  const info = `[${slug}] thread ${pin.thread}, ${pin.seen.length} remembered`
    + (pin.lastQueuedTo ? `, last queued to ${pin.lastQueuedTo} (completion unverified)` : "");
  if (pin.pending?.queueTarget) {
    return info + `, pending queue to ${pin.pending.queueTarget}. Automatic resend paused. Queue mode checks whether those messages are still unread.`;
  }
  if (!pin.pending) return info + ", no pending delivery";
  const what = pin.pending.ids.length ? "mail notification" : "pin handshake";
  const why = pin.pending.turn
    ? "Completion unconfirmed. Restart watch to check turn history."
    : "No turn ID recorded. Automatic retry paused.";
  return `${info}, pending ${what}. ${why} Inspect the thread before running unpin ${slug} and pin ${slug}. A new pin can announce unread mail again.`;
}

async function main([command, slug, ...flags]: string[]) {
  const target = command === "queue" ? flags.shift() : undefined;
  const install = flags.includes("--install");
  const dry = flags.includes("--dry-run");
  const once = dry || flags.includes("--once");
  if ((command === "queue" && !z.string().uuid().safeParse(target).success)
    || !["queue", "pin", "watch", "status", "unpin", "mcp"].includes(command) || !slug || !validSlug(slug)
    || (install && once)
    || flags.some((v) => v === "--handle-mail" ? command !== "queue"
      : (command !== "watch" && command !== "queue") || !["--once", "--dry-run", "--install"].includes(v))) {
    console.error("Usage: npm run mailman:codex -- pin|watch|status|unpin|mcp <slug> or queue <slug> <thread-uuid> [--handle-mail] [--install | --once | --dry-run]");
    return 1;
  }
  if (command === "mcp") {
    await serveMailbox(slug);
    return 0;
  }
  const path = join(configDir(), `codex-${slug}.state.json`);
  const healthPath = join(configDir(), `codex-${slug}.health.json`);
  if (!existsSync(configDir())) {
    if (command === "status" || command === "unpin") {
      console.log("No pin");
      return 0;
    }
    console.error("Run mailman login --runner codex before starting the watcher.");
    return 1;
  }
  if (install) {
    if (!existsSync(path) || !mailbox(slug).fits(state.parse(JSON.parse(readFileSync(path, "utf8"))).binding)) {
      console.error("Pin this mailbox before installing the service.");
      return 1;
    }
    installCodex(slug, [command, slug, ...(target ? [target] : []), ...(flags.includes("--handle-mail") ? ["--handle-mail"] : [])]);
    return 0;
  }
  const lock = openSync(path + ".lock", "a", 0o600);
  try {
    // flock inherits the same open file description. The kernel releases it even after a crash.
    const lockStatus = spawnSync("flock", [command === "status" ? "-n" : "-w1", "3"],
      { stdio: ["ignore", "ignore", "ignore", lock] }).status;
    if (command !== "status" && lockStatus !== 0) {
      console.error("Cannot lock the mailbox. Check for an existing watcher and WSL flock.");
      return 1;
    }
    if (command === "unpin") {
      if (existsSync(path)) unlinkSync(path);
      if (existsSync(healthPath)) unlinkSync(healthPath);
      console.log("Pin removed. Thread and mail retained.");
      return 0;
    }
    const saved = existsSync(path) ? state.parse(JSON.parse(readFileSync(path, "utf8"))) : null;
    if (command === "status") {
      console.log(saved ? describePin(slug, saved) : "No pin");
      if (saved) {
        console.log(lockStatus === 1 ? "Watcher lock held." : lockStatus === 0 ? "Watcher stopped." : "Lock state unknown.");
        console.log(describeHealth(loadHealth(healthPath)));
      }
      return 0;
    }
    if (command === "pin" && saved) {
      console.error(describePin(slug, saved));
      if (!saved.pending) console.error("Already pinned. Unpin explicitly before changing sessions.");
      return 1;
    }
    const box = mailbox(slug);
    const save = (pin: Pin) => writePrivate(path, JSON.stringify(pin) + "\n");
    if (command === "pin") {
      if (!(await box.poll())) {
        console.error("Codex wake is disabled or this mailbox uses another runner.");
        return 1;
      }
      const session = new Session(windowsFolder(box.folder));
      try {
        const thread = await session.start();
        const initial: Pin = { binding: box.binding, thread, seen: [] };
        // A rejected handshake has no previous pin to restore.
        const outcome = await deliver(initial, [], "Boxbook notifications enabled. Reply only ACK.",
          { save, send: session.send.bind(session) }, () => unlinkSync(path));
        if (outcome === "busy") {
          console.error("The new session is busy. Retry pin when idle.");
          return 1;
        }
        console.log(`Pinned [${slug}] to dedicated Codex thread ${thread}`);
      } finally {
        session.close();
      }
      return 0;
    }
    if ((!saved && !dry) || (saved && !box.fits(saved.binding))) {
      console.error("No matching pin. Check the mailbox and project before pinning.");
      return 1;
    }
    if (saved && saved.binding !== box.binding && !dry) save({ ...saved, binding: box.binding }); // bound to the key until now
    const pin: Pin = { thread: "", seen: [], ...saved, binding: box.binding };
    const health = loadHealth(healthPath);
    const poll = async () => {
      const result = await box.poll();
      health.checked = new Date().toISOString();
      return result;
    };
    let failures = 0;
    for (;;) {
      let session: Session | undefined;
      let cli: string;
      const connect = () => session ??= new Session(windowsFolder(box.folder));
      let delay = 30_000;
      try {
        const status = await tick(slug, pin, target ? {
          poll, save, target, handleMail: flags.includes("--handle-mail"),
          ready: () => {
            cli = codexExecutable();
            return true;
          },
          queue: (text) => queueNotice(target, text, cli),
        } : {
          poll, save,
          ready: () => connect().resume(pin.thread),
          send: (...args) => connect().send(...args),
          completed: (turn) => connect().completed(pin.thread, turn),
        }, dry);
        console.log(new Date().toISOString(), slug, status);
        health.status = status;
        delete health.retry;
        if (!dry) saveHealth(healthPath, health);
        failures = 0;
        if (once) return 0;
      } catch (err) {
        const retry = once ? null : retryAfter(err, ++failures, pin.pending, target);
        const reason = failureReason(err);
        health.status = retry ? "waiting" : "stopped";
        health.lastError = new Date().toISOString() + " " + reason;
        health.retry = retry ? new Date(Date.now() + retry).toISOString() : undefined;
        if (!dry) saveHealth(healthPath, health);
        if (!retry) throw err;
        delay = retry;
        console.error(`${reason}. Next check in ${delay / 1000}s.`);
      } finally {
        session?.close();
      }
      await sleep(delay);
    }
  } finally {
    closeSync(lock);
  }
}

// Handled failures need operator intervention. Let systemd restart only unexpected crashes.
main(process.argv.slice(2)).then((code) => { process.exitCode = code ? 78 : 0; }, (err) => {
  console.error(`${failureReason(err)}. Check status, sign-in, folder, runner and Codex CLI.`);
  process.exitCode = 78;
});
