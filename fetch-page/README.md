# fetch-page

Read a web page as clean text. `web_search` finds links; without a fetcher Gemma
can't actually *read* them — and its world knowledge is thin, so retrieval matters.
This closes the search→read loop.

## Tool

- **`fetch_page(url, offset=0)`** — fetch an http(s) URL, strip page chrome, return
  readable text. Each page is capped at 50 lines and 6,000 characters with a `call
  again with offset=N` hint (rule R3), so a big article can't blow the context window.
  Lines over 200 characters are cut first: a JSON API response or a minified page is
  one huge line, and a line cap alone once let a 233 KB PyPI JSON (~146K tokens) fill
  a 16K context in one call.

Needs `web-search` installed next to it (it uses its browser code), and Google Chrome or
Playwright's Chromium (`npx playwright install chromium`, done by `./setup.sh`). If neither
browser is there, the tool returns an error naming the fix instead of failing.

## How it works

- **Same browser as [`web-search`](../web-search/)**, imported from `web-search/core.ts`:
  the installed Google Chrome with the saved profile `~/.cache/pi-web-search`, headed on
  a private Xvfb display (headless if Xvfb is missing), no unusual flags. A headless
  browser with a fresh profile gets bot-blocked at random; this one looks like a normal
  browser. Both tools share one queue (kept on `globalThis`, since pi gives each
  extension its own module copy), because Chrome allows one process per profile.
- **Bot-check pages.** A Cloudflare-style interstitial ("Just a moment...") is waited out
  for up to 15 s; a real browser usually passes it in a few seconds (Stack Overflow took
  ~4 s on 2026-12-05; the old headless setup never got past it). A Google block page is
  reported with the `/web-search-unblock` hint.
- In-page extraction prefers `<article>`/`<main>`/`[role=main]`, drops
  `script/style/noscript/nav/header/footer/aside/svg/form/iframe/button`, and returns
  `innerText`. `collapseText` then tidies whitespace and `paginate` slices it.

### Gotcha baked in

The DOM extractor is passed to `page.evaluate` as a **string**, and Playwright
evaluates a string as an *expression* — so it must be a self-invoking IIFE
(`(() => {…})()`). A bare arrow-function string returns the function uncalled
(→ `undefined`). The test caught this; both the tool and the test use the IIFE form.

## Limitations

- Because the profile is shared, a fetch waits while a search is running, and the
  sites you fetch see the profile's cookies.
- JS-app pages that render after `domcontentloaded`, PDFs, and login-walled content
  won't extract well — the tool says so rather than returning garbage.
- No Readability-grade boilerplate removal; the main-region heuristic is good enough
  for articles and docs.

## Test

```bash
node --experimental-strip-types fetch-page/test.mjs
```

32 assertions: whitespace cleanup, pagination/offset/continuation, URL validation,
the launch-error and bot-check helpers, and the **real tool end to end** on web-search's
browser against a local HTTP server (no internet; the profile goes to a temp dir via
`PI_WEB_SEARCH_PROFILE`): article text kept, script/nav/footer stripped, headed on Xvfb
when it is installed, and waiting its turn in the shared queue. Verified live on
2026-12-05 against wikipedia.org, reuters.com and stackoverflow.com (Cloudflare check).
