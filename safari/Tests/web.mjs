/* global structuredClone, AbortSignal */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { URL } from 'node:url';
import vm from 'node:vm';
import { FakeElement } from '../../proofs/fake-dom.mts';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const background = read('../Web/background.js');
const content = read('../Web/content.js');
const id = '998877665544332211';
const mp4 = (size, bitrate) => ({
  content_type: 'video/mp4',
  url: `https://video.twimg.com/${size}/film.mp4`,
  bitrate,
});
const best = mp4('1280x720', '100');
const video = {
  type: 'video',
  video_info: {
    variants: [
      mp4('640x480', 100),
      best,
      mp4('1920x1080', 99),
      { ...best, bitrate: 101, url: 'https://twimg.com.example.org/bad' },
    ],
  },
};
const gif = { type: 'animated_gif', video_info: { variants: [mp4('10x20')] } };
const quote = {
  id_str: '12345',
  user: { screen_name: 'q' },
  mediaDetails: [video, { type: 'photo' }, gif],
};
const response = (data) => async () => ({ ok: true, json: async () => data });
const state = (revision, started, saved, done = false, error) => ({
  revision,
  started,
  saved,
  total: 2,
  done,
  error,
});
const submitted = state(0, 0, 0);
const complete = state(5, 2, 2, true);

function fixture(native, fetch = response({ quoted_tweet: quote }), modal = false) {
  const clock = { time: 0 };
  const calls = [],
    messages = [],
    events = new Map();
  const root = new FakeElement('body');
  const post = root.appendChild(
    modal ? new FakeElement('div', { role: 'dialog' }) : new FakeElement('article')
  );
  const link = new FakeElement('a', { href: `/a/status/${id}` });
  if (!modal) post.appendChild(link).appendChild(new FakeElement('time'));
  post.appendChild(new FakeElement('video'));
  const bar = post.appendChild(new FakeElement('div', { role: 'group' }));
  const sendMessage = async (message) => {
    messages.push(structuredClone(message));
    // No worker globals survive across any two messages.
    let receive;
    vm.runInNewContext(background, {
      URL,
      AbortSignal,
      fetch,
      browser: {
        runtime: {
          onMessage: {
            addListener(fn) {
              receive = fn;
            },
          },
          sendNativeMessage(host, body) {
            assert.equal(host, 'local.xHelper.Safari');
            calls.push(structuredClone(body));
            return native(body, calls.length);
          },
        },
      },
    });
    return receive(message);
  };
  vm.runInNewContext(content, {
    URL,
    document: {
      addEventListener: (type, fn) => events.set(type, fn),
      createElement: (tag) => new FakeElement(tag),
      querySelectorAll: (selector) => root.querySelectorAll(selector),
    },
    Element: FakeElement,
    location: { pathname: `/a/status/${id}/video/1` },
    crypto: webcrypto,
    Date: { now: () => clock.time },
    browser: { runtime: { sendMessage } },
    setTimeout: () => 1,
    clearTimeout() {},
  });
  const btn = bar.children[0];
  const click = (altKey = false, isTrusted = true) =>
    events.get('click')({
      target: btn,
      isTrusted,
      altKey,
      preventDefault() {},
      stopImmediatePropagation() {},
    });
  return { btn, link, click, messages, calls, sendMessage, clock };
}

test('Chrome placement, metadata, timeouts, CSS and icons are retained; minimal native permissions', () => {
  const same = (a, b, start, end) =>
    assert.equal(
      a.slice(a.indexOf(start), end ? a.indexOf(end) : undefined),
      b.slice(b.indexOf(start), end ? b.indexOf(end) : undefined)
    );
  same(read('../../content.js'), content, 'const SEL_TWEET', '  const saveAs = event.altKey;');
  same(read('../../background.js'), background, 'async function fetchTweetMetadata');
  same(read('../../background.js'), background, 'const VIDEO_TYPES', 'const LOOKUP_ERRORS');
  for (const name of ['content.css', 'icons/icon16.png', 'icons/icon48.png', 'icons/icon128.png'])
    assert.deepEqual(
      readFileSync(new URL(`../Web/${name}`, import.meta.url)),
      readFileSync(new URL(`../../${name}`, import.meta.url))
    );
  const manifest = JSON.parse(read('../Web/manifest.json'));
  assert.deepEqual(manifest.permissions, ['nativeMessaging']);
  assert.deepEqual(manifest.host_permissions, ['https://cdn.syndication.twimg.com/*']);
  assert.equal(manifest.background.persistent, false);
});

test('trusted Option click, quote, GIF, quality and filenames; starts are not saves', async () => {
  const pending = Promise.withResolvers();
  const f = fixture((body, n) => [submitted, state(2, 1, 0), pending.promise][n - 1]);
  f.click(false, false);
  assert.equal(f.messages.length, 0);
  f.click(true);
  f.click();
  await turn();
  assert.equal(f.btn.className, 'xvd xvd--busy');
  assert.equal(f.btn.title, 'Downloading video 1 of 2…');
  assert.deepEqual(
    f.calls.map((c) => c.action),
    ['submit', 'watch', 'watch']
  );
  assert.deepEqual(f.calls[0], {
    action: 'submit',
    job: f.messages[0].job,
    saveAs: true,
    items: [
      { url: best.url, filename: '@q_12345_m1_1280x720.mp4' },
      { url: gif.video_info.variants[0].url, filename: '@q_12345_m2_10x20.mp4' },
    ],
  });
  pending.resolve(complete);
  await turn();
  assert.equal(f.btn.className, 'xvd xvd--ok');
  assert.equal(f.btn.attrs['aria-label'], 'Saved 2 videos');
});

test('cancellation, failed transfer after start, partial retry and malformed replies', async () => {
  for (const [reply, color, title] of [
    [state(2, 0, 0, true, 'Save As cancelled.'), 'err', /^Save As cancelled/],
    [
      state(4, 1, 1, true, 'Save As cancelled.'),
      'part',
      /^Saved 1 of 2 videos. Video 2: Save As cancelled/,
    ],
    [state(3, 1, 0, true, 'Download interrupted.'), 'err', /^Download interrupted/],
    [state(5, 2, 1, true, 'Download interrupted.'), 'part', /^Saved 1 of 2/],
    [{ ok: true, started: 2 }, 'err', /confirm/],
    [state(0, 2, 2, true), 'err', /confirm/],
    [state(1, 0, 2, true), 'err', /confirm/],
    [submitted, 'err', /confirm/],
  ]) {
    const f = fixture((body, n) =>
      body.action === 'submit' ? submitted : n === 2 ? reply : complete
    );
    f.click(true);
    await turn();
    assert.equal(f.btn.className, `xvd xvd--${color}`);
    assert.match(f.btn.title, title);
    f.click(true);
    await turn();
    assert.equal(f.btn.className, 'xvd xvd--ok');
    assert.notEqual(f.calls[0].job, f.calls[2].job);
  }
});

test('lost launch acknowledgement or worker: watch only, never resubmit; suppress stale lightbox/post feedback', async () => {
  for (const lost of [1, 2]) {
    const f = fixture(
      (body, n) => {
        if (n === lost) throw new Error('worker stopped');
        return n === 1 ? submitted : complete;
      },
      undefined,
      true
    );
    f.click();
    await turn();
    assert.equal(f.messages[0].id, id);
    assert.equal(f.btn.className, 'xvd xvd--ok');
    assert.equal(f.calls.filter((c) => c.action === 'submit').length, 1);
    assert.equal(new Set(f.calls.map((c) => c.job)).size, 1);
  }
  const pending = Promise.withResolvers();
  const f = fixture((body) => (body.action === 'submit' ? submitted : pending.promise));
  f.click();
  await turn();
  f.link.attrs.href = '/b/status/11111';
  pending.resolve(complete);
  await turn();
  assert.equal(f.btn.className, 'xvd');
});

test('repeated slow worker disconnects retain one batch; rapid failures stop without success', async () => {
  const slow = fixture((body, n) => {
    if (n === 1) return submitted;
    if (n === 6) return complete;
    slow.clock.time += 30000;
    throw new Error('sleep');
  });
  slow.click();
  await turn();
  assert.equal(slow.btn.className, 'xvd xvd--ok');
  assert.deepEqual(
    slow.calls.map((c) => c.action),
    ['submit', ...Array(5).fill('watch')]
  );
  const rapid = fixture(() => {
    throw new Error('unavailable');
  });
  rapid.click();
  await turn();
  assert.equal(rapid.btn.className, 'xvd xvd--err');
  assert.deepEqual(
    rapid.calls.map((c) => c.action),
    ['submit', 'watch', 'watch']
  );
});

test('a reused button can start another post and ignores the previous native receipt', async () => {
  const pending = Promise.withResolvers();
  const f = fixture((_, n) => (n === 1 ? pending.promise : complete));
  f.click();
  await turn();
  f.link.attrs.href = '/b/status/22222';
  f.click();
  f.click();
  await turn();
  assert.deepEqual(
    f.messages.map((message) => message.id),
    [id, '22222']
  );
  assert.equal(f.btn.title, 'Saved 2 videos');
  pending.resolve(state(2, 0, 0, true, 'Save As cancelled.'));
  await turn();
  assert.equal(f.btn.title, 'Saved 2 videos');
});

test('own single video wins, lightbox automatic download and media source errors', async () => {
  const f = fixture(
    () => ({ total: 1, revision: 3, started: 1, saved: 1, done: true }),
    response({ mediaDetails: [video], quoted_tweet: quote }),
    true
  );
  f.click();
  await turn();
  assert.equal(f.calls[0].saveAs, false);
  assert.equal(f.btn.title, 'Video saved');
  assert.equal(f.calls[0].items[0].filename, `@video_${id}_1280x720.mp4`);
  for (const [fetch, pattern] of [
    [response({ __typename: 'TweetTombstone' }), /restricted/],
    [response({ mediaDetails: [{ type: 'video' }], quoted_status: quote }), /no direct MP4/],
    [response({ video: { variants: [] }, quoted_tweet: quote }), /no direct MP4/],
    [async () => ({ ok: false, status: 404 }), /not be found/],
    [
      async () => {
        throw Object.assign(new Error(), { name: 'TimeoutError' });
      },
      /Timed out/,
    ],
    [
      async () => {
        throw new Error();
      },
      /connection/,
    ],
  ]) {
    const broken = fixture(() => complete, fetch);
    broken.click();
    await turn();
    assert.equal(broken.calls.length, 0);
    assert.match(broken.btn.title, pattern);
  }
});
