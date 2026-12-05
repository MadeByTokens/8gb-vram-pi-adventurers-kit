// Tests fetch-page: pure text cleanup/pagination, the tool's URL validation, and the
// real tool end to end (web-search's browser setup) against a local HTTP server.
// The browser profile goes to a temp dir, never the real ~/.cache/pi-web-search.
// Run from pi-extensions/: node --experimental-strip-types fetch-page/test.mjs
import { mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
const tmp = mkdtempSync(join(tmpdir(), "fetch-page-test-"));
process.env.PI_WEB_SEARCH_PROFILE = join(tmp, "search-profile"); // before core.ts loads
process.env.PI_FETCH_PAGE_PROFILE = join(tmp, "fetch-profile");
const { collapseText, paginate, formatPage } = await import("./clean.ts");
const { default: factory, launchError, isChallenge, captchaKind, FETCH_PROFILE_DIR } = await import("./index.ts");
const core = await import("../web-search/core.ts");

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name}`); } };

console.log("collapseText:");
ok("collapses inline whitespace", collapseText("a    b\tc") === "a b c");
ok("trims lines", collapseText("  hi  \n  bye ") === "hi\nbye");
ok("collapses blank runs", collapseText("a\n\n\n\nb") === "a\n\nb");

console.log("paginate:");
const text = Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\n");
let p = paginate(text, 0, 50);
ok("first page has maxLines", p.shownLines === 50 && p.body.startsWith("line 0"));
ok("first page reports more", p.nextOffset === 50 && p.totalLines === 120);
p = paginate(text, 100, 50);
ok("offset page slices correctly", p.body.startsWith("line 100"));
ok("last page has no nextOffset", p.nextOffset === null);
ok("offset past end → empty, no more", paginate(text, 999, 50).shownLines === 0);

console.log("long lines (one-line JSON):");
const json = JSON.stringify({ releases: Array.from({ length: 3000 }, (_, i) => ({ v: `1.${i}`, sha: "a".repeat(40) })) });
ok("fixture is one huge line", !json.includes("\n") && json.length > 100000);
p = paginate(json, 0, 50);
ok("page stays under the char cap", p.body.length <= 6000);
ok("long line is cut, not dropped", p.shownLines > 1 && p.nextOffset === p.shownLines);
let all = "", off = 0, pages = 0;
while (off !== null && pages < 1000) { const q = paginate(json, off, 50); all += q.body.split("\n").join(""); off = q.nextOffset; pages++; }
ok("paging through returns the whole text", all === json);
ok("many lines of normal length still cap at maxLines", paginate(text, 0, 50).shownLines === 50);

console.log("formatPage:");
const out = formatPage("https://x.com", "Title", paginate(text, 0, 50));
ok("includes title + url", out.includes("# Title") && out.includes("https://x.com"));
ok("includes continuation hint", out.includes("offset=50"));
ok("no hint on last page", !formatPage("https://x.com", "T", paginate(text, 100, 50)).includes("offset="));

console.log("captchaKind:");
ok("DataDome frame", captchaKind(["https://geo.captcha-delivery.com/captcha/?x=1"]) === "DataDome");
ok("Cloudflare Turnstile", captchaKind(["https://challenges.cloudflare.com/cdn-cgi/x"]) === "Cloudflare");
ok("ordinary scripts are not", captchaKind(["https://cdn.example.com/app.js", "about:blank"]) === null);

console.log("isChallenge:");
ok("Cloudflare title is a challenge", isChallenge("Just a moment...", "https://x.com/"));
ok("Cloudflare token in URL is a challenge", isChallenge("", "https://x.com/q?__cf_chl_rt_tk=abc"));
ok("a normal page is not", !isChallenge("Why is processing a sorted array faster?", "https://x.com/q/1"));

console.log("launchError:");
ok("missing Chromium names the install command",
  launchError(new Error("browserType.launch: Executable doesn't exist at /x\nLooks like Playwright...")).includes("npx playwright install chromium"));
ok("other launch failures keep only the first line",
  launchError(new Error("boom\nstack")) === "fetch_page cannot start its browser: boom");

// --- tool ---
console.log("tool:");
let tool;
const cmds = {};
factory({ registerTool: (t) => (tool = t), registerCommand: (n, c) => (cmds[n] = c), on() {} });
ok("registers fetch_page", typeof tool?.execute === "function");
ok("registers /fetch-page-unblock", typeof cmds["fetch-page-unblock"]?.handler === "function");
{
  const notes = [];
  await cmds["fetch-page-unblock"].handler("not-a-url", { ui: { notify: (m) => notes.push(m) } });
  ok("/fetch-page-unblock without a URL shows usage", notes.some((m) => m.startsWith("Usage:")));
}

const run = async () => {
  let r = await tool.execute("t", { url: "not-a-url" });
  ok("rejects non-http URL with teaching error", r.isError && r.content[0].text.includes("fetch_page("));

  ok("own profile, from PI_FETCH_PAGE_PROFILE", FETCH_PROFILE_DIR === process.env.PI_FETCH_PAGE_PROFILE);
  ok("not web_search's profile", FETCH_PROFILE_DIR !== core.PROFILE_DIR);

  r = await tool.execute("t", { url: "http://127.0.0.1:9/" }, undefined); // closed port → error path
  ok("unreachable http URL returns a clean error", r.isError && r.content[0].text.includes("Could not fetch"));

  // the real tool, end to end, against a local page (no internet)
  const html = `<!doctype html><html><head><title>My Article</title></head>
    <body>
      <nav>HOME ABOUT CONTACT</nav>
      <script>console.log('tracking pixel')</script>
      <article><h1>Heading</h1><p>The quick brown fox jumps.</p><p>Second paragraph here.</p></article>
      <footer>copyright junk</footer>
    </body></html>`;
  let ua = "";
  const server = createServer((req, res) => { ua = req.headers["user-agent"] || ""; res.setHeader("content-type", "text/html"); res.end(html); });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const url = `http://127.0.0.1:${server.address().port}/`;
    r = await tool.execute("t", { url }, undefined);
    const out = r.content[0].text;
    ok("fetches the page", !r.isError);
    ok("extracts article title", out.includes("# My Article"));
    ok("keeps article body text", out.includes("quick brown fox") && out.includes("Second paragraph"));
    ok("strips script content", !out.includes("tracking pixel"));
    ok("strips nav + footer", !out.includes("ABOUT") && !out.includes("copyright junk"));
    if (spawnSync("sh", ["-c", "command -v Xvfb"]).status === 0) {
      ok("runs headed on Xvfb (no 'Headless' in the User-Agent)", ua !== "" && !/Headless/.test(ua));
    } else {
      console.log("  - Xvfb not installed: headless fallback, User-Agent check skipped");
    }

    // one Chrome per profile: a fetch waits while its own profile is in use...
    let order = [];
    let hold = core.exclusive(async () => { await new Promise((d) => setTimeout(d, 300)); order.push("other"); }, FETCH_PROFILE_DIR);
    let fetched = tool.execute("t", { url }, undefined).then(() => order.push("fetch"));
    await Promise.all([hold, fetched]);
    ok("waits while its own profile is in use", order.join(",") === "other,fetch");
    // ...but not for web_search's profile, which it never touches
    order = [];
    hold = core.exclusive(async () => { await new Promise((d) => setTimeout(d, 8000)); order.push("search"); });
    fetched = tool.execute("t", { url }, undefined).then(() => order.push("fetch"));
    await Promise.all([hold, fetched]);
    ok("does not wait for web_search's profile", order.join(",") === "fetch,search");
  } finally {
    server.close();
  }
  rmSync(tmp, { recursive: true, force: true });

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
};
run();
