// Runs in the ISOLATED world (set in the manifest). Button styling is in content.css.
// After one pass at document_idle, placement runs only on pointer/focus entry
// or media events. Read the tweet ID only for a click and its reply.

// --- X.com DOM selectors (fragile — first place to check when things break) --
// One post: legacy X uses data-testid="tweet", the newer frontend uses <article>.
// A post quoted inside it matches too, so code checks ownership with closest().
const SEL_TWEET = '[data-testid="tweet"], article';
// Lightbox / immersive media dialog, where <video> sits outside any tweet node.
const SEL_MODAL = '[aria-modal="true"], [role="dialog"]';
// Any link to a post (photo/video links carry the post's ID too).
const SEL_TWEET_LINK = 'a[href*="/status/"], a[href*="/statuses/"]';
// The timestamp link: the post's own permalink, tried before any other link.
const SEL_TIMED_LINK = 'a[href*="/status/"]:has(time), a[href*="/statuses/"]:has(time)';
// Action-bar reply link on the newer X frontend carries the post's own ID.
const SEL_REPLY_LINK = 'a[href*="in_reply_to="]';
// Post's own views/analytics link (never a video attribution or quote link).
const SEL_ANALYTICS_LINK =
  'a[href*="/status/"][href$="/analytics"], a[href*="/statuses/"][href$="/analytics"]';
// The reply/repost/like row is a role="group"; some other widgets are too.
const SEL_GROUP = '[role="group"]';
// Controls in that row: four or more tell it apart from other groups.
const SEL_ACTION = 'button, [role="button"], a[href]';
// Known engagement buttons inside the reply/repost/like row.
const SEL_ACTION_MARKER =
  '[data-testid="reply"], [data-testid="retweet"], [data-testid="unretweet"], [data-testid="like"], [data-testid="unlike"]';
// X plays both videos and GIFs in a <video>; videoPlayer/videoComponent cover
// lazy-mounted players before <video> itself is inserted.
const SEL_VIDEO = 'video, [data-testid="videoPlayer"], [data-testid="videoComponent"]';
// -----------------------------------------------------------------------------

const IDLE_TITLE = 'Download video (Alt/Option-click for Save As)';
const IDLE_LABEL = 'Download video. Alt or Option-click opens Save As.';
const RESULT_MS = 3000;
// Capture the whole numeric-looking token, not a valid prefix of a malformed ID.
const STATUS_ID = /\/status(?:es)?\/(\d[^/?#]*)/;
const REPLY_ID = /[?&]in_reply_to=(\d[^&#]*)/;
const TWEET_ID_RE = /^\d{5,25}$/; // Same string contract as the worker.
const buttons = new WeakSet(); // our buttons (page elements can't forge membership)
const postButtons = new WeakMap(); // last button injected for a post/modal
const resetTimers = new WeakMap();
let lastPost = null;

// Fixed literal, safe for innerHTML: x.com serves no trusted-types CSP
// directives, and Chrome ≥130 exempts isolated worlds from page CSP anyway.
// Sized by its own attributes, so no stylesheet rule is ever tested against
// X's own icons.
const ICON_SVG =
  '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" pointer-events="none"><path d="M12 2a1 1 0 0 1 1 1v10.586l3.293-3.293a1 1 0 1 1 1.414 1.414l-5 5a1 1 0 0 1-1.414 0l-5-5a1 1 0 1 1 1.414-1.414L11 13.586V3a1 1 0 0 1 1-1zM5 20a1 1 0 1 0 0 2h14a1 1 0 1 0 0-2H5z"/></svg>';

function findContainer(target) {
  if (!(target instanceof Element)) return null;
  return target.closest(SEL_TWEET) || target.closest(SEL_MODAL);
}

// For a tweet: owned directly by this tweet, not a nested quote.
// For a modal: owned directly by this modal, not a nested tweet inside it.
function isOwned(el, post, isTweet) {
  return isTweet
    ? el.closest(SEL_TWEET) === post
    : el.closest(SEL_MODAL) === post && !el.closest(SEL_TWEET);
}

// A tweet gets a button for its own video or a quoted post's video; a modal
// only gets one for a video owned by the modal itself (not a tweet inside a
// reply dialog or lightbox sidebar).
function hasVideo(post, isTweet) {
  if (isTweet) return Boolean(post.querySelector(SEL_VIDEO));
  for (const media of post.querySelectorAll(SEL_VIDEO)) {
    if (isOwned(media, post, false)) return true;
  }
  return false;
}

// The post's own permalink (timestamp, reply, and analytics links first); a
// nested quote's or video-attribution link belongs elsewhere.
function getTweetId(post) {
  // Validate the winner, not each candidate. An invalid numeric ID must not
  // redirect the download to a lower-priority link or to the page URL.
  const id = findTweetIdCandidate(post);
  return TWEET_ID_RE.test(id) ? id : null;
}

function findTweetIdCandidate(post) {
  if (!post) return null;
  const isTweet = post.matches(SEL_TWEET);
  const candidates = [
    [SEL_TIMED_LINK, STATUS_ID],
    [SEL_REPLY_LINK, REPLY_ID],
    [SEL_ANALYTICS_LINK, STATUS_ID],
    [SEL_TWEET_LINK, STATUS_ID],
  ];
  for (const [selector, pattern] of candidates) {
    for (const link of post.querySelectorAll(selector)) {
      if (!isOwned(link, post, isTweet)) continue;
      const id = link.href.match(pattern)?.[1];
      if (id) return id;
    }
  }
  // Only a lightbox modal or a standalone single-post page can safely fall back
  // to the URL; a reply or nested quote must not download the page's focal post.
  if (
    !isTweet ||
    (!post.parentElement?.closest(SEL_TWEET) && document.querySelectorAll(SEL_TWEET).length === 1)
  ) {
    return location.pathname.match(STATUS_ID)?.[1] ?? null;
  }
  return null;
}

// The post's own reply/repost/like bar, never a nested quote's (or, for a
// modal, never a nested tweet's).
function findActionBar(post, isTweet) {
  const groups = post.querySelectorAll(SEL_GROUP);
  let fallback = null;
  for (let index = groups.length - 1; index >= 0; index--) {
    const group = groups[index];
    if (!isOwned(group, post, isTweet)) continue;
    fallback ??= group;
    if (group.children.length >= 4 && group.querySelectorAll(SEL_ACTION).length >= 4) {
      return group;
    }
    for (const marker of group.querySelectorAll(SEL_ACTION_MARKER)) {
      if (isOwned(marker, post, isTweet)) return group;
    }
  }
  if (fallback) return fallback;

  // Last resort if X drops role="group" on the engagement bar.
  const markers = post.querySelectorAll(SEL_ACTION_MARKER);
  for (let index = markers.length - 1; index >= 0; index--) {
    const marker = markers[index];
    if (!isOwned(marker, post, isTweet)) continue;
    for (let el = marker.parentElement; el && el !== post; el = el.parentElement) {
      let ownedActions = 0;
      for (const action of el.querySelectorAll(SEL_ACTION)) {
        if (isOwned(action, post, isTweet) && ++ownedActions === 3) return el;
      }
    }
    break;
  }
  return null;
}

function addButton(post, knownVideo) {
  const isTweet = post.matches(SEL_TWEET);
  const prev = postButtons.get(post);
  if (!knownVideo && !hasVideo(post, isTweet)) {
    if (prev) {
      clearTimeout(resetTimers.get(prev));
      if (prev.isConnected) prev.remove();
      postButtons.delete(post);
    }
    return;
  }
  const bar = findActionBar(post, isTweet);
  if (!bar) return;

  if (prev?.parentElement === bar) return;
  for (const child of bar.children) {
    if (buttons.has(child)) return;
  }
  if (prev) {
    bar.appendChild(prev);
    return;
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'xvd';
  btn.title = IDLE_TITLE;
  btn.setAttribute('aria-label', IDLE_LABEL);
  btn.innerHTML = ICON_SVG;
  buttons.add(btn);
  postButtons.set(post, btn);
  bar.appendChild(btn);
}

// A quote's video also qualifies each post quoting it. Only startup passes a
// visited set, so later activity can discover a new or better action bar.
function placeButtons(post, media, visited) {
  for (let p = post; p; p = p.parentElement?.closest(SEL_TWEET)) {
    if (visited?.has(p)) break;
    visited?.add(p);
    // hasVideo looks at descendants, not at the container itself.
    addButton(p, media !== null && media !== p);
  }
}

function onActivity({ target, type }) {
  // A video can mount after entry. Only use this earlier signal for a missing
  // button in the active post; metadata/play still handle late bars and redraws.
  if (type === 'loadstart') {
    if (!lastPost || postButtons.get(lastPost)?.isConnected) return;
    if (target.tagName !== 'VIDEO' || !lastPost.contains(target)) return;
  }

  const post = findContainer(target);
  if (type !== 'pointerover' && type !== 'focusin') {
    // Known video needs no eligibility query, but still recheck the bar.
    if (post) placeButtons(post, target.matches(SEL_VIDEO) ? target : null);
    return;
  }
  // Ignore moves within one post unless its button was detached by a redraw.
  if (post === lastPost && postButtons.get(post)?.isConnected !== false) return;
  lastPost = post;
  placeButtons(post, null);
}

// busy → ok/part/err → idle. A reply for a recycled post goes straight to idle.
function setState(btn, state, title) {
  clearTimeout(resetTimers.get(btn));
  btn.classList.remove('xvd--busy', 'xvd--ok', 'xvd--part', 'xvd--err');
  if (state) btn.classList.add(`xvd--${state}`);
  btn.title = title;
  // Screen readers get the same status the tooltip shows.
  btn.setAttribute('aria-label', state ? title : IDLE_LABEL);
  if (state && state !== 'busy') {
    resetTimers.set(
      btn,
      setTimeout(() => setState(btn, '', IDLE_TITLE), RESULT_MS)
    );
  }
}

function onClick(event) {
  if (!event.isTrusted) return;
  const btn = event.target instanceof Element ? event.target.closest('.xvd') : null;
  if (!btn || !buttons.has(btn)) return;

  event.preventDefault();
  event.stopImmediatePropagation(); // keep X from opening the post
  if (btn.classList.contains('xvd--busy')) return;

  // Read now, so reused post markup can never send a stale ID.
  const id = getTweetId(findContainer(btn));
  if (!id) {
    setState(btn, 'err', 'Could not find the post link');
    return;
  }

  const saveAs = event.altKey;
  setState(btn, 'busy', 'Downloading…');
  try {
    chrome.runtime.sendMessage({ action: 'download', id, saveAs }, (response) => {
      const error = chrome.runtime.lastError; // reading it also silences Chrome's warning
      // X can reuse the same element for another post during a download.
      // Even a detached button may be reattached, so always release busy.
      if (!btn.isConnected || getTweetId(findContainer(btn)) !== id) {
        setState(btn, '', IDLE_TITLE);
        return;
      }
      if (!error && response?.ok) {
        setState(btn, 'ok', saveAs ? 'Save As opened' : 'Download started');
      } else {
        // Amber only when the worker confirmed some downloads started.
        setState(
          btn,
          !error && response?.started > 0 ? 'part' : 'err',
          response?.err || error?.message || 'Download failed'
        );
      }
    });
  } catch {
    // Throws synchronously once the extension was reloaded under this page.
    setState(btn, 'err', 'Extension was updated. Reload this page.');
  }
}

document.addEventListener('click', onClick, true);
// Media events don't bubble, so listen in the capture phase.
for (const type of ['pointerover', 'focusin', 'loadstart', 'play', 'loadedmetadata']) {
  document.addEventListener(type, onActivity, { capture: true, passive: true });
}
{
  const visited = new Set();
  for (const media of document.querySelectorAll(SEL_VIDEO)) {
    placeButtons(findContainer(media), media, visited);
  }
}
