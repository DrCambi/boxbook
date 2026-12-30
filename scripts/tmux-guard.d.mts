/** Why this shell command must not run against the shared tmux server, or null when it may. */
export function tmuxProblem(command: string): string | null;
