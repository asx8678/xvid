# Changelog

## 4.0.10

- Ignore links in post text and embedded cards when choosing a post ID.
  Check the site, URL path and reply control before using a reply parameter.
- Keep sidebar videos and draft composers from downloading the underlying
  post. A linkless dialog needs its own video and a media URL.
- Keep an unavailable legacy video from falling through to a quoted video.
- Let a reused button start a different post immediately. Repeat clicks on
  the same pending post stay deduplicated, even after switching back.
- Prefer the engagement row over unrelated groups and skip hidden controls.
  Hovering or focusing a late row restores the button without polling.
- Report interrupted response bodies as network errors or timeouts.
  Preserve HTTP errors even if discarding the response body fails.
- Apply the same fixes to Safari's web scripts and run their tests alongside
  the updated GDP-wired proofs and regression checks.

## 4.0.9

- **Suppress stale feedback.** When a worker reply arrives, the button returns
  to idle if detached or if its post ID changed or disappeared. A redraw of
  the same post still shows the result. No new checks run while browsing.
- **Validate post IDs consistently.** The click handler and worker accept
  5–25 digits as a string. An invalid numeric link winner cannot redirect the
  download to another link or the page URL.
- **Separate media selection from network handling.** Keep the selected post's
  media and filename fields together. Only absence of video permits fallback.
- **Report started downloads.** The worker sends one asynchronous reply per
  download request with the number Chrome accepted. Partial results no longer
  imply that the files finished downloading.
- **Proofs and regressions.** Cover request identity, link and media precedence,
  filtering and ordering, exact MP4 ties, and the click-to-worker round trip.

## 4.0.8

- **Preserve button state across bar redraws.** `addButton()` now re-attaches
  the post's existing button (`if (prev)`) instead of creating a fresh idle
  button after a bar redraw, preserving in-flight `busy` state, single-request
  exclusivity per post, reply feedback, and active timers while avoiding extra
  DOM/SVG churn.
- **Cancel orphaned timers on recycled posts.** Removing a stale button from a
  post recycled without video now clears its pending reset timer.
- **Hardened MP4 variant and tombstone handling.** `bestMp4Variant()` accepts
  case-insensitive / codec-parameterized `video/mp4` MIME types and requires
  finite positive bitrates; quoting a `TweetTombstone` now reports
  "This post is unavailable or restricted." instead of "No downloadable video
  was found in that post."
- **Proofs.** `proofs/button-state.mts` now models bar redraws and refutes
  recreating the button while busy (`recreateOnRedraw`); `proofs/variants.mts`
  conformance-tests parameterized MIME types and non-finite bitrates.

## 4.0.7

- **Expanded `gdp-wired` proof suite.** Added in-repo proofs and shipped-code
  conformance checks for:
  - `proofs/button-state.mts` — click / single in-flight request / busy timer
    safety / result reset / trust & ownership / green-amber-red color mapping.
  - `proofs/variants.mts` — `bestMp4Variant()` HTTPS `twimg.com` MP4 filtering,
    GIF bitrate-0 completeness, bitrate & resolution optimality, and
    order-independence.
  - `proofs/downloads.mts` — sequential multi-video downloads, stop-on-failure,
    exact partial-save accounting, and UI color mapping.
  - `proofs/placement.mts` — added `loadedmetadata`, recycled-post cleanup, and
    modal isolation proofs with conformance checks and broken-variant
    refutations.
- `npm run prove` / `bun run prove` runs all four proof suites.
- No changes to the extension itself.

## 4.0.6

- **Newer X frontend, subdomains, and lightboxes.** Content script now also
  matches `mobile.x.com` and `pro.x.com`, handles `<article>` posts, lazy
  `videoPlayer`/`videoComponent` mounts, lightbox/immersive media modals
  (scoped so reply composers and sidebar tweets aren't affected), `loadedmetadata`
  events, and a one-time pass at `document_idle`.
- **More resilient post-ID and action-bar detection.** `getTweetId` tries
  `in_reply_to=` and `/analytics` links before general status links, with a URL
  fallback restricted to lightboxes and standalone single-post pages.
  `findActionBar` recognizes engagement-button markers (`reply`/`retweet`/`like`)
  and has a marker-based fallback if `role="group"` is absent.
- **No duplicate buttons on bar switches & auto-restore after bar redraws.**
  Tracking each post's last button moves it when `findActionBar` switches from
  a fallback group to the real row, restores it on the next pointer/focus event
  after a bar redraw, and clears stale buttons if a post element is recycled
  without video.
- **Syndication payload fallbacks.** `background.js` also reads `media_details`
  and non-empty `video.variants` entries when `mediaDetails` is absent.
- **Layout & manifest.** Added `align-self: center` and `flex-shrink: 0` to
  `.xvd` for narrow bars, and raised `minimum_chrome_version` 105 → 111 to match
  `"world": "ISOLATED"`.
- **Proofs.** `proofs/placement.mts` now proves bar-redraw restoration and
  single-button preservation across fallback-to-real bar switches, holds the
  shipped `content.js` to both rules via `compare()`, and checks modal,
  recycling, URL-fallback, `loadedmetadata`, and last-resort-bar regressions.

## 4.0.5

- **Button placement is proven in the repo.** `npm run prove` runs
  `proofs/placement.mts`: gdp-wired proves that a post shows at most one
  download button, that checks never exceed the posts the pointer or focus
  entered plus the videos played, and that entering a post or playing its
  video leaves a button on it and on the post quoting it. The shipped
  `content.js` runs on a small fake page and matches the rule on random runs,
  and four bugs (no duplicate check, no `lastPost` check, a play moving
  `lastPost`, no button on quoting posts) are each refused with a run.
- A known gap, now written down: if a post's video mounts, or X redraws its
  action bar, after the pointer entered it, the button waits for the next play
  or for the pointer to re-enter.
- One button per post assumes `findActionBar` never moves from its fallback
  group to the real reply/repost/like row for the same post. If X ever renders
  them in that order, a post can show two buttons.
- CI runs `npm run prove`. `gdp-wired` is a dev dependency only.
- No changes to the extension itself.

## 4.0.4

- **No more parent-post fallback.** A reply's parent is a separate post on the
  page, so its video is never the one beside the button; the fallback could
  only save a video you weren't looking at. The quoted-post fallback stays.
- **Partial downloads are reported.** When a post has several videos and one
  fails after others started, the button turns amber and says "Saved 1 of 2
  videos. Video 2: …" instead of a plain red failure. Red now always means
  nothing was saved. A retry still saves every video again.
- Withheld or restricted posts, which the lookup returns as a
  `TweetTombstone`, now say "This post is unavailable or restricted." instead
  of "No downloadable video was found in that post."
- The lookup sends the token X's own embed derives from the post ID, instead of
  relying on the endpoint accepting any value.
- The button's accessible label follows its tooltip ("Download started", the
  error reason), then returns to the idle label, so screen readers can read
  the result.
- `content.js`: the remaining inline X.com selectors (`video`, the action-row
  controls) are named constants, and every selector has a comment.
- Tooling: ESLint checks `background.js` with service-worker globals, so a
  stray `window` or `document` is an error (`globals` 15 → 17, whose
  service-worker set includes `AbortSignal`). CI's token is read-only
  (`permissions: contents: read`).
- Checked with gdp-wired outside the repo: the button's state machine (one
  request in flight, every reply lands on the click that sent it, every result
  resets), the report's colours and `bestMp4Variant()` are proven, and the
  shipped `content.js` and `bestMp4Variant()` match those models on random
  runs.

## 4.0.3

- The README is now short: how the extension works, why it is light, its line
  count, and how to install and use it. The manual test checklist moved to
  `CLAUDE.md`.
- Removed `.prettierignore`: Prettier already formats `package-lock.json` the
  way npm writes it.
- No changes to the extension itself.

## 4.0.2

- Downloading from a quote post whose only video is the quoted post's (for
  example on a post's Quotes page) works again. X's API now returns the
  quoted post as `quoted_tweet` instead of `quoted_status`, so the button
  said "No downloadable video was found in that post."

## 4.0.1

- Clicking the button in an x.com tab that stayed open while the extension
  was updated or reloaded now says "Extension was updated. Reload this page."
  instead of the raw "Extension context invalidated." error.
- A video starting or replaying no longer resets the "same post" check for
  the post under the pointer, so X replaying short videos causes no extra
  checks.
- The download icon is sized by its own SVG attributes, so the stylesheet no
  longer has a rule that X's own icons are checked against.
- Both resource changes are microsecond-level: measured on x.com, 4.0.0
  already cost about 0.0015% of one CPU core during constant mouse movement,
  and nothing while idle.

## 4.0.0

Video download only, and no work while you browse.

- **No page watching.** The MutationObserver, its sweep timer and hidden-tab
  handling are gone. A video post gets its button when the pointer or
  keyboard focus enters it, or when its video starts playing, and only that
  post is checked. Scrolling and live page updates trigger no extension work.
- The tweet ID is read when the button is clicked, so reused post markup can
  never send a stale ID.
- Clicks are ignored while a download is starting. This replaces the
  15-second "Extension did not respond" deadline and its per-request
  bookkeeping; the background lookup still times out after 12 seconds.
- **Removed ad hiding** — the CSS rule, the JavaScript ad-marker fallback and
  its `AD` badge.
- **Removed the toolbar-icon download** and its `?`/`!` badges; the inline
  button also appears on post pages. Permissions shrink to `downloads` plus
  the lookup host: `declarativeContent` and the `x.com` host permission are
  gone (the content script still runs on x.com).
- Kept: highest-quality MP4, quoted/parent-post fallback, multi-video
  downloads, Alt/Option-click Save As and filenames.
- Repo: removed the test suite, beads issue tracking, audit artifacts,
  `AGENTS.md` and `CONTRIBUTING.md`. CI runs lint and format checks, and a
  vulnerable transitive dev package (`brace-expansion`) is patched.

## 3.6.1

- Late download responses cannot overwrite a newer attempt's feedback.
- Retained post controls refresh their IDs, disappear when media is removed,
  and invalidate stale requests. Nested quotes use their own links and action
  bars, including while the outer post is still rendering.
- The ad canary uses reversible, extension-owned hiding so reused organic
  cells become visible without overwriting the host page's inline styles.
- Added synthetic background and DOM regression tests to CI. Tests use no
  network, accounts, or real downloads; native browser checks remain separate.
- Development and CI now use Node.js 24 LTS and maintained ESLint 10 tooling.
  Runtime permissions and dependencies are unchanged.

## 3.6.0

- **Less work during active X timelines.** Mutation callbacks now classify
  each changed target once, inspect settled subtrees only inside affected
  posts, and keep root-level insertions local to the newly added subtree. A
  representative real-Chromium workload fell from 741.67 µs to 316.67 µs
  median work per scenario (57.3%) after 20 autoresearch experiments.
- Extension-owned buttons are now recognized through their private identity,
  not the `.xvd` class alone. An unrelated page element using that class can
  no longer suppress button reinjection or have its clicks intercepted.
- Browser behavioral checks validated nested quotes, batched post insertion,
  removed-button restoration, CSS ad hiding, and the JavaScript ad-marker
  fallback; hidden tabs still disconnect the observer and cancel pending work.

## 3.5.1

- Download buttons on a newly rendered quoted video and its outer post are now
  tracked independently, so either mutation-processing order injects both
  buttons without duplicates.

## 3.5.0

- **Lower browser work on active X timelines.** Mutation bursts now inspect
  only the affected tweet blocks instead of running a full-document relational
  selector up to five times per second.
- Candidate tweets are deduplicated, nested quote and outer posts are both
  revisited, and the extension ignores the DOM mutation from its own button.
- Initial load and tab resume still perform one complete discovery pass; hidden
  tabs disconnect the observer and discard all queued work. The existing
  five-second ad-marker canary remains the only infrequent global JavaScript scan.

## 3.4.2

- Content-script sweep throttling now uses one timer instead of separate
  animation-frame and cooldown state, preserving the 200 ms cap with less code.
- A stale feedback timer can no longer clear the result of a newer download.
- Background download replies no longer retain or return unused filenames and
  Chrome download IDs.
- Tooling: the ESLint config is explicitly ESM, local `.pi` state is ignored,
  package-lock metadata is synchronized, and vulnerable transitive dev packages
  are patched.

## 3.4.1

- **Save As no longer false-fails.** `chrome.downloads.download` blocks on
  the Save As dialog, so Alt/Option-click downloads no longer get the 15 s
  "Extension did not respond" deadline — the user sets the pace. A reply
  arriving after a timeout was already reported no longer flips the button
  to a stale green.
- Badge flashes (`?` / `!` / `AD`) are scoped to the tab that triggered
  them instead of appearing on every window's toolbar icon.
- Offline/DNS lookup failures now read "Could not reach X/Twitter. Check
  your connection." instead of the raw "Failed to fetch".
- The tweet ID returned by the syndication API is validated before being
  used in the download filename (defense in depth — it was always digits
  in practice).
- Fallback media source order flipped to quoted tweet before reply parent:
  the quoted video is the one visibly embedded in the post.
- Tooling: eslint lints the extension files as classic scripts
  (`sourceType: 'script'`), matching how Chrome loads them.

## 3.4.0

- **Strictly x.com only.** Dropped `twitter.com` from the content-script
  matches and host permissions (it redirects to x.com). The toolbar icon
  is now greyed out and unclickable everywhere except x.com, via
  `declarativeContent` rules the browser evaluates natively — no extension
  code runs on non-X sites, and clicking the icon elsewhere no longer even
  wakes the service worker.

## 3.3.2

- Sweeps are throttled to one per 200 ms during DOM-mutation bursts
  (previously one per animation frame, ~60/s while scrolling) with a
  trailing-edge timer so the last mutation of a burst is always swept.
  Cuts scroll-time CPU ~90%; button appearance lags at most 200 ms.

## 3.3.1

- **Renamed to xHelper**, superseding the short-lived Distill name from
  3.3.0. (No relation to the Android malware family of the same name.)

## 3.3.0

- **Renamed to Distill** (formerly "X Video Downloader" / xvid — the old
  name collided with the Xvid codec and predated the ad-hiding feature).
  Internal identifiers (`.xvd` CSS classes, repo URL) are unchanged.

## 3.2.0

- **Ad-marker canary with self-healing.** X must visibly label ads, so the
  content script now uses the "Ad"/"Promoted" label as an independent check
  (throttled to once per 5s, riding the existing sweep — no new timers or
  permissions). If a labeled ad is still visible, the structural
  `placementTracking` marker has rotted: the timeline cell is hidden via JS
  as a fallback and the toolbar badge flashes "AD" once per page load so
  the CSS selector gets refreshed. Organic tweets are excluded because ads
  render the label in place of the `<time>` permalink.

## 3.1.0

- **Hides promoted posts (ads) on x.com** — pure CSS, no new permissions,
  no JavaScript on the hot path. Timeline ads collapse with the whole cell;
  sidebar promoted entries are hidden in place. Uses X's
  `placementTracking` marker (verified against the live feed; if X renames
  it, ads reappear until the selector in `content.css` is updated).

## 3.0.2

- Content script: CSS `:has()` selectors now do the sweep filtering
  ("video tweet without a button") and the timestamped-permalink preference
  natively; `minimum_chrome_version` raised 103 → 105 for `:has()`.
- Inline SVG icon is built with `innerHTML` from a fixed literal instead of
  `createElementNS` ceremony (verified x.com serves no Trusted Types CSP
  directives; Chrome ≥130 exempts isolated worlds regardless).

## 3.0.1

- Removed the test suite, fixtures, capture script, and vitest tooling —
  the extension is verified manually; CI now runs lint + format only.
- Removed the obsolete `SECURITY.md` advisory (it covered the removed
  vitest/esbuild dependency chain).
- Simplified the request timeout to native `AbortSignal.timeout()`
  (Chrome 103+), dropped the test-only export block and single-use helpers.

## 3.0.0

Minimal rewrite: the extension is now just the inline download button (plus
the toolbar icon on post pages). ~80% less code, zero idle CPU.

- **Removed the popup entirely** — no picker, settings, previews, or
  copy-URL. Downloads always use the highest-quality MP4 variant.
- **Removed the `storage` permission** (no settings left) and the
  `mobile.twitter.com` host permission (it redirects to x.com).
- Toolbar icon now directly downloads the video of the open post; a badge
  flash signals failure (`?` = not a post page, `!` = lookup failed).
- Alt/Option-click on the inline button still opens Save As.
- Multi-video posts download every video with `_mN` filename suffixes.
- Filenames are now `@user_tweetId[_mN][_WxH].mp4` (no text snippet).
- Content script rewritten around a sweep-based MutationObserver: no URL
  polling interval, styling moved to `content.css`, and the observer fully
  disconnects while the tab is hidden.
- Kept: quoted/parent-tweet media fallback, string-bitrate coercion,
  HTTPS/twimg-only variant filtering, sequential multi-media downloads.
- Repo: ESLint + Prettier with CI lint/format gates, `CONTRIBUTING.md`, and
  `homepage_url` in the manifest (merged from the parallel cleanup PRs);
  release notes consolidated into this file.

## 2.x (historical)

- **2.4.0** — popup thumbnail and duration previews.
- **2.3.1** — removed redundant `activeTab` permission.
- **2.3.0** — popup Download All; stricter URL parsing; string bitrate
  support; mobile.twitter.com support.
- **2.2.0** — multi-media picker, Save As options, copy MP4 URL, quoted-post
  injection fixes, SPA URL-change rescanning.
- **2.0.0** — toolbar popup with quality picker, richer filenames, hover
  states, resilient action-bar detection.
