import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Page } from "playwright";
import { homedir } from "node:os";
import { join } from "node:path";
import { collapseText, paginate, formatPage } from "./clean.ts";
import {
  UNBLOCK_TIMEOUT_MS, blockReason, exclusive, isGoogleHost, killXvfb, launch, startXvfb,
} from "../web-search/core.ts";

// fetch-page — read a web page as clean text. Closes the search→read loop: Gemma's
// world knowledge is thin, so it needs to actually read the links web_search finds.
// Uses web-search's browser setup: the installed Chrome, headed on a private Xvfb
// display, no unusual flags, a persistent profile. A headless browser with a fresh
// profile gets bot-blocked at random; this one looks like a normal browser.
// Its OWN profile, not web_search's: the pages it opens are untrusted (a prompt injection
// can pick the URL), so they must not run where the user may have signed in to Google,
// nor leave cookies/service workers behind in the profile web_search depends on.
export const FETCH_PROFILE_DIR =
  process.env.PI_FETCH_PAGE_PROFILE || join(homedir(), ".cache", "pi-fetch-page");

const MAX_LINES = 50;        // R3 output cap
const NAV_TIMEOUT = 30000;
const CHALLENGE_WAIT_MS = 15000;  // max wait for a bot-check interstitial to clear
const THIN_TEXT = 300;            // a captcha frame on a page with less text than this = blocked

// Bot-check widgets, by the URL of the frame or script they load.
const CAPTCHA_HOSTS: [RegExp, string][] = [
  [/captcha-delivery\.com/, "DataDome"],
  [/challenges\.cloudflare\.com/, "Cloudflare"],
  [/hcaptcha\.com/, "hCaptcha"],
  [/google\.com\/recaptcha|recaptcha\.net/, "reCAPTCHA"],
];
/** Which bot-check widget a page loads, if any (by frame/script URL). */
export function captchaKind(urls: string[]): string | null {
  for (const u of urls) for (const [re, name] of CAPTCHA_HOSTS) if (re.test(u)) return name;
  return null;
}
async function captchaOn(page: Page): Promise<string | null> {
  const urls = [
    ...page.frames().map((fr) => fr.url()),
    ...((await page.evaluate(() => [...document.querySelectorAll("script[src]")].map((s) => (s as HTMLScriptElement).src)).catch(() => [])) as string[]),
  ];
  return captchaKind(urls);
}

// The DOM extractor runs inside the page. Strips chrome, prefers the main content
// region, returns its innerText. An IIFE string: Playwright evaluates a string as
// an expression, so it must self-invoke (a bare arrow would return uncalled).
const EXTRACT = `(() => {
  const drop = ['script','style','noscript','nav','header','footer','aside','svg','form','iframe','button'];
  const root = document.querySelector('article, main, [role="main"]') || document.body;
  if (!root) return { title: document.title || '', text: '' };
  const clone = root.cloneNode(true);
  for (const sel of drop) clone.querySelectorAll(sel).forEach(n => n.remove());
  return { title: document.title || '', text: clone.innerText || '' };
})()`;

export default function (pi: ExtensionAPI) {
  // Some sites (DataDome, e.g. reuters.com) block a profile until it has passed their check
  // once. This opens fetch_page's own profile visibly so the user can do that.
  pi.registerCommand("fetch-page-unblock", {
    description: "Open fetch_page's Chrome profile at a URL so you can pass a site's bot check once.",
    handler: async (args, ctx) => {
      const notify = (m: string, kind: "info" | "warning" | "error" = "info") => {
        try { (ctx as any)?.ui?.notify?.(m, kind); } catch {}
      };
      const url = String(args ?? "").trim();
      if (!/^https?:\/\//i.test(url)) { notify("Usage: /fetch-page-unblock https://site/page", "error"); return; }
      const display = process.env.DISPLAY;
      if (!display) { notify("No DISPLAY: /fetch-page-unblock needs a desktop to show Chrome on.", "error"); return; }

      await exclusive(async () => {
        notify("Opening Chrome: pass the site's check, then wait. Closes by itself once the page shows.");
        const context = await launch(display, false, FETCH_PROFILE_DIR);
        let closed = false;
        context.on("close", () => { closed = true; });
        try {
          const page = context.pages()[0] ?? (await context.newPage());
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT }).catch(() => {});
          const deadline = Date.now() + UNBLOCK_TIMEOUT_MS;
          while (!closed && Date.now() < deadline) {
            const current = context.pages()[0];
            if (current) {
              const text = ((await current.evaluate(EXTRACT).catch(() => null)) as { text: string } | null)?.text ?? "";
              if (!(await captchaOn(current)) && collapseText(text).length >= THIN_TEXT) {
                notify("Page loaded: fetch_page can try this site again.");
                await current.waitForTimeout(1500).catch(() => {});
                return;
              }
            }
            await new Promise((r) => setTimeout(r, 2000));
          }
          notify(closed ? "Chrome was closed before the page loaded." : "Gave up after 10 minutes.", "warning");
        } finally {
          await context.close().catch(() => {});
        }
      }, FETCH_PROFILE_DIR);
    },
  });

  pi.registerTool({
    name: "fetch_page",
    label: "Fetch Page",
    description: "Fetch a URL as readable text; offset pages through long results.",
    parameters: Type.Object({
      url: Type.String({ description: "URL to fetch (http/https)" }),
      offset: Type.Optional(Type.Number({ description: "Line offset for paging (default 0)" })),
    }),
    async execute(_id, params, signal) {
      const url = (params.url || "").trim();
      if (!/^https?:\/\//i.test(url)) {
        return err(`fetch_page needs an http(s) URL, e.g. fetch_page(url="https://example.com/article").`);
      }
      const offset = Math.max(0, params.offset || 0);

      return exclusive(async () => {
        let xvfb: Awaited<ReturnType<typeof startXvfb>> = null;
        let context: Awaited<ReturnType<typeof launch>>;
        try {
          xvfb = await startXvfb();
          context = await launch(xvfb?.display ?? null, !xvfb, FETCH_PROFILE_DIR);
        } catch (e) {
          if (xvfb) killXvfb(xvfb.proc);
          return err(launchError(e));
        }
        // Esc in pi: close at once instead of waiting out the page timeout.
        const onAbort = () => { context.close().catch(() => {}); };
        signal?.addEventListener("abort", onAbort, { once: true });

        try {
          const page = context.pages()[0] ?? (await context.newPage());
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT });
          await waitPastChallenge(page);
          if (isGoogleHost(new URL(page.url()).hostname)) {
            const reason = await blockReason(page);
            if (reason) return err(`Blocked by ${reason}. For Google results use web_search instead of fetching google.com.`);
          }
          const { title, text } = (await page.evaluate(EXTRACT)) as { title: string; text: string };
          const clean = collapseText(text);
          const captcha = await captchaOn(page);
          if (captcha && clean.length < THIN_TEXT) {
            return err(`${url} answered with a ${captcha} check instead of the page. ` +
              `Ask the user to run /fetch-page-unblock ${url} in pi and pass the check in the window it opens, then fetch again; or try another source.`);
          }
          if (!clean) {
            return { content: [{ type: "text", text: `${url}\n\n(No readable text extracted — the page may be a JS app, a PDF, or empty.)` }] };
          }
          const p = paginate(clean, offset, MAX_LINES);
          return { content: [{ type: "text", text: formatPage(url, title, p) }], details: { totalLines: p.totalLines, nextOffset: p.nextOffset } };
        } catch (e) {
          return err(`Could not fetch ${url}: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          signal?.removeEventListener("abort", onAbort);
          await context.close().catch(() => {});
          if (xvfb) killXvfb(xvfb.proc);
        }
      }, FETCH_PROFILE_DIR);
    },
  });
}

/** True for an interstitial bot check (Cloudflare "Just a moment...", etc.) that a real
 * browser passes by itself after a few seconds. */
export function isChallenge(title: string, pageUrl: string): boolean {
  return /__cf_chl_/.test(pageUrl) ||
    /^(just a moment|attention required|checking your browser|please wait|one moment)/i.test(title.trim());
}

// With the saved profile these checks usually clear on their own (Stack Overflow's
// Cloudflare check took ~3–6 s on 2026-12-05); reading at once returned an empty page.
async function waitPastChallenge(page: Page): Promise<void> {
  const deadline = Date.now() + CHALLENGE_WAIT_MS;
  while (Date.now() < deadline) {
    const title = await page.title().catch(() => "");
    if (!isChallenge(title, page.url())) break;
    await page.waitForTimeout(500);
  }
  await page.waitForLoadState("domcontentloaded").catch(() => {});
}

/** A failed browser launch becomes a teaching error; a missing Chromium names the fix. */
export function launchError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (/Executable doesn't exist|playwright install/i.test(msg)) {
    return "fetch_page cannot start its browser: neither Google Chrome nor Playwright's Chromium is installed. " +
      "Tell the user to install Google Chrome, or run `npx playwright install chromium` in the 8gb-vram-pi-adventurers-kit repo (or ./setup.sh), then retry.";
  }
  return `fetch_page cannot start its browser: ${msg.split("\n")[0]}`;
}

function err(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}
