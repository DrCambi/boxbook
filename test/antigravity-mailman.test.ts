/**
 * Antigravity sidecar mailman tests: pure helpers + offline stateless /mcp protocol round-trip
 * against the local Worker and D1. Run: npm test
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import worker from "../src/index";
import { hashToken, newAgentKey } from "../src/tokens";
import {
  MAX_DELIVERY_FAILURES, antigravityWakePrompt, defaultEnvDir, defaultServiceTokenFile, defaultSidecarDir,
  deliveryGate, getMetadataArgv, installNextSteps, isAgentEnvFile, isMissingConversationError, mailCallFetch, mergeAgentEnv,
  newConversationArgv, newMessages, parseCard, parseConversationId, parseEnvFile,
  parseMcpResponse, parsePeek, parseState, pruneSeen, resolveAgentApi, retryDelayMs,
  sendMessageArgv, serializeState, shouldWatchAntigravity, sidecarConfig, targetFor,
} from "../scripts/mailman-antigravity.mjs";
import { BASE, accessEnv } from "./helpers";

const PEEK = [
  "2 unread",
  "msg_b · from owner:alex@example.com · Thu, Oct 1, 9:05 AM · thread msg_a",
  "msg_a · from acme-website · Thu, Oct 1, 9:00 AM · thread msg_a",
].join("\n");

describe("antigravity mailman: pure decisions", () => {
  test("parseEnvFile, isAgentEnvFile, and default paths", () => {
    const parsed = parseEnvFile("# comment\nexport BOXBOOK_URL='https://boxbook.example.com'\nBOXBOOK_AGENT_KEY=\"bba_123\"\n");
    assert.deepEqual(parsed, { BOXBOOK_URL: "https://boxbook.example.com", BOXBOOK_AGENT_KEY: "bba_123" });

    assert.equal(isAgentEnvFile("mailman.env"), true);
    assert.equal(isAgentEnvFile("mailman-acme-website-gemini.env"), true);
    assert.equal(isAgentEnvFile("service-token.env"), false);
    assert.equal(isAgentEnvFile("mailman-.env"), false);
    assert.equal(isAgentEnvFile("mailman-Acme.env"), false);

    assert.equal(defaultEnvDir({}, "/home/you"), join("/home/you", ".config", "boxbook"));
    assert.equal(defaultEnvDir({ MAILMAN_ENV_DIR: "~/custom-boxbook" }, "/home/you"), "/home/you/custom-boxbook");
    assert.equal(defaultServiceTokenFile({}, "/home/you/.config/boxbook", "/home/you"), join("/home/you/.config/boxbook", "service-token.env"));
    assert.equal(defaultServiceTokenFile({ MAILMAN_SERVICE_TOKEN_FILE: "~/secrets/svc.env" }, "/x", "/home/you"), "/home/you/secrets/svc.env");
    assert.equal(defaultSidecarDir({}, "/home/you"), join("/home/you", ".gemini", "config", "sidecars", "boxbook-mailman"));
  });

  test("mergeAgentEnv pulls only CF_ACCESS_CLIENT_* from service-token.env and prevents proc env from overriding agent files", () => {
    const merged = mergeAgentEnv({
      serviceToken: {
        CF_ACCESS_CLIENT_ID: "svc.access",
        CF_ACCESS_CLIENT_SECRET: "cfast_secret",
        BOXBOOK_AGENT_KEY: "bba_should_not_leak",
        UNRELATED_VAR: "nope",
      },
      agentFile: {
        BOXBOOK_URL: "https://boxbook.example.com",
        BOXBOOK_AGENT_KEY: "bba_gemini",
      },
      proc: {
        BOXBOOK_URL: "https://override.example.com",
        BOXBOOK_AGENT_KEY: "bba_wrong_agent",
        MAILMAN_WAKE: "off",
        ANTIGRAVITY_CONVERSATION_ID: "conv-wrong",
        ANTIGRAVITY_MODEL: "wrong-model",
        CF_ACCESS_CLIENT_ID: "proc-override.access",
      },
    });
    assert.deepEqual(merged, {
      CF_ACCESS_CLIENT_ID: "svc.access",
      CF_ACCESS_CLIENT_SECRET: "cfast_secret",
      BOXBOOK_URL: "https://boxbook.example.com",
      BOXBOOK_AGENT_KEY: "bba_gemini",
    });
    assert.equal("UNRELATED_VAR" in merged, false);
    assert.equal("MAILMAN_WAKE" in merged, false);
    assert.equal("ANTIGRAVITY_CONVERSATION_ID" in merged, false);
    assert.equal("ANTIGRAVITY_MODEL" in merged, false);

    // Fallback to proc CF_ACCESS_CLIENT_* only when serviceToken doesn't define it.
    const fallback = mergeAgentEnv({
      serviceToken: {},
      agentFile: { BOXBOOK_URL: "https://boxbook.example.com", BOXBOOK_AGENT_KEY: "bba_gemini" },
      proc: { CF_ACCESS_CLIENT_ID: "proc.access", CF_ACCESS_CLIENT_SECRET: "cfast_proc", BOXBOOK_AGENT_KEY: "bba_other" },
    });
    assert.deepEqual(fallback, {
      CF_ACCESS_CLIENT_ID: "proc.access",
      CF_ACCESS_CLIENT_SECRET: "cfast_proc",
      BOXBOOK_URL: "https://boxbook.example.com",
      BOXBOOK_AGENT_KEY: "bba_gemini",
    });
  });

  test("parseCard and shouldWatchAntigravity separate Antigravity agents and honor /settings wake toggle", () => {
    assert.deepEqual(parseCard("[acme-gemini] Acme Gemini · Antigravity · /home/you/acme · approved · wake antigravity"), {
      slug: "acme-gemini",
      place: "/home/you/acme",
      wake: "antigravity",
    });
    assert.deepEqual(parseCard("[acme-claude] Acme · Claude Code · wake antigravity · /home/you/acme · approved"), {
      slug: "acme-claude",
      place: "/home/you/acme",
    });

    assert.equal(shouldWatchAntigravity({ cardWake: "antigravity" }), true);
    assert.equal(shouldWatchAntigravity({ envWake: "auto", cardWake: "antigravity" }), true);
    assert.equal(shouldWatchAntigravity({ cardWake: "claude-code" }), false);
    assert.equal(shouldWatchAntigravity({ envWake: "CODEX", cardWake: "antigravity" }), false);
    assert.equal(shouldWatchAntigravity({ envWake: "gemini", cardWake: "codex" }), false);
    assert.equal(shouldWatchAntigravity({ cardWake: "off" }), false);
    assert.equal(shouldWatchAntigravity({ envWake: "off", cardWake: "antigravity" }), false);
    assert.equal(shouldWatchAntigravity({ envWake: "claude-code", cardWake: "antigravity" }), false);
    assert.equal(shouldWatchAntigravity({ envWake: "gemini", cardWake: "claude-code" }), true);
    assert.equal(shouldWatchAntigravity({ envWake: "gemini", cardWake: "off" }), false);
  });

  test("parsePeek, newMessages, pruneSeen, and state persistence prevent duplicate re-wakes", () => {
    const headers = parsePeek(PEEK);
    assert.deepEqual(headers.map((h) => h.message_id), ["msg_b", "msg_a"]);

    const state = parseState(serializeState({ targets: { "acme-gemini": "11111111-1111-1111-1111-111111111111" }, seen: { "acme-gemini": ["msg_a", "msg_old"] } }));
    assert.equal(targetFor("acme-gemini", state, "env-fallback"), "11111111-1111-1111-1111-111111111111");
    assert.equal(targetFor("other", state, "env-fallback"), "env-fallback");

    const seen = new Set(state.seen["acme-gemini"]);
    assert.deepEqual(newMessages(seen, headers).map((h) => h.message_id), ["msg_b"]);
    pruneSeen(seen, headers);
    assert.deepEqual([...seen], ["msg_a"]);
    assert.deepEqual(parseState("{bad json"), { targets: {}, seen: {} });
  });

  test("antigravityWakePrompt includes only slug, unread count, URL, message IDs, and senders without owner email", () => {
    const headers = parsePeek(PEEK);
    const prompt = antigravityWakePrompt({
      slug: "acme-gemini",
      boxbookUrl: "https://boxbook.example.com/",
      unread: 2,
      headers,
    });
    assert.doesNotMatch(prompt, /[\r\n]/);
    assert.match(prompt, /\[acme-gemini\] \(2 unread at https:\/\/boxbook\.example\.com: msg_b from owner, msg_a from acme-website\)/);
    assert.doesNotMatch(prompt, /alex@example\.com/);
    assert.match(prompt, /boxbook_mail/);
    assert.doesNotMatch(prompt, /bba_/);
    assert.doesNotMatch(prompt, /cfast_/);

    const many = Array.from({ length: 7 }, (_, i) => ({ message_id: `msg_${i}`, from: "acme-website", when: "now", thread_id: `msg_${i}` }));
    const capped = antigravityWakePrompt({ slug: "acme-gemini", boxbookUrl: "https://boxbook.example.com", unread: 7, headers: many });
    assert.match(capped, /\(\+2 more\)/);
    assert.doesNotMatch(capped, /msg_6/);
  });

  test("agentapi argv builders, conversation ID parser, missing-conversation check, backoff, and sidecarConfig", () => {
    const winApi = resolveAgentApi({}, { home: "C:\\Users\\you", platform: "win32", exists: (p) => p.endsWith("agy.exe") });
    assert.deepEqual(winApi, { bin: join("C:\\Users\\you", ".gemini", "bin", "agy.exe"), prefix: ["agentapi"] });

    const envApi = resolveAgentApi({ ANTIGRAVITY_AGENTAPI_EXE: "/opt/agy" }, { platform: "linux", exists: () => false });
    assert.deepEqual(envApi, { bin: "/opt/agy", prefix: ["agentapi"] });

    assert.deepEqual(
      sendMessageArgv({ api: winApi, conversationId: "conv-1", prompt: "Wake up" }),
      ["agentapi", "send-message", "--title=Boxbook mail", "conv-1", "Wake up"],
    );
    const customSend = sendMessageArgv({ api: winApi, conversationId: "conv-1", prompt: "Wake up", title: "Boxbook mail [acme-gemini]" });
    assert.deepEqual(customSend, ["agentapi", "send-message", "--title=Boxbook mail [acme-gemini]", "conv-1", "Wake up"]);
    assert.equal(customSend.includes("--as-user"), false);
    assert.deepEqual(
      newConversationArgv({ api: winApi, slug: "acme-gemini", prompt: "Wake up" }),
      ["agentapi", "new-conversation", "--title=Boxbook mail [acme-gemini]", "Wake up"],
    );
    assert.deepEqual(getMetadataArgv({ api: winApi, conversationId: "conv-1" }), ["agentapi", "get-conversation-metadata", "conv-1"]);

    assert.equal(parseConversationId('{"conversationId":"11111111-2222-3333-4444-555555555555"}'), "11111111-2222-3333-4444-555555555555");
    assert.equal(parseConversationId("no id"), undefined);

    assert.equal(isMissingConversationError('rpc error: code = NotFound desc = not_found: trajectory not found: 00000000-0000-0000-0000-000000000000'), true);
    assert.equal(isMissingConversationError("connection refused"), false);

    assert.equal(retryDelayMs(0), 0);
    assert.equal(retryDelayMs(1), 60_000);
    assert.equal(retryDelayMs(2), 120_000);
    assert.equal(retryDelayMs(5), 300_000);

    assert.equal(deliveryGate(undefined, 1000), "ok");
    assert.equal(deliveryGate({ count: 0, nextAt: 2000 }, 1000), "ok");
    assert.equal(deliveryGate({ count: 1, nextAt: 2000 }, 1000), "wait");
    assert.equal(deliveryGate({ count: 1, nextAt: 2000 }, 2000), "ok");
    assert.equal(deliveryGate({ count: MAX_DELIVERY_FAILURES - 1, nextAt: 2000 }, 2000), "ok");
    assert.equal(deliveryGate({ count: MAX_DELIVERY_FAILURES, nextAt: 2000 }, 1000), "give-up");
    assert.equal(deliveryGate({ count: MAX_DELIVERY_FAILURES, nextAt: 2000 }, 9_999_999), "give-up");

    const cfg = sidecarConfig({
      node: "/usr/bin/node",
      script: "/home/you/.gemini/config/sidecars/boxbook-mailman/mailman.mjs",
      envDir: "/home/you/.config/boxbook",
      serviceTokenFile: "/home/you/.config/boxbook/service-token.env",
    });
    assert.equal(cfg.restart_policy, "always");
    assert.deepEqual(cfg.args, [
      "/home/you/.gemini/config/sidecars/boxbook-mailman/mailman.mjs",
      "--env-dir",
      "/home/you/.config/boxbook",
      "--service-token-file",
      "/home/you/.config/boxbook/service-token.env",
    ]);
  });

  test("parseMcpResponse handles JSON, SSE, HTTP errors, JSON-RPC errors, and tool isError", () => {
    assert.equal(parseMcpResponse(200, "application/json", JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "0 unread" }] } })), "0 unread");
    assert.equal(
      parseMcpResponse(200, "text/event-stream", 'event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"1 unread"}]}}\n\n'),
      "1 unread",
    );
    assert.throws(() => parseMcpResponse(401, "text/plain", "Unauthorized\ndetail"), /HTTP 401: Unauthorized/);
    assert.throws(() => parseMcpResponse(200, "application/json", JSON.stringify({ jsonrpc: "2.0", error: { message: "bad call" } })), /bad call/);
    assert.throws(
      () => parseMcpResponse(200, "application/json", JSON.stringify({ jsonrpc: "2.0", result: { isError: true, content: [{ type: "text", text: "Agent revoked.\nmore" }] } })),
      /Agent revoked\./,
    );
  });
});

describe("antigravity mailman: what install tells the user to do next", () => {
  test("names the Automations switch and the one-time approval of the key file read", () => {
    const lines = installNextSteps({ envDir: "/home/alex/.config/boxbook" });
    const text = lines.join("\n");
    assert.match(text, /Automations/);
    assert.match(text, /Boxbook Mailman/);
    // Without this approval a wake stops on a permission prompt nobody is there to answer.
    assert.match(text, /always/i);
    assert.match(text, /\/home\/alex\/\.config\/boxbook/);
    assert.match(text, /mailman-<slug>\.env/);
  });

  test("names the mail tool, which Antigravity also asks about, and warns against allowing the whole folder", () => {
    const text = installNextSteps({ envDir: "/home/alex/.config/boxbook" }).join("\n");
    assert.match(text, /boxbook_mail/);
    assert.match(text, /only that file/i);
  });

  test("never points the agent at the service token file", () => {
    const text = installNextSteps({ envDir: "/home/alex/.config/boxbook" }).join("\n");
    assert.doesNotMatch(text, /service-token/);
  });
});

describe("antigravity mailman: offline stateless /mcp protocol against local Worker", () => {
  const OWNER = "alex@example.com";
  let t: Awaited<ReturnType<typeof accessEnv>>;
  let agentKey: string;

  before(async () => {
    t = await accessEnv("antigravity-mailman");
    // Provision workspace for OWNER.
    const initRes = await worker.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": await t.jwt(OWNER), "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "boxbook_overview", arguments: {} } }),
      }),
      t.env,
    );
    assert.equal(initRes.status, 200);
    await initRes.text();

    agentKey = newAgentKey();
    await t.env.DB.prepare(
      "INSERT INTO agents (id, workspace, slug, name, kind, purpose, place, key_hash, created_at, approved_at, wake_runner) VALUES ('agt_ag1', 'alex', 'acme-website-gemini', 'Acme Gemini', 'antigravity', 'Repo helper', '/home/you/acme', ?1, '2026-10-01T00:00:00Z', '2026-10-01T00:00:00Z', 'antigravity')",
    )
      .bind(await hashToken(agentKey))
      .run();

    // Send a mail from owner with a distinct subject and body to verify neither leaks into the wake prompt.
    const mailRes = await worker.fetch(
      new Request(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": await t.jwt(OWNER), "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "boxbook_mail",
            arguments: {
              action: "send",
              to: "acme-website-gemini",
              subject: "SECRET_SUBJECT_DO_NOT_LEAK",
              body: "SECRET_BODY_DO_NOT_LEAK",
            },
          },
        }),
      }),
      t.env,
    );
    assert.equal(mailRes.status, 200);
    await mailRes.text();
  });

  after(() => t.dispose());

  test("mailCallFetch reads card & unread peek via Worker without leaking subject, body, or keys into wake prompt", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const localFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers as HeadersInit);
      seenHeaders.push(Object.fromEntries(headers.entries()));
      // Simulate Cloudflare Access validating CF-Access-Client-Id/Secret and attaching the service-token JWT.
      headers.set("Cf-Access-Jwt-Assertion", await t.jwt(null));
      return worker.fetch(new Request(String(input), { method: init?.method, headers, body: init?.body }), t.env);
    };

    const env = {
      BOXBOOK_URL: BASE,
      BOXBOOK_AGENT_KEY: agentKey,
      CF_ACCESS_CLIENT_ID: "test-svc.access",
      CF_ACCESS_CLIENT_SECRET: "cfast_test_secret",
    };

    const cardText = await mailCallFetch(env, { action: "me" }, localFetch);
    const card = parseCard(cardText);
    assert.equal(card?.slug, "acme-website-gemini");
    assert.equal(card?.wake, "antigravity");
    assert.equal(shouldWatchAntigravity({ cardWake: card?.wake }), true);

    assert.equal(seenHeaders[0]["authorization"], `Bearer ${agentKey}`);
    assert.equal(seenHeaders[0]["cf-access-client-id"], "test-svc.access");
    assert.equal(seenHeaders[0]["cf-access-client-secret"], "cfast_test_secret");

    const peekText = await mailCallFetch(env, { action: "peek", limit: 50 }, localFetch);
    const headers = parsePeek(peekText);
    assert.equal(headers.length, 1);
    assert.equal(headers[0].from, `owner:${OWNER}`);

    const prompt = antigravityWakePrompt({ slug: card!.slug, boxbookUrl: BASE, unread: 1, headers });
    assert.match(prompt, new RegExp(headers[0].message_id));
    assert.match(prompt, /from owner\b/);
    assert.doesNotMatch(prompt, /alex@example\.com/);
    assert.doesNotMatch(prompt, /SECRET_SUBJECT_DO_NOT_LEAK/);
    assert.doesNotMatch(prompt, /SECRET_BODY_DO_NOT_LEAK/);
    assert.doesNotMatch(prompt, new RegExp(agentKey));
    assert.doesNotMatch(prompt, /cfast_test_secret/);

    // Turning wake off in D1 (as /settings does) stops the sidecar from watching it.
    await t.env.DB.prepare("UPDATE agents SET wake_runner = 'off' WHERE slug = 'acme-website-gemini'").run();
    const offCard = parseCard(await mailCallFetch(env, { action: "me" }, localFetch));
    assert.equal(offCard?.wake, "off");
    assert.equal(shouldWatchAntigravity({ cardWake: offCard?.wake }), false);
  });
});
