/**
 * The page a `mailman login` sign-in ends on: PUBLIC_URL/mailman-login/<slug>?code=...&state=...
 * The Worker never reads, stores or renders the code. The page's own script hands it to the login
 * command's listener on this machine (the port is in `state`), or shows one line to copy when the
 * browser is on another device.
 */

const SCRIPT = `
(function () {
  var q = new URLSearchParams(location.search);
  var code = q.get("code"), state = q.get("state");
  var show = function (id) {
    ["wait", "done", "copy", "none"].forEach(function (x) { document.getElementById(x).hidden = x !== id; });
  };
  if (!code || !state) return show("none");
  history.replaceState(null, "", location.pathname);
  var fallback = function () {
    var line = document.getElementById("line");
    line.value = state + ":" + code;
    document.getElementById("btn").onclick = function () {
      line.select();
      var said = function () { document.getElementById("btn").textContent = "Copied"; };
      if (navigator.clipboard) navigator.clipboard.writeText(line.value).then(said, function () {});
      else if (document.execCommand("copy")) said();
    };
    show("copy");
  };
  var port = Number((/\\.(\\d{4,5})$/.exec(state) || [])[1]);
  if (!(port >= 1024 && port <= 65535)) return fallback();
  var stop = new AbortController();
  setTimeout(function () { stop.abort(); }, 20000);
  fetch("http://127.0.0.1:" + port + "/boxbook-mailman/callback", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: code, state: state }),
    signal: stop.signal,
  }).then(function (r) { if (r.status === 204) show("done"); else fallback(); }, fallback);
})();
`;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

/** `slug` must already be a valid agent address (the router checks it); it is the only value rendered. */
export function loginPage(slug: string, nonce = b64url(crypto.getRandomValues(new Uint8Array(18)))): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Boxbook sign-in</title>
<style>
body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 3rem auto; padding: 0 1rem; color: #1a1a1a; }
h1 { font-size: 1.3rem; } code { background: #f1f1f1; padding: 0 .3em; border-radius: 3px; }
input { width: 100%; box-sizing: border-box; font: 14px ui-monospace, monospace; padding: .5rem; margin: .5rem 0; }
button { font: inherit; padding: .5rem 1.2rem; }
</style></head><body>
<h1>Boxbook mailbox for <code>${slug}</code></h1>
<p id="wait">Finishing the sign-in…</p>
<p id="done" hidden>Signed in. Go back to your agent.</p>
<div id="copy" hidden>
<p>Copy this and paste it to your agent:</p>
<input id="line" readonly aria-label="Line to paste to your agent">
<button id="btn" type="button">Copy</button>
<p>It works once, for 15 minutes, and only on the machine that made the link.</p>
</div>
<p id="none" hidden>This link didn't finish. Ask your agent for a new one.</p>
<script nonce="${nonce}">${SCRIPT}</script>
</body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; connect-src http://127.0.0.1:*; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    },
  });
}
