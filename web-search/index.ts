import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  RECHECK_MS, UNBLOCK_HINT, UNBLOCK_TIMEOUT_MS, blockReason, clearBlock, exclusive, extractResults,
  killXvfb, launch, readBlock, resolveRedirect, searchUrl, startXvfb, writeBlock,
} from "./core.ts";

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

          const results = await page.evaluate(extractResults);

          // Turn Google's result redirects into the real URLs (see resolveRedirect).
          const top = results.slice(0, 5);
          for (const r of top) r.link = await resolveRedirect(context, r.link);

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
