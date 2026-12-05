import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { Page } from "playwright";
import { collapseText, paginate, formatPage } from "./clean.ts";
import {
  UNBLOCK_HINT, blockReason, exclusive, isGoogleHost, killXvfb, launch, startXvfb,
} from "../web-search/core.ts";

// fetch-page — read a web page as clean text. Closes the search→read loop: Gemma's
// world knowledge is thin, so it needs to actually read the links web_search finds.
// Uses web-search's browser exactly: the installed Chrome with the saved profile
// (~/.cache/pi-web-search), headed on a private Xvfb display, no unusual flags, one
// Chrome at a time through the shared queue. A headless browser with a fresh profile
// gets bot-blocked at random; this one looks like the user's own browser.

const MAX_LINES = 50;        // R3 output cap
const NAV_TIMEOUT = 30000;
const CHALLENGE_WAIT_MS = 15000;  // max wait for a bot-check interstitial to clear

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
          context = await launch(xvfb?.display ?? null, !xvfb);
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
            if (reason) return err(`Blocked by ${reason}. ${UNBLOCK_HINT}`);
          }
          const { title, text } = (await page.evaluate(EXTRACT)) as { title: string; text: string };
          const clean = collapseText(text);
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
      });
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
      "Tell the user to install Google Chrome, or run `npx playwright install chromium` in the pi-extensions repo (or ./setup.sh), then retry.";
  }
  return `fetch_page cannot start its browser: ${msg.split("\n")[0]}`;
}

function err(text: string) {
  return { content: [{ type: "text" as const, text }], isError: true };
}
