// web_search internals, split out of index.ts so test.mjs can exercise them offline.
import { chromium, type BrowserContext, type Page } from "playwright";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const SYSTEM_CHROME = "/opt/google/chrome/chrome";
export const CACHE_DIR = join(homedir(), ".cache");
// Google lets an automated search through when the profile has passed its human check
// once (it keeps a cookie for that). /web-search-unblock opens this profile for that.
// Only web_search uses this profile (fetch_page has its own: untrusted pages must not run
// where the user may have signed in or solved Google's check). PI_WEB_SEARCH_PROFILE:
// tests point this elsewhere.
export const PROFILE_DIR = process.env.PI_WEB_SEARCH_PROFILE || join(CACHE_DIR, "pi-web-search");
// PI_WEB_SEARCH_BLOCK_FILE: tests point this elsewhere so they never touch the real flag.
export const BLOCK_FILE = process.env.PI_WEB_SEARCH_BLOCK_FILE || join(CACHE_DIR, "pi-web-search-blocked.json");
// While flagged, searches answer at once instead of hitting Google again; one retry an hour.
export const RECHECK_MS = 60 * 60 * 1000;
export const UNBLOCK_TIMEOUT_MS = 10 * 60 * 1000;
export const UNBLOCK_HINT =
  "Ask the user to run /web-search-unblock in pi and solve Google's check in the window it opens, then search again.";

// Chrome allows one process per profile: every launch of a profile goes through that
// profile's queue. The queues live on globalThis because pi loads each extension with its
// own module copy (jiti, moduleCache: false), so a module variable would not be shared.
const QUEUES_KEY = Symbol.for("pi-web-search.profile-queues");
const g = globalThis as unknown as Record<symbol, Map<string, Promise<void>> | undefined>;
export async function exclusive<T>(fn: () => Promise<T>, profileDir = PROFILE_DIR): Promise<T> {
  const queues = (g[QUEUES_KEY] ??= new Map());
  const prev = queues.get(profileDir) ?? Promise.resolve();
  let release!: () => void;
  queues.set(profileDir, new Promise<void>((r) => (release = r)));
  await prev;
  try { return await fn(); } finally { release(); }
}

export type BlockState = { since: number; lastTry: number; reason: string };
export function readBlock(file = BLOCK_FILE): BlockState | null {
  try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; }
}
export function writeBlock(reason: string, file = BLOCK_FILE): BlockState {
  const old = readBlock(file);
  const now = Date.now();
  const s = { since: old?.since ?? now, lastTry: now, reason };
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(s));
  return s;
}
export function clearBlock(file = BLOCK_FILE): void { rmSync(file, { force: true }); }

// Why Google didn't give us results, or null if the page looks like a results page.
export async function blockReason(page: Page): Promise<string | null> {
  const url = page.url();
  if (url.includes("/sorry/")) return "Google's unusual-traffic check";
  if (new URL(url).hostname.startsWith("consent.")) return "Google's cookie-consent page";
  const captcha = await page.locator('form#captcha-form, iframe[src*="recaptcha"]').count().catch(() => 0);
  if (captcha > 0) return "a captcha on Google's page";
  const text = (await page.locator("body").innerText().catch(() => "")).toLowerCase();
  if (text.includes("unusual traffic")) return "Google's unusual-traffic check";
  return null;
}

export function killXvfb(proc: ChildProcess): void {
  try { process.kill(-proc.pid!, "SIGKILL"); } catch { /* already gone */ }
}

// Searches run Chrome headed on a private Xvfb display, so no window ever reaches the
// user's desktop or takes focus. Returns null (caller falls back to headless) if Xvfb
// isn't installed or doesn't start.
export function startXvfb(): Promise<{ display: string; proc: ChildProcess } | null> {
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
export function launch(display: string | null, headless: boolean, profileDir = PROFILE_DIR): Promise<BrowserContext> {
  return chromium.launchPersistentContext(profileDir, {
    channel: existsSync(SYSTEM_CHROME) ? "chrome" : undefined,
    headless,
    env: display ? { ...process.env, DISPLAY: display } : process.env,
    locale: "en-US",
    viewport: { width: 1366, height: 768 },
  });
}

// Exactly google.<country TLD> or www.google.<...>: a loose pattern would also accept
// hosts like google.attacker.com as Google redirects.
export const isGoogleHost = (h: string) => /^(www\.)?google\.(com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/.test(h);

// Google's result links point at Google: /url?q=<real URL> (older) or /goto?url=<opaque>
// (2026). /goto usually answers a plain request with a 302 to the real URL; when it serves
// its "Verifying your request" page instead, open it in a tab (where that check runs like
// for a click) and close the tab as the navigation leaves Google, before the site's page loads.
// One at a time: parallel requests are what triggers the check. Falls back to the Google link.
// A plain request for a /goto link without following it: the 302's Location, or null.
async function fetchLocationDefault(context: BrowserContext, link: string): Promise<string | null> {
  const res = await context.request.get(link, { maxRedirects: 0, timeout: 10000 });
  return res.headers()["location"] ?? null;
}

// opts are for tests: fetchLocation replaces the plain request, timeoutMs the 10 s tab wait.
export async function resolveRedirect(
  context: BrowserContext,
  link: string,
  opts: { fetchLocation?: (c: BrowserContext, l: string) => Promise<string | null>; timeoutMs?: number } = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 10000;
  const u = new URL(link);
  if (!isGoogleHost(u.hostname)) return link;
  const q = u.searchParams.get("q");
  if (u.pathname === "/url" && q?.startsWith("http")) return q;
  if (u.pathname !== "/goto") return link;
  try {
    const loc = await (opts.fetchLocation ?? fetchLocationDefault)(context, link);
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
    await tab.goto(link, { waitUntil: "commit", timeout: timeoutMs }).catch(() => {});
    const deadline = Date.now() + timeoutMs;
    while (!target && !tab.isClosed() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  } finally {
    await tab.close().catch(() => {});
  }
  return target ?? link;
}

export const searchUrl = (q: string) => `https://www.google.com/search?q=${encodeURIComponent(q)}&hl=en`;

// Runs inside the results page (page.evaluate), so it must not use anything from outside.
export function extractResults(): { title: string; link: string; snippet: string }[] {
  // Google's classnames churn constantly; anchor on the stable
  // structure instead: every organic result is an <h3> tied to a link.
  const seen = new Set<string>();
  const out: { title: string; link: string; snippet: string }[] = [];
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
}
