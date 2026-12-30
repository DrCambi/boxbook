export type PeekHeader = {
  message_id: string;
  from: string;
  when: string;
  thread_id: string;
};

export type MailmanState = {
  targets: Record<string, string>;
  seen: Record<string, string[]>;
};

export type AgentApiInfo = {
  bin: string;
  prefix: string[];
};

export type MailEnv = {
  BOXBOOK_URL: string;
  BOXBOOK_AGENT_KEY: string;
  CF_ACCESS_CLIENT_ID?: string;
  CF_ACCESS_CLIENT_SECRET?: string;
  [key: string]: string | undefined;
};

export function parseEnvFile(text: string): Record<string, string>;
export function isAgentEnvFile(name: string): boolean;
export function defaultEnvDir(env?: Record<string, string | undefined>, home?: string): string;
export function defaultServiceTokenFile(env?: Record<string, string | undefined>, envDir?: string, home?: string): string;
export function defaultSidecarDir(env?: Record<string, string | undefined>, home?: string): string;
export function mergeAgentEnv(o: {
  serviceToken?: Record<string, string | undefined>;
  agentFile?: Record<string, string | undefined>;
  proc?: Record<string, string | undefined>;
}): Record<string, string>;
export function parseCard(text: string): { slug: string; place?: string; wake?: "off" | "claude-code" | "antigravity" | "codex" } | null;
export function shouldWatchAntigravity(o: { envWake?: string; cardWake?: string }): boolean;
export function parsePeek(text: string): PeekHeader[];
export function newMessages(seen: Set<string>, headers: PeekHeader[]): PeekHeader[];
export function pruneSeen(seen: Set<string>, headers: PeekHeader[]): void;
export function parseMcpResponse(status: number, contentType: string, rawText: string): string;
export function mailCallFetch(
  env: MailEnv,
  args: Record<string, unknown>,
  fetchImpl?: typeof fetch,
): Promise<string>;
export function antigravityWakePrompt(o: {
  slug: string;
  boxbookUrl: string;
  unread: number;
  headers?: PeekHeader[];
}): string;
export function parseState(raw: string | null | undefined): MailmanState;
export function serializeState(state: MailmanState): string;
export function targetFor(slug: string, state: MailmanState, envConvId?: string): string | undefined;
export const MAX_DELIVERY_FAILURES: number;
export function retryDelayMs(failures: number): number;
export function deliveryGate(
  fail: { count: number; nextAt: number; target?: string } | undefined,
  now: number,
  maxFailures?: number,
): "ok" | "wait" | "give-up";
export function resolveAgentApi(
  env?: Record<string, string | undefined>,
  o?: { home?: string; exists?: (path: string) => boolean; platform?: string },
): AgentApiInfo;
export function sendMessageArgv(o: { api: AgentApiInfo; conversationId: string; prompt: string; title?: string }): string[];
export function newConversationArgv(o: { api: AgentApiInfo; slug: string; prompt: string; model?: string }): string[];
export function getMetadataArgv(o: { api: AgentApiInfo; conversationId: string }): string[];
export function parseConversationId(output: string): string | undefined;
export function isMissingConversationError(text: string): boolean;
export function sidecarConfig(o: {
  node: string;
  script: string;
  envDir: string;
  serviceTokenFile: string;
  stateFile?: string;
}): {
  command: string;
  args: string[];
  restart_policy: "always";
  display_name: string;
  description: string;
};
export function installNextSteps(o: { envDir: string }): string[];
