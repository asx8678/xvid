/* global browser, document, location, Element, clearTimeout, setTimeout, crypto, URL */
// Runs in the ISOLATED world (set in the manifest). Button styling is in content.css.
// After one pass at document_idle, placement runs only on pointer/focus entry
// or media events. Only clicks and buttons with active state need a post ID.

// --- X.com DOM selectors (fragile — first place to check when things break) --
// One post: legacy X uses data-testid="tweet", the newer frontend uses <article>.
// A post quoted inside it matches too, so code checks ownership with closest().
const SEL_TWEET = '[data-testid="tweet"], article';
// Lightbox / immersive media dialog, where <video> sits outside any tweet node.
const SEL_MODAL = '[aria-modal="true"], [role="dialog"]';
const SEL_LINK = 'a[href*="/status/"], a[href*="/statuses/"], a[href*="in_reply_to="]';
// Body text, link cards and inline quotes can reference a different post.
const SEL_EMBED = '[data-testid="tweetText"], [data-testid="card.wrapper"], [role="link"]';
const SEL_EDITOR = '[contenteditable="true"], [data-testid="tweetTextarea_0"]';
const SEL_REPLY_CONTROL = '[data-testid="reply"], [role="group"]';
// The reply/repost/like row is a role="group"; some other widgets are too.
const SEL_GROUP = '[role="group"]';
// Controls in that row: four or more tell it apart from other groups.
const SEL_ACTION = 'button, [role="button"], a[href]';
// Known engagement buttons inside the reply/repost/like row.
const SEL_ACTION_MARKER =
  '[data-testid="reply"], [data-testid="retweet"], [data-testid="unretweet"], [data-testid="like"], [data-testid="unlike"]';
const SEL_BAR_CANDIDATE = `${SEL_GROUP}, ${SEL_ACTION_MARKER}`;
const SEL_HIDDEN = '[hidden], [aria-hidden="true"], [inert]';
// X plays both videos and GIFs in a <video>; videoPlayer/videoComponent cover
// lazy-mounted players before <video> itself is inserted.
const SEL_VIDEO = 'video, [data-testid="videoPlayer"], [data-testid="videoComponent"]';
// -----------------------------------------------------------------------------

const IDLE_TITLE = 'Download video (Alt/Option-click for Save As)';
const IDLE_LABEL = 'Download video. Alt or Option-click opens Save As.';
const RESULT_MS = 3000;
// Capture the whole numeric-looking token, not a valid prefix of a malformed ID.
const STATUS_ID =
  /^\/(?:\w+\/|i\/web\/)?status(?:es)?\/(\d[^/]*)(?:\/(analytics|(?:photo|video)\/\d+))?\/?$/;
const REPLY_PATH = /^\/(?:compose(?:\/(?:post|tweet))?|intent\/tweet)\/?$/;
const POST_HOST = /^(?:(?:www|mobile|pro)\.)?(?:x|twitter)\.com$/i;
const TWEET_ID_RE = /^\d{5,25}$/; // Same string contract as the worker.
const buttons = new WeakSet(); // our buttons (page elements can't forge membership)
const postButtons = new WeakMap(); // last button injected for a post/modal
const waitingForBar = new WeakSet(); // video found before the engagement row mounted
const resetTimers = new WeakMap();
const pendingIds = new WeakMap(); // in-flight post IDs for each button
const stateIds = new WeakMap(); // post currently shown as busy or displaying feedback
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

function isComposer(post) {
  for (const editor of post.querySelectorAll(SEL_EDITOR)) {
    if (isOwned(editor, post, false)) return true;
  }
  return false;
}

function findTweetIdCandidate(post) {
  if (!post) return null;
  const isTweet = post.matches(SEL_TWEET);
  if (!isTweet && isComposer(post)) return null;
  const modal = post.closest(SEL_MODAL);
  let reply, analytics, status;
  for (const link of post.querySelectorAll(SEL_LINK)) {
    if (!isOwned(link, post, isTweet) || link.closest(SEL_MODAL) !== modal) continue;
    const embed = link.parentElement?.closest(SEL_EMBED);
    if (embed && embed !== post && post.contains(embed)) continue;
    let url;
    try {
      url = new URL(link.href, 'https://x.com');
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || !POST_HOST.test(url.host)) continue;
    const match = url.pathname.match(STATUS_ID);
    if (match) {
      if (link.querySelector('time')) return match[1];
      if (match[2] === 'analytics') analytics ??= match[1];
      status ??= match[1];
    } else if (REPLY_PATH.test(url.pathname) && post.contains(link.closest(SEL_REPLY_CONTROL))) {
      const id = url.searchParams.get('in_reply_to');
      if (/^\d/.test(id)) reply ??= id;
    }
  }
  if (reply || analytics || status) return reply ?? analytics ?? status;

  // A sidebar tweet is never the lightbox, even if it's the only mounted tweet.
  const path = location.pathname.match(STATUS_ID);
  if (!path || path[2] === 'analytics') return null;
  if (!isTweet) return path[2] && hasVideo(post, false) ? path[1] : null;
  return !modal && document.querySelectorAll(SEL_TWEET + ', ' + SEL_MODAL).length === 1
    ? path[1]
    : null;
}

// The post's own reply/repost/like bar, never a nested quote's (or, for a
// modal, never a nested tweet's).
function findActionBar(post, isTweet) {
  const candidates = post.querySelectorAll(SEL_BAR_CANDIDATE);
  let fallback = null;
  let controls = null;
  for (let index = candidates.length - 1; index >= 0; index--) {
    const candidate = candidates[index];
    if (!isOwned(candidate, post, isTweet) || candidate.closest(SEL_HIDDEN)) continue;
    if (candidate.matches(SEL_GROUP)) {
      // Player toolbars can mount before the real action row.
      if (candidate.closest(SEL_VIDEO)) continue;
      fallback ??= candidate;
      if (
        !controls &&
        candidate.children.length >= 4 &&
        candidate.querySelectorAll(SEL_ACTION).length >= 4
      ) {
        controls = candidate;
      }
      continue;
    }

    // An engagement marker outranks unrelated groups, even on a roleless row.
    const group = candidate.closest(SEL_GROUP);
    if (group && group !== post && post.contains(group)) return group;
    for (let el = candidate.parentElement; el && el !== post; el = el.parentElement) {
      let ownedActions = 0;
      for (const action of el.querySelectorAll(SEL_ACTION)) {
        if (isOwned(action, post, isTweet) && ++ownedActions === 3) return el;
      }
    }
  }
  return controls ?? fallback;
}

function addButton(post, knownVideo) {
  const isTweet = post.matches(SEL_TWEET);
  const prev = postButtons.get(post);
  if ((!knownVideo && !hasVideo(post, isTweet)) || (!isTweet && isComposer(post))) {
    waitingForBar.delete(post);
    if (prev) {
      clearTimeout(resetTimers.get(prev));
      if (prev.isConnected) prev.remove();
      postButtons.delete(post);
    }
    return;
  }
  const bar = findActionBar(post, isTweet);
  if (!bar) {
    waitingForBar.add(post);
    return;
  }
  waitingForBar.delete(post);

  if (prev) refreshButton(prev, post);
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
  // Retry a missing row only when the pointer or focus reaches a candidate.
  // A detached button still gets restored on any move after a redraw.
  if (post === lastPost && postButtons.get(post)?.isConnected !== false) {
    if (!waitingForBar.has(post)) return refreshButton(postButtons.get(post), post);
    const candidate = target.closest(SEL_BAR_CANDIDATE);
    if (
      !candidate ||
      candidate === post ||
      !post.contains(candidate) ||
      candidate.closest(SEL_VIDEO)
    )
      return;
  }
  lastPost = post;
  placeButtons(post, null);
}

// A virtualized post can switch A → B → A before either request finishes.
function refreshButton(btn, post) {
  const pending = pendingIds.get(btn);
  if (!stateIds.has(btn) && !pending?.size) return;
  const id = getTweetId(post);
  if (stateIds.get(btn) === id) return;
  if (pending?.has(id)) setState(btn, id, 'busy', 'Downloading…');
  else if (stateIds.has(btn)) setState(btn);
}

function setState(btn, id, state = '', title = IDLE_TITLE) {
  clearTimeout(resetTimers.get(btn));
  if (state) stateIds.set(btn, id);
  else stateIds.delete(btn);
  btn.classList.remove('xvd--busy', 'xvd--ok', 'xvd--part', 'xvd--err');
  if (state) btn.classList.add(`xvd--${state}`);
  btn.title = title;
  // Screen readers get the same status the tooltip shows.
  btn.setAttribute('aria-label', state ? title : IDLE_LABEL);
  if (state && state !== 'busy') {
    resetTimers.set(
      btn,
      setTimeout(() => setState(btn), RESULT_MS)
    );
  }
}

function onClick(event) {
  if (!event.isTrusted) return;
  const btn = event.target instanceof Element ? event.target.closest('.xvd') : null;
  if (!btn || !buttons.has(btn)) return;

  event.preventDefault();
  event.stopImmediatePropagation(); // keep X from opening the post

  // Read now, so reused post markup can never send a stale ID.
  const id = getTweetId(findContainer(btn));
  if (!id) {
    setState(btn, id, 'err', 'Could not find the post link');
    return;
  }

  const pending = pendingIds.get(btn) ?? new Set();
  if (pending.has(id) && stateIds.get(btn) === id) return;
  setState(btn, id, 'busy', 'Downloading…');
  if (pending.has(id)) return;
  pending.add(id);
  pendingIds.set(btn, pending);
  const saveAs = event.altKey;
  try {
    const job = crypto.randomUUID();
    followDownload({ action: 'download', id, saveAs, job }, (status) => {
      if (stateIds.get(btn) === id && btn.isConnected && getTweetId(findContainer(btn)) === id) {
        setState(btn, id, 'busy', status);
      }
    }).then(({ ok, saved, title }) => {
      pending.delete(id);
      if (stateIds.get(btn) !== id) return;
      // A recycled or detached button must be released without stale feedback.
      if (!btn.isConnected || getTweetId(findContainer(btn)) !== id) {
        setState(btn);
        return;
      }
      setState(btn, id, ok ? 'ok' : saved > 0 ? 'part' : 'err', title);
    });
  } catch {
    pending.delete(id);
    setState(btn, id, 'err', 'Extension was updated. Reload this page.');
  }
}

const UNKNOWN = 'Could not confirm download status. Check Downloads before retrying.';

// Reject impossible or out-of-order native snapshots. Revision zero is only a
// handoff; after claiming the job, each task start and file save advances it.
function validReceipt(next, previous) {
  const { revision, started, saved, total, done, error } = next;
  if (![revision, started, saved, total].every(Number.isSafeInteger)) return false;
  if (total < 1 || (previous.total !== undefined && total !== previous.total)) return false;
  if (revision <= previous.revision || started < previous.started || saved < previous.saved)
    return false;
  if (saved > started || started > total || started - saved > 1 || typeof done !== 'boolean')
    return false;
  if (revision === 0) return !done && !started && error === undefined;
  if (revision < 1 + started + saved) return false;
  if (saved === total) return done && error === undefined;
  return done ? typeof error === 'string' && error.length > 0 : error === undefined;
}

// One deadline per active message, never a status interval. The app also
// watches for request inactivity and caps each resource transfer at 12 hours.
async function receive(request) {
  const limit = request.action === 'download' ? 60_000 : 13 * 60 * 60 * 1000;
  let timer;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ failure: UNKNOWN }), limit);
  });
  try {
    const reply = await Promise.race([browser.runtime.sendMessage(request), deadline]);
    if (!reply) throw new Error(UNKNOWN);
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

async function followDownload(request, progress) {
  const { job } = request;
  let current = { saved: 0, started: 0, revision: -1 };
  let reconnects = 0;
  for (;;) {
    const began = Date.now();
    let result;
    try {
      result = await receive(request);
    } catch {
      // Reattach on disconnect, never by replaying a submission. Bound rapid
      // failures without penalizing repeated worker sleeps on a large file.
      if (Date.now() - began > 5000) reconnects = 0;
      if (++reconnects <= 2) {
        request = { action: 'watch', job, revision: current.revision };
        continue;
      }
      result = { failure: UNKNOWN };
    }
    if (result.failure || !validReceipt(result, current)) {
      const title = typeof result.failure === 'string' ? result.failure : UNKNOWN;
      return {
        ok: false,
        saved: current.saved,
        title: current.saved
          ? `Saved ${current.saved} of ${current.total} videos. ${title}`
          : title,
      };
    }
    current = result;
    reconnects = 0;
    const { saved, started, total, revision, done, error } = current;
    if (done) {
      if (saved === total)
        return { ok: true, saved, title: total === 1 ? 'Video saved' : `Saved ${saved} videos` };
      return {
        ok: false,
        saved,
        title: saved ? `Saved ${saved} of ${total} videos. Video ${saved + 1}: ${error}` : error,
      };
    }
    if (started > saved)
      progress(total === 1 ? 'Download started' : `Downloading video ${started} of ${total}…`);
    else if (revision > 0) progress(`Waiting to save video ${saved + 1} of ${total}…`);
    request = { action: 'watch', job, revision };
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
