// Offline tests for web-search: host check, block flag, queue, block detection, result
// extraction, redirect resolution, Xvfb lifecycle, and the tool/command registration.
// Google is never contacted: pages are served from fixtures with Playwright's page.route.
// The live check against real Google is test-final.mjs.
// Run: node --experimental-strip-types web-search/test.mjs
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const tmp = mkdtempSync(join(tmpdir(), "web-search-test-"));
process.env.PI_WEB_SEARCH_BLOCK_FILE = join(tmp, "blocked.json"); // before core.ts loads
const core = await import("./core.ts");
const { chromium } = await import("playwright");
const factory = (await import("./index.ts")).default;

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log("isGoogleHost:");
for (const h of ["www.google.com", "google.com", "google.ca", "www.google.co.uk", "www.google.com.br"])
  ok(`accepts ${h}`, core.isGoogleHost(h));
for (const h of ["google.attacker.com", "x.google.evil.com", "evilgoogle.com", "google.com.evil.io", "accounts.google.com"])
  ok(`rejects ${h}`, !core.isGoogleHost(h));

console.log("block flag:");
const f = join(tmp, "flag.json");
ok("no flag at first", core.readBlock(f) === null);
const first = core.writeBlock("reason A", f);
await sleep(5);
const second = core.writeBlock("reason B", f);
ok("since kept across writes", second.since === first.since);
ok("lastTry and reason updated", second.lastTry > first.lastTry && core.readBlock(f).reason === "reason B");
core.clearBlock(f);
ok("cleared", core.readBlock(f) === null && !existsSync(f));
ok("default file comes from PI_WEB_SEARCH_BLOCK_FILE", core.BLOCK_FILE === process.env.PI_WEB_SEARCH_BLOCK_FILE);

console.log("exclusive (one Chrome per profile):");
{
  let running = 0, maxRunning = 0;
  const job = (v) => core.exclusive(async () => { running++; maxRunning = Math.max(maxRunning, running); await sleep(20); running--; return v; });
  const res = await Promise.all([job(1), job(2), job(3)]);
  ok("jobs never overlap", maxRunning === 1);
  ok("results in order", res.join() === "1,2,3");
  await core.exclusive(async () => { throw new Error("x"); }).catch(() => {});
  ok("a failing job releases the queue", (await job(4)) === 4);
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext();
// Serve a fixture for one URL pattern; everything else off-host is refused (stays offline).
await context.route("**/*", (route) => route.abort());
const serve = async (page, url, html) => {
  await page.route(url, (route) => route.fulfill({ status: 200, contentType: "text/html", body: html }));
  await page.goto(url);
};

console.log("blockReason:");
{
  const cases = [
    ["https://www.google.com/sorry/index?continue=x", "<p>Our systems have detected</p>", /unusual-traffic/],
    ["https://consent.google.com/ml?continue=x", "<p>Before you continue</p>", /consent/],
    ["https://www.google.com/search?q=a", '<form id="captcha-form"></form>', /captcha/],
    ["https://www.google.com/search?q=b", "<p>Our systems have detected Unusual Traffic from your network</p>", /unusual-traffic/],
    ["https://www.google.com/search?q=c", "<h3>Result</h3>", null],
  ];
  for (const [url, html, want] of cases) {
    const page = await context.newPage();
    await serve(page, url, html);
    const r = await core.blockReason(page);
    ok(`${new URL(url).hostname}${new URL(url).pathname} → ${want ?? "null"}`, want ? want.test(r ?? "") : r === null);
    await page.close();
  }
}

console.log("extractResults (2026 layout):");
{
  const snippet = (t) => `<div style="-webkit-line-clamp:2">${t}</div>`;
  const html = `<div id="search">
    <div><span><a href="/goto?url=OPAQUE1"><h3>Goto result</h3></a></span>${snippet("first snippet")}</div>
    <div><a href="https://example.org/direct"><h3>Direct result</h3></a><div data-sncf="1">second snippet</div></div>
    <div><a href="/url?q=https://old.example/page&sa=U"><h3>Old redirect</h3></a></div>
    <div><a href="/search?q=related"><h3>People also search</h3></a></div>
    <div><a href="https://www.google.com/maps"><h3>Maps</h3></a></div>
    <div><h3>AI Mode reply (no link)</h3></div>
    <div><a href="/goto?url=OPAQUE1"><h3>Duplicate</h3></a></div>
    <div><a href="https://google.attacker.com/goto?url=x"><h3>Lookalike host</h3></a></div>
  </div>`;
  const page = await context.newPage();
  await serve(page, "https://www.google.com/search?q=test", html);
  const res = await page.evaluate(core.extractResults);
  const titles = res.map((r) => r.title);
  ok("keeps /goto, direct, /url and lookalike-host links", titles.join("|") === "Goto result|Direct result|Old redirect|Lookalike host");
  ok("/goto link made absolute on google.com", res[0].link === "https://www.google.com/goto?url=OPAQUE1");
  ok("snippet from a line-clamp div", res[0].snippet === "first snippet");
  ok("snippet from data-sncf", res[1].snippet === "second snippet");
  ok("skips Google's own links, linkless headings and duplicates", !titles.some((t) => /People|Maps|AI Mode|Duplicate/.test(t)));
  await page.close();
}

console.log("resolveRedirect:");
{
  const never = async () => { throw new Error("should not be called"); };
  ok("non-Google link unchanged", (await core.resolveRedirect(context, "https://example.org/a", { fetchLocation: never })) === "https://example.org/a");
  ok("lookalike host is not treated as Google", (await core.resolveRedirect(context, "https://google.attacker.com/goto?url=x", { fetchLocation: never })) === "https://google.attacker.com/goto?url=x");
  ok("/url?q= read without a request", (await core.resolveRedirect(context, "https://www.google.com/url?q=https://old.example/p&sa=U", { fetchLocation: never })) === "https://old.example/p");
  ok("other Google paths unchanged", (await core.resolveRedirect(context, "https://www.google.com/search?q=x", { fetchLocation: never })) === "https://www.google.com/search?q=x");
  ok("/goto: 302 Location used", (await core.resolveRedirect(context, "https://www.google.com/goto?url=A", { fetchLocation: async () => "https://real.example/a" })) === "https://real.example/a");
  ok("/goto: non-http Location ignored", (await core.resolveRedirect(context, "https://www.google.com/goto?url=B", {
    fetchLocation: async () => "javascript:alert(1)", timeoutMs: 1500 })) === "https://www.google.com/goto?url=B");

  // "Verifying your request" page: the tab runs it, and the first navigation off Google is taken.
  let siteServed = 0;
  await context.route("https://www.google.com/goto?url=C", (route) => route.fulfill({
    status: 200, contentType: "text/html",
    body: "<p>Verifying your request</p><script>setTimeout(() => location.href = 'https://real.example/c', 300)</script>",
  }));
  await context.route("https://real.example/**", (route) => { siteServed++; return route.fulfill({ status: 200, body: "site" }); });
  const pagesBefore = context.pages().length;
  const t0 = Date.now();
  const viaTab = await core.resolveRedirect(context, "https://www.google.com/goto?url=C", { fetchLocation: async () => null });
  ok("check page: target taken from the tab's navigation", viaTab === "https://real.example/c");
  ok("check page: resolved without waiting out the timeout", Date.now() - t0 < 5000);
  await sleep(300);
  ok("check page: tab closed afterwards", context.pages().length === pagesBefore);
  ok("check page: site served at most once", siteServed <= 1);

  await context.route("https://www.google.com/goto?url=D", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<p>stuck</p>" }));
  ok("no navigation: falls back to the Google link", (await core.resolveRedirect(context, "https://www.google.com/goto?url=D", {
    fetchLocation: async () => null, timeoutMs: 1000 })) === "https://www.google.com/goto?url=D");
  ok("no navigation: tab closed", context.pages().length === pagesBefore);
}
await browser.close();

console.log("Xvfb lifecycle:");
const hasXvfb = (() => { try { execFileSync("sh", ["-c", "command -v Xvfb"]); return true; } catch { return false; } })();
if (!hasXvfb) {
  console.log("  - skipped: Xvfb not installed");
} else {
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const x = await core.startXvfb();
  ok("starts and reports a display", !!x && /^:\d+$/.test(x.display));
  const xvfbPid = Number(execFileSync("pgrep", ["-P", String(x.proc.pid), "-x", "Xvfb"]).toString().trim());
  ok("Xvfb runs under the watchdog", alive(xvfbPid));
  core.killXvfb(x.proc);
  await sleep(300);
  ok("killXvfb stops the watchdog and Xvfb", !alive(x.proc.pid) && !alive(xvfbPid));
}

console.log("registration and the flagged fast path:");
{
  let tool, cmd;
  await factory({ registerTool: (t) => (tool = t), registerCommand: (n, c) => { if (n === "web-search-unblock") cmd = c; }, on() {} });
  ok("registers web_search", tool?.name === "web_search");
  ok("registers /web-search-unblock", typeof cmd?.handler === "function");
  core.writeBlock("Google's unusual-traffic check");
  const t0 = Date.now();
  const r = await tool.execute("t", { query: "x" }, undefined, undefined, undefined);
  ok("flagged: answers without starting Chrome", Date.now() - t0 < 200);
  ok("flagged: error tells the model to ask for /web-search-unblock", r.isError && /web-search-unblock/.test(r.content[0].text));
  core.clearBlock();
  const notes = [];
  const saved = process.env.DISPLAY;
  delete process.env.DISPLAY;
  await cmd.handler("", { ui: { notify: (m, k) => notes.push([m, k]) } });
  if (saved !== undefined) process.env.DISPLAY = saved;
  ok("unblock without a desktop: explains instead of failing", notes.length === 1 && notes[0][1] === "error" && /DISPLAY/.test(notes[0][0]));
}

rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
