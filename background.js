const VIDEO_TYPES = new Set(['video', 'animated_gif']);
const REQUEST_TIMEOUT_MS = 12_000;
const TWEET_ID_RE = /^\d{5,25}$/;

const UNAVAILABLE = 'This post is unavailable or restricted.';

const LOOKUP_ERRORS = {
  401: UNAVAILABLE,
  403: UNAVAILABLE,
  404: 'That post could not be found.',
  429: 'Rate limited by X/Twitter. Wait a moment and try again.',
};

// The worker's only event: a download button click. It sleeps otherwise.
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.action !== 'download') return false;

  downloadTweetMedia(msg.id, Boolean(msg.saveAs)).then(reply, (err) =>
    reply({ ok: false, started: 0, err: err?.message || 'Unknown error' })
  );
  return true; // Keep the message channel open for exactly one async response.
});

function isTweetId(id) {
  return typeof id === 'string' && TWEET_ID_RE.test(id);
}

// started counts requests accepted by Chrome, not completed files.
async function downloadTweetMedia(tweetId, saveAs) {
  if (!isTweetId(tweetId)) throw new Error('Invalid tweet ID.');
  const metadata = await fetchTweetMetadata(tweetId);
  const total = metadata.mediaItems.length;

  // Sequential keeps multi-media Save As dialogs usable.
  for (const [index, item] of metadata.mediaItems.entries()) {
    try {
      await chrome.downloads.download({
        url: item.url,
        filename: buildFilename(metadata, item, index),
        conflictAction: 'uniquify',
        saveAs,
      });
    } catch (err) {
      if (!index) throw err;
      // A retry starts the whole list again (uniquify keeps both copies).
      const reason = err?.message || 'Download failed';
      return {
        ok: false,
        started: index,
        err: `Started ${index} of ${total} downloads. Video ${index + 1}: ${reason}`,
      };
    }
  }

  return { ok: true, started: total };
}

async function fetchTweetMetadata(tweetId) {
  // The endpoint requires a token; send the one X's own embed derives from the
  // ID, rather than relying on it accepting any value.
  const token = ((Number(tweetId) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '');
  let response;
  try {
    response = await fetch(
      `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}&token=${token}`,
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS), cache: 'no-store' }
    );
  } catch (err) {
    throw lookupTransportError(err);
  }

  if (!response.ok) {
    try {
      await response.body?.cancel();
    } catch {
      // The HTTP status still explains the failure if the stream already errored.
    }
    throw new Error(LOOKUP_ERRORS[response.status] || `Post lookup failed (${response.status}).`);
  }

  let data;
  try {
    data = await response.json();
  } catch (err) {
    if (err?.name !== 'SyntaxError') throw lookupTransportError(err);
    throw new Error('X/Twitter returned invalid JSON for that post.', { cause: err });
  }

  return selectMediaSource(data, tweetId);
}

// A timeout or disconnect can occur before headers arrive or while reading JSON.
function lookupTransportError(err) {
  return err?.name === 'TimeoutError' || err?.name === 'AbortError'
    ? new Error('Timed out while contacting X/Twitter. Try again.', { cause: err })
    : new Error('Could not reach X/Twitter. Check your connection.', { cause: err });
}

// Keep media and filename fields together. Only the post or its embedded
// quote (current or legacy name) can supply media, never the reply parent.
function selectMediaSource(data, requestedId) {
  if (data?.__typename === 'TweetTombstone') throw new Error(UNAVAILABLE);

  const { quoted_tweet: quote, quoted_status: legacyQuote } = data ?? {};
  for (const source of [data, quote, legacyQuote]) {
    const mediaItems = collectMediaItems(source);
    if (mediaItems === null) continue; // Only absence permits fallback, never an empty list.
    if (!mediaItems.length) {
      throw new Error('The post has video media, but no direct MP4 variants were exposed.');
    }

    // Only use a valid ID and filesystem-safe screen name in the filename.
    const screenName = source.user?.screen_name;
    return {
      tweetId: isTweetId(source.id_str) ? source.id_str : requestedId,
      screenName:
        typeof screenName === 'string' && /^\w{1,30}$/.test(screenName) ? screenName : 'video',
      mediaItems,
    };
  }
  if (quote?.__typename === 'TweetTombstone' || legacyQuote?.__typename === 'TweetTombstone') {
    throw new Error(UNAVAILABLE);
  }
  throw new Error('No downloadable video was found in that post.');
}

// null: no video media (try the quote); []: video media, but no usable MP4.
function collectMediaItems(node) {
  const { mediaDetails, media_details, video } = node ?? {};
  const entries = Array.isArray(mediaDetails) && mediaDetails.length ? mediaDetails : media_details;
  let items = null;
  if (Array.isArray(entries)) {
    for (const entry of entries) {
      if (!VIDEO_TYPES.has(entry?.type)) continue;
      items ??= [];
      const best = bestMp4Variant(entry.video_info?.variants);
      if (best) items.push(best);
    }
  }
  if (items !== null) return items;

  // A legacy video with missing or empty variants still blocks quote fallback.
  if (video == null) return null;
  const best = bestMp4Variant(video.variants, true);
  return best ? [best] : [];
}

function bestMp4Variant(variants, legacy = false) {
  if (!Array.isArray(variants)) return null;
  let best = null;

  for (const variant of variants) {
    if (!variant) continue;
    const type = variant.content_type ?? (legacy ? variant.type : undefined);
    const url = variant.url ?? (legacy ? variant.src : undefined);
    if (typeof type !== 'string' || !/^video\/mp4(?:\s*;|$)/i.test(type.trim())) continue;
    if (typeof url !== 'string') continue;

    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:' || !/(^|\.)twimg\.com$/i.test(parsed.hostname)) continue;

    // The API sometimes serves bitrates as strings. Unusable values rank as 0.
    let rawBitrate;
    try {
      rawBitrate = Number(variant.bitrate);
    } catch {
      rawBitrate = 0;
    }
    const bitrate = Number.isFinite(rawBitrate) && rawBitrate > 0 ? rawBitrate : 0;
    if (best && bitrate < best.bitrate) continue;
    const dimensions = parsed.pathname.match(/\/((\d+)x(\d+))\//);
    const area = dimensions ? Number(dimensions[2]) * Number(dimensions[3]) : 0;

    // `!best` keeps a lone bitrate-0 variant: a GIF has only that one.
    if (!best || bitrate > best.bitrate || area > best.area) {
      best = { url, bitrate, resolution: dimensions?.[1] ?? '', area };
    }
  }

  return best;
}

function buildFilename(metadata, item, index) {
  const parts = [`@${metadata.screenName}`, metadata.tweetId];
  if (metadata.mediaItems.length > 1) parts.push(`m${index + 1}`);
  if (item.resolution) parts.push(item.resolution);
  return `${parts.join('_')}.mp4`;
}
