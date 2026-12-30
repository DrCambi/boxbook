/** Locate the Windows CLI on demand. WSL services can outlive the WindowsApps directory in PATH. */
import { execFileSync, spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";
import { CodexUnavailable, UncertainDelivery } from "../src/codex-mailman";

function installedPackage(): string {
  const options = { encoding: "utf8", windowsHide: true, timeout: 10_000, stdio: "pipe" } as const;
  const folder = execFileSync("powershell.exe", [
    "-NoProfile", "-NonInteractive", "-Command",
    "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); (Get-AppxPackage -Name OpenAI.Codex).InstallLocation",
  ], options).trim();
  if (!win32.isAbsolute(folder) || /[\r\n]/.test(folder)) throw new CodexUnavailable();
  return execFileSync("wslpath", ["-u", win32.join(folder, "app", "resources", "codex.exe")], options).trim();
}

function executable(file: string) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function codexExecutable(path = process.env.PATH ?? "", discover = installedPackage): string {
  for (const dir of path.split(":")) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, "codex.exe");
    if (executable(file)) return file;
  }
  try {
    const file = discover();
    if (isAbsolute(file) && executable(file)) return file;
  } catch {
    // PowerShell or the package may be unavailable while Windows is updating.
  }
  throw new CodexUnavailable("Codex CLI unavailable");
}

/** Once a child exists even a nonzero exit can mean the message was already queued. */
export function queueNotice(target: string, text: string, file: string) {
  const result = spawnSync(file, ["queue", "--thread", target, "--message", text, "--resume"],
    { windowsHide: true, timeout: 30_000, encoding: "utf8" });
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (!result.pid && code && ["ENOENT", "EACCES", "EAGAIN", "ENOMEM"].includes(code)) {
    throw new CodexUnavailable(code);
  }
  if (result.error || result.status !== 0) throw new UncertainDelivery();
  if (result.stderr.trim()) console.warn("Queue accepted with a warning. Automatic resume unconfirmed. Check the destination chat.");
}
