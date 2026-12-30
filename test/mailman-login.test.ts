/** The pure logic behind `mailman login`. Run: npm test */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  type Login, type Pending, REFUSAL, authLink, authMode, envFileText, loginCommand, mergeMcpJson, needsRefresh, newState, parsePaste, portOf,
  redirectFor, refreshOutcome, signInEndedText, slugFromFolder,
} from "../src/mailman-login";

describe("the agent's address from its folder", () => {
  test("folder names become addresses boxbook_mail accepts", () => {
    assert.equal(slugFromFolder("/home/alex/projects/boxBook"), "boxbook");
    assert.equal(slugFromFolder("/srv/my_site"), "my-site");
    assert.equal(slugFromFolder("/srv/site.com/"), "site-com");
    assert.equal(slugFromFolder("--A  b--"), "a-b");
    assert.equal(slugFromFolder("C:\\Users\\alex\\Acme Website"), "acme-website");
    const long = slugFromFolder(`/srv/${"abcdefghi-".repeat(6)}`)!;
    assert.equal(long.length <= 40, true);
    assert.doesNotMatch(long, /-$/);
    assert.match(long, /^[a-z0-9][a-z0-9-]*$/);
  });
  test("too short, or the owner's mailbox, needs --slug", () => {
    assert.equal(slugFromFolder("/srv/x"), null);
    assert.equal(slugFromFolder("/srv/owner"), null);
    assert.equal(slugFromFolder("/srv/___"), null);
    assert.equal(slugFromFolder("/"), null);
  });
});

describe("the link", () => {
  test("state carries the listener's port", () => {
    assert.equal(newState("abc", 8976), "abc.8976");
    assert.equal(portOf("abc.8976"), 8976);
    for (const s of ["abc", "abc.80", "abc.99999", "abc.8976x", ""]) assert.equal(portOf(s), null, s);
  });
  test("the authorization link", () => {
    assert.equal(redirectFor("https://boxbook.example.com/", "acme-website"), "https://boxbook.example.com/mailman-login/acme-website");
    const u = new URL(authLink({ authorizationEndpoint: "https://team.example.com/authz", clientId: "c1", redirect: "https://boxbook.example.com/mailman-login/acme-website", challenge: "ch", state: "abc.8976", resource: "https://boxbook.example.com/mcp" }));
    assert.equal(u.origin + u.pathname, "https://team.example.com/authz");
    assert.deepEqual(Object.fromEntries(u.searchParams), {
      response_type: "code", client_id: "c1", redirect_uri: "https://boxbook.example.com/mailman-login/acme-website",
      code_challenge: "ch", code_challenge_method: "S256", state: "abc.8976", resource: "https://boxbook.example.com/mcp",
    });
  });
});

describe("what the owner pastes back", () => {
  const now = new Date("2026-12-10T12:00:00Z");
  const pending: Pending = { slug: "acme-website", client_id: "c1", verifier: "v", state: "st.8976", folder: "/srv/acme-website", url: "https://boxbook.example.com", created: "2026-12-10T11:50:00Z" };
  test("the copy line, the whole address, with stray spaces or quotes", () => {
    assert.deepEqual(parsePaste("st.8976:co:de", pending, now), { code: "co:de" });
    assert.deepEqual(parsePaste("https://boxbook.example.com/mailman-login/acme-website?code=co%3Ade&state=st.8976", pending, now), { code: "co:de" });
    assert.deepEqual(parsePaste("boxbook.example.com/mailman-login/acme-website?code=co%3Ade&state=st.8976", pending, now), { code: "co:de" });
    assert.deepEqual(parsePaste(`  "st.8976:co:de" \n`, pending, now), { code: "co:de" });
    assert.deepEqual(parsePaste("'st.8976:co:de'", pending, now), { code: "co:de" });
  });
  test("a line from another link, or nothing usable", () => {
    for (const text of ["other.8976:co:de", "https://boxbook.example.com/mailman-login/acme-website?code=c&state=other.8976", "st.8976:", "hello", ""]) {
      const r = parsePaste(text, pending, now);
      assert.ok("error" in r, text);
      assert.match(r.error, /doesn't match/, text);
    }
  });
  test("a link older than 15 minutes has lapsed", () => {
    const r = parsePaste("st.8976:co:de", { ...pending, created: "2026-12-10T11:44:00Z" }, now);
    assert.ok("error" in r);
    assert.match(r.error, /lapsed/);
  });
});

describe("refreshing", () => {
  const login = (left: number): Login => ({ url: "https://boxbook.example.com", client_id: "c1", access_token: "a", refresh_token: "r", expires_at: new Date(Date.parse("2026-12-10T12:00:00Z") + left * 1000).toISOString() });
  test("within a minute of expiry", () => {
    const now = new Date("2026-12-10T12:00:00Z");
    assert.equal(needsRefresh(login(61), now), false);
    assert.equal(needsRefresh(login(59), now), true);
    assert.equal(needsRefresh(login(-5), now), true);
    assert.equal(needsRefresh({ ...login(600), expires_at: "garbage" }, now), true);
  });
  test("only invalid_grant ends the sign-in", () => {
    assert.equal(refreshOutcome(200, { access_token: "a", refresh_token: "r", expires_in: 900 }), "ok");
    assert.equal(refreshOutcome(400, { error: "invalid_grant" }), "ended");
    assert.equal(refreshOutcome(401, { error: "invalid_client" }), "ended");
    assert.equal(refreshOutcome(400, { error: "invalid_request" }), "retry");
    assert.equal(refreshOutcome(200, { nothing: true }), "retry");
    assert.equal(refreshOutcome(500, null), "retry");
    assert.equal(refreshOutcome(null, null), "retry");
  });
});

describe("the files", () => {
  const entry = { tsx: "/opt/boxbook/node_modules/.bin/tsx", script: "/opt/boxbook/scripts/mailman.ts", envFile: "/home/alex/.config/boxbook/mailman-acme-website.env" };
  const server = { command: entry.tsx, args: [entry.script], env: { MAILMAN_ENV_FILE: entry.envFile, MCP_PROTOCOL_NEGOTIATION: "legacy" } };
  test(".mcp.json is created, merged, replaced, or left alone when it isn't JSON", () => {
    const made = mergeMcpJson(null, entry);
    assert.ok("text" in made);
    assert.deepEqual(JSON.parse(made.text), { mcpServers: { "boxbook-mail": server } });
    assert.match(made.text, /\n$/);
    const merged = mergeMcpJson(JSON.stringify({ mcpServers: { other: { command: "x" } }, extra: 1 }), entry);
    assert.ok("text" in merged);
    assert.deepEqual(JSON.parse(merged.text), { mcpServers: { other: { command: "x" }, "boxbook-mail": server }, extra: 1 });
    const replaced = mergeMcpJson(JSON.stringify({ mcpServers: { "boxbook-mail": { command: "old" } } }), entry);
    assert.ok("text" in replaced);
    assert.deepEqual(JSON.parse(replaced.text).mcpServers["boxbook-mail"], server);
    for (const bad of ["{ not json", "[]", '"text"', '{"mcpServers": []}']) assert.ok("error" in mergeMcpJson(bad, entry), bad);
  });
  test("the env file gets its three values and keeps everything else", () => {
    const set = { BOXBOOK_URL: "https://boxbook.example.com", BOXBOOK_AGENT_KEY: "bba_new", BOXBOOK_AGENT_DIR: "/srv/acme website" };
    assert.equal(envFileText("", set), "BOXBOOK_URL=https://boxbook.example.com\nBOXBOOK_AGENT_KEY=bba_new\nBOXBOOK_AGENT_DIR=/srv/acme website\n");
    const out = envFileText("# acme\nBOXBOOK_AGENT_KEY=bba_old\nMAILMAN_WAKE=off\nexport BOXBOOK_URL='http://old'\n\n\n", set);
    assert.equal(out, "# acme\nBOXBOOK_AGENT_KEY=bba_new\nMAILMAN_WAKE=off\nBOXBOOK_URL=https://boxbook.example.com\nBOXBOOK_AGENT_DIR=/srv/acme website\n");
  });
  test("a service token in the env file wins; else a sign-in; else neither", () => {
    assert.equal(authMode({ CF_ACCESS_CLIENT_ID: "i", CF_ACCESS_CLIENT_SECRET: "s" }, true), "service");
    assert.equal(authMode({ CF_ACCESS_CLIENT_ID: "i" }, true), "login");
    assert.equal(authMode({}, true), "login");
    assert.equal(authMode({}, false), "plain");
  });
});

describe("words", () => {
  test("the command and the sign-in-ended line", () => {
    const cmd = loginCommand({ checkout: "/opt/boxbook", folder: "/srv/acme website", slug: "acme-website" });
    assert.equal(cmd, "npm --prefix /opt/boxbook run mailman -- login --dir '/srv/acme website' --slug acme-website");
    assert.equal(signInEndedText(cmd), `Boxbook sign-in ended. Ask your user to sign in again: run \`${cmd}\``);
    assert.equal(REFUSAL, "opens only boxbook_mail");
  });
});
