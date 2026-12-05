import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { chromium, type BrowserContext, type Page } from "playwright";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const SYSTEM_CHROME = "/opt/google/chrome/chrome";
const CACHE_DIR = join(homedir(), ".cache");
// Google lets an automated search through when the profile has passed its human check
// once (it keeps a cookie for that). /web-search-unblock opens this profile for that.
const PROFILE_DIR = join(CACHE_DIR, "pi-web-search");
const BLOCK_FILE = join(CACHE_DIR, "pi-web-search-blocked.json");
// While flagged, searches answer at once instead of hitting Google again; one retry an hour.
const RECHECK_MS = 60 * 60 * 1000;
const UNBLOCK_TIMEOUT_MS = 10 * 60 * 1000;
const UNBLOCK_HINT =
  "Ask the user to run /web-search-unblock in pi and solve Google's check in the window it opens, then search again.";

// One saved profile means one Chrome at a time: every launch goes through this queue.
let queue: Promise<void> = Promise.resolve();
async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const prev = queue;
  let release!: () => void;
  queue = new Promise<void>((r) => (release = r));
  await prev;
  try { return await fn(); } finally { release(); }
}

type BlockState = { since: number; lastTry: number; reason: string };
function readBlock(): BlockState | null {
  try { return JSON.parse(readFileSync(BLOCK_FILE, "utf8")); } catch { return null; }
}
function writeBlock(reason: string): BlockState {
  const old = readBlock();
  const now = Date.now();
  const s = { since: old?.since ?? now, lastTry: now, reason };
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(BLOCK_FILE, JSON.stringify(s));
  return s;
}
function clearBlock(): void { rmSync(BLOCK_FILE, { force: true }); }

// Why Google didn't give us results, or null if the page looks like a results page.
async function blockReason(page: Page): Promise<string | null> {
  const url = page.url();
  if (url.includes("/sorry/")) return "Google's unusual-traffic check";
  if (new URL(url).hostname.startsWith("consent.")) return "Google's cookie-consent page";
  const captcha = await page.locator('form#captcha-form, iframe[src*="recaptcha"]').count().catch(() => 0);
  if (captcha > 0) return "a captcha on Google's page";
  const text = (await page.locator("body").innerText().catch(() => "")).toLowerCase();
  if (text.includes("unusual traffic")) return "Google's unusual-traffic check";
  return null;
}

function killXvfb(proc: ChildProcess): void {
  try { process.kill(-proc.pid!, "SIGKILL"); } catch { /* already gone */ }
}

// Searches run Chrome headed on a private Xvfb display, so no window ever reaches the
// user's desktop or takes focus. Returns null (caller falls back to headless) if Xvfb
// isn't installed or doesn't start.
function startXvfb(): Promise<{ display: string; proc: ChildProcess } | null> {
  return new Promise((resolve) => {
    let proc: ChildProcess;
    try {
      // -displayfd 3: Xvfb picks a free display number and writes it to fd 3 when ready.
      // -terminate: Xvfb exits when its last client (Chrome) disconnects.
      // The sh wrapper is a watchdog: if pi dies (even kill -9) it kills Xvfb within ~1 s.
      // detached: own process group, so killXvfb() takes the wrapper and Xvfb together.
      const watchdog =
        'Xvfb "$@" & x=$!; ' +
        `while kill -0 $x 2>/dev/null; do kill -0 ${process.pid} 2>/dev/null || break; sleep 1; done; ` +
        "kill $x 2>/dev/null";
      proc = spawn(
        "sh",
        ["-c", watchdog, "sh", "-displayfd", "3", "-screen", "0", "1366x768x24", "-nolisten", "tcp", "-terminate"],
        { stdio: ["ignore", "ignore", "ignore", "pipe"], detached: true },
      );
    } catch {
      return resolve(null);
    }
    let out = "";
    const timer = setTimeout(() => { killXvfb(proc); resolve(null); }, 5000);
    proc.on("error", () => { clearTimeout(timer); resolve(null); });
    proc.stdio[3]!.on("data", (d) => {
      out += d.toString();
      if (out.includes("\n")) {
        clearTimeout(timer);
        resolve({ display: `:${out.trim()}`, proc });
      }
    });
  });
}

// Chrome launched the way a normal one is: the installed Google Chrome if there is one,
// the saved profile, no unusual flags. display null = headless.
function launch(display: string | null, headless: boolean): Promise<BrowserContext> {
  return chromium.launchPersistentContext(PROFILE_DIR, {
    channel: existsSync(SYSTEM_CHROME) ? "chrome" : undefined,
    headless,
    env: display ? { ...process.env, DISPLAY: display } : process.env,
    locale: "en-US",
    viewport: { width: 1366, height: 768 },
  });
}

// Exactly google.<country TLD> or www.google.<...>: a loose pattern would also accept
// hosts like google.attacker.com as Google redirects.
const isGoogleHost = (h: string) => /^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(h);

// Google's result links point at Google: /url?q=<real URL> (older) or /goto?url=<opaque>
// (2026). /goto usually answers a plain request with a 302 to the real URL; when it serves
// its "Verifying your request" page instead, open it in a tab (where that check runs like
// for a click) and close the tab as the navigation leaves Google, before the site's page loads.
// One at a time: parallel requests are what triggers the check. Falls back to the Google link.
async function resolveRedirect(context: BrowserContext, page: Page, link: string): Promise<string> {
  const u = new URL(link);
  if (!isGoogleHost(u.hostname)) return link;
  const q = u.searchParams.get("q");
  if (u.pathname === "/url" && q?.startsWith("http")) return q;
  if (u.pathname !== "/goto") return link;
  try {
    const res = await context.request.get(link, { maxRedirects: 0, timeout: 10000 });
    const loc = res.headers()["location"];
    if (loc && /^https?:\/\//.test(loc)) return loc;
  } catch { /* try the page */ }

  let target: string | null = null;
  const tab = await context.newPage();
  try {
    // "request" also fires for redirect hops (route handlers don't see those).
    tab.on("request", (req) => {
      if (!target && req.isNavigationRequest() && req.frame() === tab.mainFrame()
          && !isGoogleHost(new URL(req.url()).hostname)) {
        target = req.url();
        tab.close().catch(() => {}); // stop before the site's page loads
      }
    });
    await tab.goto(link, { waitUntil: "commit", timeout: 10000 }).catch(() => {});
    const deadline = Date.now() + 10000;
    while (!target && !tab.isClosed() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  } finally {
    await tab.close().catch(() => {});
  }
  return target ?? link;
}

const searchUrl = (q: string) => `https://www.google.com/search?q=${encodeURIComponent(q)}&hl=en`;

export default async function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "web_search",
    label: "Web Search",
    description: "Search the web for current or factual info.",
    parameters: Type.Object({
      query: Type.String({ description: "Search query" }),
    }),
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const notify = (m: string) => { try { (ctx as any)?.ui?.notify?.(m, "warning"); } catch {} };
      const flagged = readBlock();
      if (flagged && Date.now() - flagged.lastTry < RECHECK_MS) {
        return {
          content: [{ type: "text", text: `Web search is blocked by ${flagged.reason}. ${UNBLOCK_HINT}` }],
          isError: true,
        };
      }

      return exclusive(async () => {
        const xvfb = await startXvfb();
        const context = await launch(xvfb?.display ?? null, !xvfb)
          .catch((e) => { xvfb && killXvfb(xvfb.proc); throw e; });
        // Esc in pi: close at once instead of waiting out the 30 s page timeout.
        const onAbort = () => { context.close().catch(() => {}); };
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
          const page = context.pages()[0] ?? (await context.newPage());
          await page.goto(searchUrl(params.query), { waitUntil: "domcontentloaded", timeout: 30000 });

          const reason = await blockReason(page);
          if (reason) {
            writeBlock(reason);
            notify(`web_search: blocked by ${reason}. Run /web-search-unblock to fix it.`);
            return {
              content: [{ type: "text", text: `Web search is blocked by ${reason}. ${UNBLOCK_HINT}` }],
              isError: true,
            };
          }
          if (flagged) clearBlock(); // the hourly retry got through

          const results = await page.evaluate(() => {
            // Google's classnames churn constantly; anchor on the stable
            // structure instead: every organic result is an <h3> tied to a link.
            const seen = new Set();
            const out = [];
            for (const h3 of Array.from(document.querySelectorAll("h3"))) {
              const a =
                h3.closest("a") ||
                h3.querySelector("a") ||
                h3.parentElement?.closest("a");
              if (!a || !a.href || !a.href.startsWith("http")) continue;
              // Google's own links are skipped, except its result redirects:
              // /goto?url=<opaque> (since 2026) and the older /url?q=<real URL>.
              const u = new URL(a.href);
              const isGoogle = /^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(u.hostname);
              if (isGoogle && u.pathname !== "/goto" && u.pathname !== "/url") continue;
              if (seen.has(a.href)) continue;
              seen.add(a.href);

              // Snippet depth varies by layout: walk up from the anchor until a
              // clamped-text div appears, but stop before spanning other results.
              let snippet = "";
              let el = a.parentElement;
              for (let i = 0; i < 8 && el; i++, el = el.parentElement) {
                if (el.querySelectorAll("h3").length > 1) break;
                const clamp = el.querySelector('div[style*="-webkit-line-clamp"], div[data-sncf]');
                if (clamp) {
                  snippet = clamp.textContent || "";
                  break;
                }
              }

              out.push({ title: h3.textContent || "", link: a.href, snippet });
            }
            return out;
          });

          // Turn Google's result redirects into the real URLs (see resolveRedirect).
          const top = results.slice(0, 5);
          for (const r of top) r.link = await resolveRedirect(context, page, r.link);

          const formattedResults = top
            .map((r) => `${r.title}\n${r.link}\n${r.snippet}\n`)
            .join("\n---\n");

          return {
            content: [{
              type: "text",
              text: formattedResults || "No results found.",
            }],
            details: { count: results.length },
          };
        } catch (error) {
          return {
            content: [{ type: "text", text: `Error during search: ${error instanceof Error ? error.message : String(error)}` }],
            isError: true,
          };
        } finally {
          signal?.removeEventListener("abort", onAbort);
          await context.close().catch(() => {});
          xvfb && killXvfb(xvfb.proc);
        }
      });
    },
  });

  pi.registerCommand("web-search-unblock", {
    description: "Open web_search's Chrome profile in a visible window so you can pass Google's human check once.",
    handler: async (_args, ctx) => {
      const notify = (m: string, kind: "info" | "warning" | "error" = "info") => {
        try { (ctx as any)?.ui?.notify?.(m, kind); } catch {}
      };
      const display = process.env.DISPLAY;
      if (!display) { notify("No DISPLAY: /web-search-unblock needs a desktop to show Chrome on.", "error"); return; }

      await exclusive(async () => {
        notify("Opening Chrome: solve Google's check if it asks, then wait for the results page. Closes by itself.");
        const context = await launch(display, false);
        let closed = false;
        context.on("close", () => { closed = true; });
        try {
          const page = context.pages()[0] ?? (await context.newPage());
          await page.goto(searchUrl("weather"), { waitUntil: "domcontentloaded", timeout: 30000 }).catch(() => {});
          const deadline = Date.now() + UNBLOCK_TIMEOUT_MS;
          while (!closed && Date.now() < deadline) {
            const current = context.pages()[0];
            if (current && !(await blockReason(current).catch(() => "?"))
                && (await current.locator("h3").count().catch(() => 0)) > 0) {
              clearBlock();
              notify("web_search unblocked: Google shows results again.");
              await current.waitForTimeout(1500).catch(() => {});
              return;
            }
            await new Promise((r) => setTimeout(r, 2000));
          }
          notify(closed
            ? "Chrome was closed before Google showed results; web_search is still blocked."
            : "Gave up after 10 minutes; web_search is still blocked. Run /web-search-unblock again.", "warning");
        } finally {
          await context.close().catch(() => {});
        }
      });
    },
  });
}
