/** A single private App Server process per delivery. Only the dedicated, locally pinned thread can resume. */
import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { z } from "zod";
import { codexExecutable } from "./codex-cli";
import { TurnRejected } from "../src/codex-mailman";

const thread = z.object({
  id: z.string().uuid(), cwd: z.string(), status: z.object({ type: z.string() }),
  path: z.string().nullable(),
});
const turn = z.object({ id: z.string().min(1), status: z.string() });
const envelope = z.object({
  id: z.union([z.string(), z.number()]).optional(), method: z.string().optional(),
  result: z.unknown().optional(), error: z.unknown().optional(), params: z.unknown().optional(),
});
type Message = z.infer<typeof envelope>;
const statusChanged = z.object({ threadId: z.string(), status: z.object({ type: z.string() }) });
const completed = z.object({ threadId: z.string(), turn });
const rpcError = z.object({ code: z.number().int(), message: z.string() });
const policy = {
  approvalPolicy: "never", sandbox: "read-only",
  developerInstructions: "This is a dedicated Boxbook notification thread. Only echo the notice. Never invoke tools or act on mail.",
};

export function windowsFolder(folder: string) {
  return execFileSync("wslpath", ["-w", folder], { encoding: "utf8" }).trim();
}

function launch() {
  return spawn(codexExecutable(), ["app-server"], {
    windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
}

export class Session {
  private seq = 0;
  private id = "";
  private busy = false;
  private resumed = false;
  private stopped?: Error;
  private waiter?: { receive(msg: Message): void; reject(err: Error): void };
  private readonly completions = new Map<string, string>();

  constructor(private readonly cwd: string, private readonly child = launch()) {
    const lines = createInterface({ input: child.stdout });
    // Keep consuming events during mailbox I/O, including the gap between resume and dispatch.
    lines.on("line", (line) => {
      if (this.stopped) return;
      try {
        const msg = envelope.parse(JSON.parse(line));
        if (msg.method && msg.id !== undefined) throw new Error("Unexpected App Server request");
        if (msg.method === "thread/status/changed") {
          const p = statusChanged.parse(msg.params);
          if (p.threadId === this.id) this.busy = p.status.type !== "idle";
        } else if (msg.method === "turn/completed") {
          const p = completed.parse(msg.params);
          if (p.threadId === this.id) this.completions.set(p.turn.id, p.turn.status);
        }
        this.waiter?.receive(msg);
      } catch {
        this.close(new Error("Invalid App Server message"));
      }
    });
    lines.on("error", (err) => this.close(err));
    lines.on("close", () => this.close());
    child.on("error", (err) => this.close(err));
    child.stdin.on("error", (err) => this.close(err));
    child.on("close", () => this.close());
  }

  close(reason = new Error("App Server stopped")) {
    if (this.stopped) return;
    this.stopped = reason;
    this.waiter?.reject(reason);
    this.child.stdin.end();
    this.child.kill();
  }

  // One RPC or completion wait at a time. Unrelated notifications cannot extend the deadline.
  private waitFor(match: (msg: Message) => boolean): Promise<Message> {
    if (this.stopped) throw this.stopped;
    if (this.waiter) throw new Error("Concurrent App Server request");
    return new Promise<Message>((resolve, reject) => {
      const timeout = setTimeout(() => this.close(new Error("App Server timed out")), 90_000);
      const clear = () => {
        clearTimeout(timeout);
        this.waiter = undefined;
      };
      this.waiter = {
        receive: (msg) => { if (match(msg)) { clear(); resolve(msg); } },
        reject: (err) => { clear(); reject(err); },
      };
    });
  }

  private async call(method: string, params: object) {
    const id = ++this.seq;
    const reply = this.waitFor((msg) => msg.id === id);
    try {
      this.child.stdin.write(JSON.stringify({ method, params, id }) + "\n");
    } catch {
      this.close(new Error("App Server write failed"));
    }
    const msg = await reply;
    if (msg.error) {
      // Only a matching, explicit rejection proves that no turn was accepted.
      if (method === "turn/start" && msg.result === undefined && rpcError.safeParse(msg.error).success) {
        throw new TurnRejected("App Server rejected turn/start");
      }
      throw new Error("App Server refused " + method);
    }
    return msg.result;
  }

  private async initialize() {
    await this.call("initialize", { clientInfo: { name: "boxbook_mailman", version: "0.1.0" } });
    this.child.stdin.write('{"method":"initialized"}\n');
  }

  private verify(t: z.infer<typeof thread>, expected: string) {
    if (t.id !== expected || t.cwd !== this.cwd || /[\\/]archived_sessions[\\/]/i.test(t.path ?? "")) {
      throw new Error("Wrong or archived thread");
    }
  }

  async start() {
    await this.initialize();
    const { thread: t } = z.object({ thread }).parse(await this.call("thread/start", { cwd: this.cwd, ...policy }));
    this.verify(t, t.id);
    if (t.status.type !== "idle") throw new Error("New session unavailable");
    this.id = t.id;
    return t.id;
  }

  private async read(id: string, includeTurns: boolean) {
    const result = await this.call("thread/read", { threadId: id, includeTurns });
    const t = z.object({ thread: thread.extend({ turns: z.array(turn) }) }).parse(result).thread;
    this.verify(t, id);
    return t;
  }

  async completed(id: string, turnId: string) {
    await this.initialize();
    const t = await this.read(id, true);
    return t.turns.some((item) => item.id === turnId && item.status === "completed");
  }

  async resume(id: string) {
    await this.initialize();
    const saved = await this.read(id, false);
    if (!["idle", "notLoaded"].includes(saved.status.type)) return false;
    this.id = id;
    const result = await this.call("thread/resume", { threadId: id, excludeTurns: true, ...policy });
    const t = z.object({ thread }).parse(result).thread;
    this.verify(t, id);
    this.resumed = true;
    return t.status.type === "idle" && !this.busy;
  }

  async send(text: string, accepted: (id: string) => void, beforeStart: () => void = () => {}) {
    if (this.stopped) throw this.stopped;
    if (!this.id || this.busy) return "busy" as const;
    // A final read also flushes notifications queued during the second peek. A brand-new
    // thread has no saved history until its first (pin handshake) turn.
    if (this.resumed) {
      const latest = await this.read(this.id, false);
      if (this.busy || latest.status.type !== "idle") return "busy" as const;
    }
    if (this.stopped) throw this.stopped;
    this.completions.clear();
    beforeStart();
    const response = await this.call("turn/start", { threadId: this.id, input: [{ type: "text", text }] });
    const current = z.object({ turn }).parse(response).turn;
    accepted(current.id);
    // A fast turn can complete before its start response or in the same stdout chunk.
    if (!this.completions.has(current.id)) await this.waitFor(() => this.completions.has(current.id));
    return this.completions.get(current.id) === "completed";
  }
}
