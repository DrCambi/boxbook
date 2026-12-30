/** Optional WSL user service. Only public launch arguments and local runner switches belong in it. */
import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cleanPath, sdQuote } from "../src/waker";
import { writePrivate } from "./login-file";

export function codexUnit(repo: string, node: string, args: string[], env: NodeJS.ProcessEnv): string {
  const exec = [node, "--import", "tsx", "scripts/mailman-codex.ts", ...args];
  const vars = ["PATH=" + cleanPath(env.PATH ?? "/usr/local/bin:/usr/bin:/bin")];
  for (const key of ["BOXBOOK_CONFIG_DIR", "MAILMAN_WAKE", "WAKER_DISABLE", "WAKER_ONLY"]) {
    if (env[key]) vars.push(key + "=" + (key === "BOXBOOK_CONFIG_DIR" ? resolve(env[key]) : env[key]));
  }
  if ([repo, ...exec, ...vars].some((s) => /[\r\n]/.test(s))) throw new Error("Invalid service setting");
  return [
    "[Unit]",
    "Description=Boxbook Codex mailman",
    "After=network-online.target",
    "",
    "[Service]",
    "Type=exec",
    "WorkingDirectory=" + repo.replace(/%/g, "%%"),
    "ExecStart=" + exec.map((a) => sdQuote(a, true)).join(" "),
    ...vars.map((v) => "Environment=" + sdQuote(v, false)),
    "Restart=on-failure",
    "RestartPreventExitStatus=78",
    "RestartSec=30",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function installCodex(slug: string, args: string[]) {
  const unit = "boxbook-codex-" + slug + ".service";
  const dir = join(homedir(), ".config/systemd/user");
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  mkdirSync(dir, { recursive: true });
  writePrivate(join(dir, unit), codexUnit(repo, process.execPath, args, process.env));
  for (const a of [["daemon-reload"], ["enable", unit], ["restart", unit]]) {
    execFileSync("systemctl", ["--user", ...a], { stdio: "inherit" });
  }
  console.log(`Started ${unit}. Check journalctl --user -u ${unit} -f`);
}
