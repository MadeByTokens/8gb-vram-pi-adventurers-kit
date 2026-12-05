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

- **Same browser setup as [`web-search`](../web-search/)**, imported from
  `web-search/core.ts`: the installed Google Chrome, headed on a private Xvfb display
  (headless if Xvfb is missing), no unusual flags, a saved profile. A headless browser
  gets bot-blocked at random; this one looks like a normal browser.
- **Its own profile, `~/.cache/pi-fetch-page`** (override: `PI_FETCH_PAGE_PROFILE`), not
  web-search's. The URLs it opens are untrusted (a prompt injection can choose them), so
  they must not run where you may have signed in to Google, nor leave cookies or service
  workers in the profile web-search relies on. Never sign in to anything in this profile.
  Each profile has its own one-Chrome-at-a-time queue (kept on `globalThis`, since pi
  gives each extension its own module copy), so a fetch and a search can run together.
- **Bot-check pages.** A Cloudflare-style interstitial ("Just a moment...") is waited out
  for up to 15 s; a real browser usually passes it in a few seconds (Stack Overflow took
  ~4 s on 2026-12-05, even with a brand-new profile; the old headless setup never got past
  it). A page that is only a captcha (DataDome, Cloudflare Turnstile, hCaptcha, reCAPTCHA
  with almost no text) returns an error telling the model to ask the user to run
  **`/fetch-page-unblock <url>`**: it opens this profile in a visible Chrome window at that
  URL, you pass the check once, and it closes when the page shows (10-minute limit; needs
  `DISPLAY`). reuters.com (DataDome) needs this once per new profile. A Google block page
  is reported with "use web_search instead".
- In-page extraction prefers `<article>`/`<main>`/`[role=main]`, drops
  `script/style/noscript/nav/header/footer/aside/svg/form/iframe/button`, and returns
  `innerText`. `collapseText` then tidies whitespace and `paginate` slices it.

### Gotcha baked in

The DOM extractor is passed to `page.evaluate` as a **string**, and Playwright
evaluates a string as an *expression* — so it must be a self-invoking IIFE
(`(() => {…})()`). A bare arrow-function string returns the function uncalled
(→ `undefined`). The test caught this; both the tool and the test use the IIFE form.

## Limitations

- Sites you fetch see this profile's cookies from earlier fetches (that is what lets a
  passed check stick).
- `localhost` and private-network URLs are allowed on purpose (local docs, dev servers).
  The model can read anything this machine can reach over HTTP, so treat its output
  accordingly.
- JS-app pages that render after `domcontentloaded`, PDFs, and login-walled content
  won't extract well — the tool says so rather than returning garbage.
- No Readability-grade boilerplate removal; the main-region heuristic is good enough
  for articles and docs.

## Test

```bash
node --experimental-strip-types fetch-page/test.mjs
```

39 assertions: whitespace cleanup, pagination/offset/continuation, URL validation,
the launch-error, challenge and captcha helpers, the unblock command's usage check, and
the **real tool end to end** on web-search's browser setup against a local HTTP server (no
internet; both profiles go to a temp dir): article text kept, script/nav/footer stripped,
headed on Xvfb when it is installed, its own profile queue honoured, web-search's ignored. Verified live on
2026-12-05 against wikipedia.org, reuters.com and stackoverflow.com (Cloudflare check).
