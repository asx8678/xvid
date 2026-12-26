# xHelper

A Chrome extension that adds a download button to videos on x.com and saves
the highest-quality MP4.

## How it works

The download icon appears in video posts and lightboxes. Clicking it sends the
post ID to the extension's service worker, which looks the post up through X's
public embed API and saves the highest-bitrate MP4 for each video, using
resolution to break ties. A post with no video of its own can save its quoted
post's video.

The Chrome runtime has 608 lines, no dependencies and no build step.

| File            | Lines | Job                                 |
| --------------- | ----: | ----------------------------------- |
| `content.js`    |   338 | adds the button, sends the post ID  |
| `background.js` |   193 | finds the best MP4 and downloads it |
| `content.css`   |    50 | button style                        |
| `manifest.json` |    27 | permissions and wiring              |

## Why it's light

- It doesn't watch the page: no MutationObserver, polling timers or recurring
  page scans. The one-time startup pass checks each eligible post or lightbox
  once. After that, pointer/focus entry and media events check only the
  affected container and any posts quoting it. If a video mounts after entry,
  `loadstart` can add a missing button in the active post. Metadata and play
  events recheck the bar without rediscovering the video, so a redraw can
  still move the same button. If the action row appears after the video,
  pointing at or focusing the row restores the button without leaving the post.
- The service worker sleeps until you click the button.
- It runs only on `x.com` (`x.com`, `mobile.x.com` and `pro.x.com`). Apart from
  that it asks only for `downloads` and access to `cdn.syndication.twimg.com`,
  the post lookup.

## Install

1. Get the code: `git clone https://github.com/asx8678/xvid.git`, or download
   the ZIP from GitHub and unzip it.
2. Open `chrome://extensions` (Edge, Brave and other Chromium browsers work
   too) and turn on **Developer mode**.
3. Click **Load unpacked** and select the folder that contains
   `manifest.json`.
4. Reload any open x.com tabs.

To update, replace the files (or `git pull`), click the reload icon on the
extension's card in `chrome://extensions`, then reload x.com tabs.

## Use

- Point at a video post and click the download icon at the end of its
  reply/repost/like row. Alt/Option-click to choose where to save.
- If the button cannot identify a sidebar post, open that post and try again.
  A sidebar video never inherits the lightbox's post ID.
- Green means Chrome accepted all available MP4 downloads. Amber means only
  some started. Red means an error. Hover over the button for details.
  These colors report download starts, not completed files.
- GIFs save as MP4. Videos without a direct MP4 are skipped. Files are
  named like `@user_1234567890_1280x720.mp4` (`_m1`, `_m2`, … for several).
- Private, deleted and restricted posts usually can't be downloaded. If the
  button stops appearing, X has likely changed its markup; the selectors are
  at the top of `content.js`.

## Development checks

Use Node.js 24.15+ within 24.x. Run `npm ci --ignore-scripts`, `npm run lint`,
`npm run format:check` and `npm run prove`. Nothing in `proofs/` is loaded by
the extension.

- `placement.mts` and `button-state.mts` check placement, work limits, and
  overlapping requests for different posts using the same button.
  `tweet-id.mts` covers link priority, text and card exclusions, and URL
  fallback. A lone article outside dialogs can still use a matching post URL.
  The model cannot determine whether X mounted the focal post.
- `variants.mts`, `media-collection.mts` and `media-source.mts` cover MP4
  ranking, stable filtering and post/quote precedence. A post with video but
  no usable MP4 blocks fallback. `downloads.mts` counts started downloads of
  collected items, not completed files or videos with no usable MP4.
- gdp-wired checks models, not JavaScript equivalence. The suites also run the
  shipped scripts in VMs against generated and enumerated fixtures. `integration.mts`
  connects the click handler and worker using mocked Chrome APIs. The button
  checks the post ID on reply and during activity while it has pending work or
  feedback. Older replies cannot overwrite a newer post's result.
- `npm run prove` also runs the [Safari port](safari/README.md)'s web tests,
  including checks that both browsers use the same placement and media logic.
  The native Safari checks require macOS.

Open `proofs/selectors.html` directly in Chromium to check real DOM selectors
without contacting X. This is separate from `npm run prove` and live-site tests.
