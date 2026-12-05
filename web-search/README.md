# web-search — give Gemma live Google results

Registers a `web_search` tool so the local model can pull **current/factual info**
it doesn't carry. A 26B model has a thin long tail; without search it confidently
answers from stale recollection. Drives Chrome (Playwright) through a
real Google search and returns the top 5 organic results as title / link / snippet.
Pairs with [`fetch-page`](../fetch-page/) to close the **search → read** loop.

> **Use at your own risk.** This scrapes Google's result pages through a real browser.
> Automated querying is against Google's Terms of Service, and Google may block or
> challenge your IP or profile. It is meant for light, personal, interactive use by one
> agent (one query at a time), not bulk scraping. If you need a sanctioned route, use a
> search API instead.

It was the first extension of the set; the tool-result/error shape the others use
started here. For a small example to copy, [`fetch-page`](../fetch-page/) is now simpler.

## Tool

`web_search(query)` — one string parameter. Returns up to 5 results, each as three
lines (title, URL, snippet) joined by `---`; `details.count` carries the total found
before the slice.

## How it works

Every call starts the installed Google Chrome (Playwright's own Chromium if there is
none), runs one Google query, and closes it. [`fetch-page`](../fetch-page/) imports this
same setup from `core.ts` (Chrome, Xvfb, per-profile queue) but runs it on its own profile,
so untrusted pages never touch this one. Three problems dominate:

- **Not getting flagged as a bot.** What decides it is the profile, not the browser
  flags: a fresh profile gets Google's "unusual traffic" page even with a visible window
  and a real GPU, while a profile that has passed Google's human check once gets results
  even on a virtual display (tested 2026-12-04). So every search uses one saved profile,
  `~/.cache/pi-web-search`, with no unusual flags, and searches are queued because Chrome
  allows one process per profile.
- **Not bothering the user.** Chrome runs headed but on a private Xvfb display, so no
  window appears and nothing takes focus (headless if Xvfb is missing). Nothing is left
  running: the browser closes on success, error or Esc (at once, not after the 30 s page
  timeout); Xvfb runs in its own process group, which is killed afterwards; and a
  watchdog kills Xvfb within ~1 s if pi itself dies, even with `kill -9`.
- **Getting blocked anyway.** If Google shows its check (`/sorry/`, a captcha, a consent
  page), the tool says so, tells the model to ask the user to run
  **`/web-search-unblock`**, and saves the flag in `~/.cache/pi-web-search-blocked.json`.
  While flagged, searches answer at once without touching Google, with one retry an hour.
  `/web-search-unblock` opens the same profile in a visible Chrome window (needs a
  desktop, i.e. `DISPLAY` set); once Google shows results (after you solve its check), it
  clears the flag and closes itself. It gives up after 10 minutes.
  Confirmed 2026-12-04: after one unblock, invisible searches got results again.
- **Surviving Google's churning HTML.** Class names change constantly, so extraction
  anchors on the **stable structure**: every organic result is an `<h3>` tied to a
  link. For each `<h3>` it finds the associated `http` anchor (skipping Google's own
  links except its result redirects, de-duping by href), then walks up to 8 parents
  looking for a clamped-text snippet `div` — stopping before it spans into the next result.
- **Getting the real URLs.** Since 2026 every result links to an opaque Google redirect,
  `/goto?url=…`; the page holds only a shortened breadcrumb (`https://corrode.dev › Blog`).
  Skipping google.com links therefore threw every result away ("No results found", fixed
  2026-12-04). Each of the top 5 is resolved one at a time: a plain request usually gets a
  302 with the real URL; when Google answers with its "Verifying your request" page instead
  (parallel requests trigger it), the link is opened in a tab where that check runs like
  for a click, and the tab is closed as the navigation leaves Google, before the site's
  page loads. A search takes about 12–13 s.

## Caveats

- **Requires Playwright + a browser.** It uses the installed Google Chrome
  (`/opt/google/chrome/chrome`). Without it, it falls back to Playwright's Chromium,
  whose build must match the pinned Playwright version: run
  `npx playwright install chromium` from this repo after changing that version (a
  mismatch was why searches failed outright before 2026-12-04).
- **Requires Xvfb** to stay invisible (`apt install xvfb`); without it Chrome runs
  headless, which Google flags more readily.
- **Scrapes live Google HTML.** A big layout change can degrade snippets; the
  structural `<h3>` anchoring is what keeps it from breaking outright.
- **The human check comes back** now and then (how long Google honours it is unknown):
  run `/web-search-unblock` again.
- **Top 5, no pagination.** It's a "what's out there" probe; hand a promising URL to
  `fetch-page` for the full readable text.

## Test

```bash
node --experimental-strip-types web-search/test.mjs                 # offline, 48 checks
node --experimental-strip-types web-search/test-final.mjs "a query" # live, against Google
```

`test.mjs` never contacts Google: fake pages are served with Playwright's `page.route`. It
covers the Google host check (lookalikes like `google.attacker.com` rejected), the block flag,
the one-Chrome-at-a-time queue, block detection (`/sorry/`, consent page, captcha, "unusual
traffic" text), result extraction on a 2026-style page (`/goto`, `/url?q=`, direct links;
Google's own links, linkless headings and duplicates skipped), redirect resolution including
the "Verifying your request" tab path and its fallback, Xvfb start/stop, and the tool's flagged
fast path. The helpers it tests live in `core.ts`; `index.ts` holds the tool and the command.

`test-final.mjs` runs the real tool once: it prints the result `count` and the results, or
`BLOCKED` with exit code 2 if Google wants its check.
