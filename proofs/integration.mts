// Shipped-code regressions, not proofs. Drive the real click handler, worker
// listener and callback. Only transport, fetch, downloads and the DOM are fakes.
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { FakeElement, loadContentScript } from './fake-dom.mts';
import { dispatch, loadBackground, type Download } from './worker.mts';

const id = '1234567890123456789';
const url = (i: number) => `https://video.twimg.com/${i % 2 ? '640x360/' : ''}clip-${i}.mp4`;
const video = (i: number) => ({
  type: 'video',
  video_info: { variants: i ? [{ content_type: 'video/mp4', url: url(i) }] : [] },
});
const response = (data: object) => async () => ({ ok: true, json: async () => data });
const mixed = {
  quoted_tweet: {
    id_str: '54321',
    user: { screen_name: 'alice' },
    mediaDetails: [video(0), video(1), { type: 'photo' }, video(2)],
  },
};

async function admission() {
  const lookups: string[] = [];
  const downloads: Download[] = [];
  const worker = loadBackground(
    async (url, init) => {
      lookups.push(new URL(url).searchParams.get('id')!);
      assert.equal(init.cache, 'no-store');
      assert.ok(init.signal instanceof AbortSignal);
      return response({ mediaDetails: [video(1)] })();
    },
    async (options) => downloads.push(options)
  );
  for (const other of [null, {}, { action: 'other', id }]) await dispatch(worker, other, false);
  for (const bad of [
    undefined,
    null,
    '',
    '1234',
    '1'.repeat(26),
    ' 12345',
    '12345\n',
    '1234x',
    '-12345',
    {},
    false,
    12345,
    ['12345'],
    { toString: null },
  ]) {
    assert.deepEqual(await dispatch(worker, { action: 'download', id: bad }), {
      ok: false,
      started: 0,
      err: 'Invalid tweet ID.',
    });
  }
  assert.equal(lookups.length, 0);
  assert.equal(downloads.length, 0);
  const valid = ['00001', id, '9'.repeat(25)];
  for (const value of valid)
    assert.deepEqual(await dispatch(worker, { action: 'download', id: value }), {
      ok: true,
      started: 1,
    });
  assert.deepEqual(lookups, valid);
  assert.deepEqual(
    downloads.map((d) => d.filename),
    valid.map((v) => `@video_${v}_640x360.mp4`)
  );
  console.log('ok   listener admission, exact string ID boundaries, rejected requests do no IO');
}

async function serialization() {
  const pending = Array.from({ length: 3 }, () => Promise.withResolvers<number>());
  const calls: string[] = [];
  const worker = loadBackground(
    response({ mediaDetails: [video(1), video(2), video(3)] }),
    async (options) => {
      calls.push(options.url);
      return pending[calls.length - 1].promise;
    }
  );
  let settled = false;
  const result = worker.downloadTweetMedia(id, true).finally(() => {
    settled = true;
  });
  await turn();
  assert.deepEqual(calls, [url(1)]);
  assert.equal(settled, false);
  pending[0].resolve(1);
  await turn();
  assert.deepEqual(calls, [url(1), url(2)]);
  assert.equal(settled, false);
  pending[1].reject(new Error('cancelled'));
  await turn();
  assert.deepEqual(calls, [url(1), url(2)]);
  assert.equal(settled, true);
  assert.equal((await result).started, 1);
  console.log('ok   pending Save As serializes starts; cancellation prevents later starts');
}

async function filenames() {
  for (let total = 1; total <= 12; total++) {
    const mediaDetails = Array.from({ length: total }, (_, i) => [video(0), video(i + 1)]).flat();
    const valid = total % 2 === 1;
    const source = {
      id_str: valid ? '00123' : 'bad/id',
      user: { screen_name: valid ? 'A_'.repeat(15) : 'a'.repeat(31) },
      mediaDetails,
    };
    const calls: Download[] = [];
    const worker = loadBackground(response({ quoted_status: source }), async (options) =>
      calls.push({ ...options })
    );
    assert.equal((await worker.downloadTweetMedia(id, false)).ok, true);
    const base = valid ? `@${'A_'.repeat(15)}_00123` : `@video_${id}`;
    assert.deepEqual(
      calls,
      Array.from({ length: total }, (_, i) => ({
        url: url(i + 1),
        filename: `${base}${total === 1 ? '' : `_m${i + 1}`}${i % 2 ? '' : '_640x360'}.mp4`,
        saveAs: false,
        conflictAction: 'uniquify',
      }))
    );
  }
  const single: Download[] = [];
  const worker = loadBackground(response({ mediaDetails: [video(2)] }), async (options) =>
    single.push(options)
  );
  await worker.downloadTweetMedia(id, false);
  assert.deepEqual(
    single.map((d) => d.filename),
    [`@video_${id}.mp4`]
  );
  console.log('ok   quoted filenames use sanitized fields and contiguous collected-item numbers');
}

function pageFor(postId: string) {
  const pending: { message: object; callback: (reply: unknown) => void }[] = [];
  const runtime = {
    lastError: undefined as { message: string } | undefined,
    sendMessage(message: object, callback: (reply: unknown) => void) {
      pending.push({ message: structuredClone(message), callback });
    },
  };
  const root = new FakeElement('body');
  const post = root.appendChild(new FakeElement('article'));
  const link = post.appendChild(new FakeElement('a', { href: `/alice/status/${postId}` }));
  link.appendChild(new FakeElement('time'));
  const media = post.appendChild(new FakeElement('video'));
  let bar = post.appendChild(new FakeElement('div', { role: 'group' }));
  const page = loadContentScript({ root, runtime });
  const button = () => {
    const btn = bar.children.find(page.isOurs);
    assert.ok(btn?.isConnected);
    return btn;
  };
  return {
    button,
    root,
    media,
    post,
    page,
    link,
    pending,
    start(saveAs = false) {
      page.click(button(), saveAs);
      assert.equal(pending.length, 1);
      assert.ok(button().classList.contains('xvd--busy'));
      const { message, callback } = pending.shift()!;
      return {
        message,
        deliver(reply: unknown, closed = false) {
          runtime.lastError = closed ? { message: 'Message port closed' } : undefined;
          try {
            callback(closed ? undefined : reply);
          } finally {
            runtime.lastError = undefined;
          }
        },
      };
    },
    rescan(redraw: boolean) {
      if (redraw) {
        const next = new FakeElement('div', { role: 'group' });
        bar.replaceWith(next);
        bar = next;
      }
      page.fire('pointerover', root);
      page.fire('pointerover', post);
    },
  };
}

async function roundTrips() {
  for (const saveAs of [true, false])
    for (const [scenario, color, title, count] of [
      ['ok', 'ok', saveAs ? 'Save As opened' : 'Download started', 2],
      ['cancel', 'err', 'USER_CANCELED', 1],
      ['partial', 'part', 'Started 1 of 2 downloads. Video 2: USER_CANCELED', 2],
      ['lookup', 'err', 'That post could not be found.', 0],
      ['closed', 'err', 'Message port closed', 2],
    ] as const) {
      const postId = id;
      const view = pageFor(postId);
      const request = view.start(saveAs);
      assert.deepEqual(request.message, { action: 'download', id: postId, saveAs });
      const calls: Download[] = [];
      const worker = loadBackground(
        scenario === 'lookup' ? async () => ({ ok: false, status: 404 }) : response(mixed),
        async (options) => {
          calls.push({ ...options });
          if (scenario === 'cancel' || (scenario === 'partial' && calls.length === 2))
            throw new Error('USER_CANCELED');
          return calls.length;
        }
      );
      const result = await dispatch(worker, request.message);
      request.deliver(result, scenario === 'closed');
      const btn = view.button();
      assert.equal(btn.className, `xvd xvd--${color}`, scenario);
      assert.equal(btn.title, title);
      assert.equal(btn.attrs['aria-label'], title);
      assert.deepEqual(
        calls,
        [1, 2].slice(0, count).map((i) => ({
          url: url(i),
          filename: `@alice_54321_m${i}${i === 1 ? '_640x360' : ''}.mp4`,
          saveAs,
          conflictAction: 'uniquify',
        }))
      );
      if (scenario === 'partial') {
        const retry = view.start(saveAs);
        retry.deliver(await dispatch(worker, retry.message));
        assert.deepEqual(calls.slice(2), calls.slice(0, 2));
        assert.ok(btn.classList.contains('xvd--ok'));
      }
    }
  console.log(
    'ok   click → worker → callback: collected items, partial retry, errors and both Save As modes'
  );
}

function clickIds() {
  for (const value of ['1234', '9'.repeat(26), '12345extra']) {
    const view = pageFor(value);
    // Neither a lower-priority status link nor the pathname may be substituted.
    view.post.appendChild(new FakeElement('a', { href: '/other/status/99999' }));
    view.page.setPathname('/focal/status/33333');
    view.page.click(view.button());
    assert.equal(view.pending.length, 0);
    assert.equal(view.button().className, 'xvd xvd--err');
    assert.equal(view.button().title, 'Could not find the post link');
  }
  for (const value of ['00001', id, '9'.repeat(25)]) {
    const view = pageFor(value);
    assert.deepEqual(view.start().message, { action: 'download', id: value, saveAs: false });
    view.link.attrs['data-testid'] = 'reply';
    view.link.attrs.href = `/compose/post?in_reply_to=${value}&x=1`;
    assert.equal(view.page.getTweetId(view.post), value);
    view.link.remove();
    view.page.setPathname(`/post/status/${value}/video/1`);
    assert.equal(view.page.getTweetId(view.post), value);
  }
  console.log(
    'ok   click IDs preserve 5–25 digits; invalid winners send nothing and never redirect'
  );
}

async function recycling() {
  const worker = loadBackground(response(mixed));
  for (const change of [
    'same post redraw',
    'same bar',
    'redraw',
    'remove video',
    'missing ID',
    'detached',
  ]) {
    const view = pageFor(id);
    const original = view.button();
    const request = view.start();
    const reply = await dispatch(worker, request.message);
    if (change === 'remove video') view.media.remove();
    if (change === 'missing ID') view.link.attrs.href = '/home';
    else if (change !== 'same post redraw' && change !== 'detached')
      view.link.attrs.href = '/bob/status/67890';
    view.rescan(change === 'redraw' || change === 'same post redraw');
    if (change === 'remove video') {
      assert.equal(original.isConnected, false);
      view.post.appendChild(view.media);
      view.page.fire('loadedmetadata', view.media);
      assert.notEqual(view.button(), original);
    } else {
      assert.equal(view.button(), original);
    }
    // Detach the whole subtree: closest() still finds the original valid ID.
    if (change === 'detached') view.post.remove();
    request.deliver(reply);
    if (change === 'same post redraw') {
      assert.equal(original.className, 'xvd xvd--ok');
      continue;
    }
    assert.equal(original.className, 'xvd', change);
    assert.equal(original.attrs['aria-label'], view.page.idleLabel);
    if (change === 'detached') view.root.appendChild(view.post);
    assert.equal(view.button().className, 'xvd');
    view.link.attrs.href = '/bob/status/67890';
    const next = view.start();
    assert.deepEqual(next.message, { action: 'download', id: '67890', saveAs: false });
    next.deliver(await dispatch(worker, next.message));
    assert.equal(view.button().className, 'xvd xvd--ok');
  }
  console.log(
    'ok   stale replies clear busy without feedback; same-post redraw and next click still work'
  );
}

function overlappingRequests() {
  for (const finishFirst of ['old', 'new', 'return']) {
    const view = pageFor(id);
    const btn = view.button();
    view.page.fire('pointerover', btn); // focus below stays inside the same connected post
    const a = view.start(true);
    view.link.attrs.href = '/bob/status/67890';
    // The recycled button is still connected. No intervening event before click.
    const b = view.start();
    assert.deepEqual(b.message, { action: 'download', id: '67890', saveAs: false });
    view.page.click(btn);
    assert.equal(view.pending.length, 0);
    if (finishFirst === 'return') {
      view.link.attrs.href = `/alice/status/${id}`;
      view.page.click(btn);
      assert.equal(view.pending.length, 0, 'returning to A must reuse its pending request');
      b.deliver(undefined, true);
      assert.equal(btn.className, 'xvd xvd--busy');
      a.deliver({ ok: true, started: 1 });
      assert.equal(btn.title, 'Save As opened');
    } else {
      if (finishFirst === 'old') {
        a.deliver({ ok: true, started: 1 });
        assert.equal(btn.className, 'xvd xvd--busy');
      }
      b.deliver({ ok: false, started: 1, err: 'Video 2 failed' });
      if (finishFirst === 'new') a.deliver(undefined, true);
      assert.equal(btn.className, 'xvd xvd--part');
      assert.equal(btn.title, 'Video 2 failed');
    }
    // Feedback belongs to one post even before the reset timer fires.
    view.link.attrs.href = '/other/status/34567';
    view.page.fire('focusin', btn);
    assert.equal(btn.className, 'xvd');
    assert.equal(btn.attrs['aria-label'], view.page.idleLabel);
  }
  console.log('ok   A → B → A preserves single-flight per ID and ignores out-of-order callbacks');
}

await admission();
clickIds();
overlappingRequests();
await serialization();
await filenames();
await roundTrips();
await recycling();
