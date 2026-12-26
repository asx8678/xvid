// Sequential multi-media download & partial-failure accounting in background.js,
// composed with content.js's result color mapping (green / amber / red), proven
// with gdp-wired and checked via the shipped worker message listener.
import assert from 'node:assert/strict';
import { dispatch, loadBackground } from './worker.mts';
import { bool, nat, oneOf, proveSteps, rule, when, yes } from 'gdp-wired';

const COLORS = ['pending', 'ok', 'part', 'err'] as const;

type Variant = {
  noZeroCheck?: boolean; // incorrectly classify zero starts as partial
  offByOneReported?: boolean; // reports `started: index + 1` instead of `index`
  keepGoingAfterFail?: boolean; // continues calling chrome.downloads after a failure
};

function multiDownload(name: string, v: Variant = {}) {
  return rule(name)
    .params({ total: nat })
    .pre(({ total }) => total.atLeast(1))
    .inputs({ succeeds: bool })
    .state({
      index: 0,
      calls: 0,
      started: 0,
      done: bool.from(false),
      ok: bool.from(false),
      reported: 0,
      color: oneOf(...COLORS).from('pending'),
    })
    .flags(({ total, index, done, succeeds }) => {
      const active = v.keepGoingAfterFail ? index.lt(total) : done.not().and(index.lt(total));
      const itemOk = active.and(succeeds);
      const itemFail = active.and(succeeds.not());
      const finishesAll = itemOk.and(index.plus(1).eq(total));
      const partialFail = itemFail.and(v.noZeroCheck ? yes : index.gt(0));
      const firstFail = itemFail.and(partialFail.not());
      return { active, itemOk, itemFail, finishesAll, partialFail, firstFail };
    })
    .step((s) => ({
      calls: s.calls.plus(when(s.active, 1, 0)),
      started: s.started.plus(when(s.itemOk, 1, 0)),
      index: when(
        s.itemOk.or(v.keepGoingAfterFail ? s.itemFail : s.done.and(s.done.not())),
        s.index.plus(1),
        s.index
      ),
      done: s.done.or(s.finishesAll, s.itemFail),
      ok: when(s.finishesAll, yes, s.ok),
      reported: when(
        s.finishesAll,
        s.total,
        when(s.partialFail, v.offByOneReported ? s.index.plus(1) : s.index, s.reported)
      ),
      color: when(
        s.finishesAll,
        'ok',
        when(s.partialFail, 'part', when(s.firstFail, 'err', s.color))
      ),
    }));
}

const NAMES = {
  callsBounded: 'never invokes chrome.downloads.download more than total times',
  stopsOnFail: 'stops immediately on the first failed download',
  greenAll: 'green (ok) means every collected MP4 started',
  amberPartial: 'amber (part) reports the exact nonempty proper prefix that started',
  redZero: 'red (err) means zero downloads started',
  doneColored: 'every finished download attempt has a terminal color',
  noCallsAfterDone: 'no further downloads start after completion or failure',
};

function lawsOf(r: ReturnType<typeof multiDownload>) {
  return {
    progress: r.law(
      'progress counters and reported starts stay aligned',
      ({ total, index, calls, started, done, ok, reported, color }) =>
        index
          .eq(started)
          .and(
            index.atMost(total),
            done.implies(reported.eq(started)),
            done
              .not()
              .implies(
                calls
                  .eq(started)
                  .and(ok.not(), reported.eq(0), color.is('pending'), index.lt(total))
              ),
            done
              .and(ok)
              .implies(color.is('ok').and(started.eq(total), calls.eq(total), reported.eq(total))),
            done
              .and(ok.not())
              .implies(
                calls
                  .eq(started.plus(1))
                  .and(
                    started.lt(total),
                    started.gt(0).implies(color.is('part').and(reported.eq(started))),
                    started.eq(0).implies(color.is('err').and(reported.eq(0)))
                  )
              )
          )
    ),
    callsBounded: r.law(NAMES.callsBounded, ({ calls, total }) => calls.atMost(total)),
    stopsOnFail: r.law(NAMES.stopsOnFail, ({ done, ok, calls, started }) =>
      done.and(ok.not()).implies(calls.eq(started.plus(1)))
    ),
    greenAll: r.law(NAMES.greenAll, ({ color, done, ok, started, calls, total }) =>
      color.is('ok').implies(done.and(ok, started.eq(total), calls.eq(total)))
    ),
    amberPartial: r.law(NAMES.amberPartial, ({ color, done, ok, reported, started, total }) =>
      color
        .is('part')
        .implies(done.and(ok.not(), reported.eq(started), started.gt(0), started.lt(total)))
    ),
    redZero: r.law(NAMES.redZero, ({ color, done, ok, started, reported }) =>
      color.is('err').implies(done.and(ok.not(), started.eq(0), reported.eq(0)))
    ),
    doneColored: r.law(NAMES.doneColored, ({ done, color }) =>
      done.implies(color.is('pending').not())
    ),
    noCallsAfterDone: r.stepLaw(
      NAMES.noCallsAfterDone,
      ({ calls }, a) => a.calls.eq(calls),
      ({ done }) => done
    ),
  };
}

async function runShippedDownload(total: number, outcomes: boolean[]) {
  let calls = 0;
  let started = 0;
  const mediaDetails = Array.from({ length: total }, (_, i) => ({
    type: 'video',
    video_info: {
      variants: [
        {
          content_type: 'video/mp4',
          bitrate: 2_176_000,
          url: `https://video.twimg.com/ext_tw_video/${i + 1}/vid/1280x720/clip.mp4`,
        },
      ],
    },
  }));

  const ctx = loadBackground(
    async () => ({
      ok: true,
      json: async () => ({ id_str: '1234567890', user: { screen_name: 'alice' }, mediaDetails }),
    }),
    async () => {
      const ok = outcomes[calls] ?? false;
      calls++;
      if (!ok) throw new Error('USER_CANCELED');
      started++;
      return calls;
    }
  );

  const result = await dispatch(ctx, { action: 'download', id: '1234567890', saveAs: true });
  assert.ok(result);
  const { ok, started: reported } = result;
  const color = ok ? 'ok' : reported > 0 ? 'part' : 'err';
  return { calls, started, done: true, ok, reported, color };
}

const failures: string[] = [];
const report = (label: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `\n       ${detail}` : ''}`);
  if (!ok) failures.push(label);
};
const proven = (label: string, verdict: any) =>
  report(label, verdict.proven && verdict.checked, verdict.proven ? '' : verdict.goal);
const refuted = (label: string, verdict: any, law: string) =>
  report(
    label,
    !verdict.proven && Boolean(verdict.run) && String(verdict.goal).startsWith(law),
    verdict.run ? `run: ${verdict.run.trace.length} steps` : `not refuted by a run: ${verdict.goal}`
  );

const shipped = multiDownload('multi-media download');
const L = lawsOf(shipped);
const laws = [
  L.progress,
  L.callsBounded,
  L.stopsOnFail,
  L.greenAll,
  L.amberPartial,
  L.redZero,
  L.doneColored,
];

proven(
  'proven: multi-media download (stop-on-fail, exact reported starts, green/amber/red mapping)',
  proveSteps(shipped, laws, [L.noCallsAfterDone], { search: false })
);
const cross = shipped.crossCheck(laws, [L.noCallsAfterDone]);
report(`download laws replay as stated (${cross.checked} checks)`, !cross.failure, cross.failure);

// Exhaustively check the shipped listener and downloadTweetMedia() against the proven rule for total = 1..5.
const interp = shipped.interpreter();
let cases = 0;
let mismatch = '';
for (let total = 1; total <= 5 && !mismatch; total++) {
  const params = shipped.encodeParams({ total });
  const combos = 1 << total;
  for (let mask = 0; mask < combos && !mismatch; mask++) {
    const outcomes = Array.from({ length: total }, (_, i) => Boolean((mask >> i) & 1));
    let raw = interp.init(params);
    for (const succeeds of outcomes) {
      raw = interp.step(params, raw, shipped.encodeInput({ succeeds }));
    }
    const model = shipped.decode(raw);
    const actual = await runShippedDownload(total, outcomes);
    const fields = ['calls', 'started', 'done', 'ok', 'reported', 'color'] as const;
    for (const f of fields) {
      if (actual[f] !== model[f]) {
        mismatch = `total=${total} outcomes=[${outcomes.join(',')}]: ${f} is ${model[f]} in rule, ${actual[f]} in background.js`;
        break;
      }
    }
    cases++;
  }
}
report(
  `shipped background.js listener and downloadTweetMedia match the rule (${cases} exhaustive outcomes across 1..5 videos)`,
  !mismatch,
  mismatch
);

async function checkMetadata() {
  const id = '1234567890';
  const url = (name: string, res = '1280x720') => `https://video.twimg.com/vid/${res}/${name}.mp4`;
  const mp4 = (name: string, bitrate: unknown, res?: string) => ({
    content_type: 'VIDEO/MP4; codecs=avc1',
    url: url(name, res),
    bitrate,
  });
  const media = (variants: unknown, type = 'video') => ({ type, video_info: { variants } });
  const video = media([mp4('primary', 800)]);
  const gif = media([mp4('gif', undefined)], 'animated_gif');
  const quote = {
    id_str: '12345',
    user: { screen_name: 'quoted' },
    mediaDetails: [media([mp4('quoted', 5000)])],
  };
  const legacyQuote = {
    id_str: 'bad/id',
    user: { screen_name: '../../not-safe' },
    mediaDetails: [],
    media_details: [null, { type: 'photo' }],
    video: { variants: [null, { type: 'video/mp4', src: url('legacy') }] },
  };
  const tombstone = { __typename: 'TweetTombstone' };
  const response = (json: unknown) => async () => ({ ok: true, json: async () => json });
  const lookup = (json: unknown) => loadBackground(response(json)).fetchTweetMetadata(id);

  const downloads: object[] = [];
  const primary = {
    user: { screen_name: 'alice' },
    mediaDetails: [
      null,
      video,
      media([mp4('small', 100, '640x360'), mp4('tie', '100'), mp4('loser', 99, '1920x1080')]),
      gif,
    ],
    media_details: quote.mediaDetails,
    quoted_tweet: quote,
  };
  const worker = loadBackground(response(primary), async (options) =>
    downloads.push({ ...options })
  );
  assert.equal((await worker.downloadTweetMedia(id, true)).ok, true);
  assert.deepEqual(
    downloads,
    ['primary', 'tie', 'gif'].map((name, index) => ({
      url: url(name),
      filename: `@alice_${id}_m${index + 1}_1280x720.mp4`,
      conflictAction: 'uniquify',
      saveAs: true,
    }))
  );

  const quoted = await lookup({ quoted_tweet: quote, quoted_status: legacyQuote });
  assert.equal(quoted.tweetId, '12345');
  assert.equal(quoted.screenName, 'quoted');
  assert.equal(quoted.mediaItems[0].url, url('quoted'));
  const legacyMedia = await lookup({ mediaDetails: {}, media_details: [gif], quoted_tweet: quote });
  assert.equal(legacyMedia.mediaItems[0].url, url('gif'));
  const legacy = await lookup({ quoted_tweet: tombstone, quoted_status: legacyQuote });
  assert.equal(legacy.tweetId, id);
  assert.equal(legacy.screenName, 'video');
  assert.equal(legacy.mediaItems[0].url, url('legacy'));

  // id_str must really be a string; never round or coerce a filename ID.
  for (const id_str of [12345, ['12345'], { toString: null }]) {
    const metadata = await lookup({ quoted_tweet: { ...quote, id_str } });
    assert.equal(metadata.tweetId, id);
    assert.equal(metadata.screenName, 'quoted');
  }
  const malformed = await lookup({
    mediaDetails: [media([mp4('still-eligible', { toString: null })])],
  });
  assert.equal(malformed.mediaItems[0].bitrate, 0);
  const noMp4 = /video media, but no direct MP4/;
  await assert.rejects(
    lookup({ mediaDetails: [media({ length: 1 })], quoted_tweet: quote }),
    noMp4
  );
  await assert.rejects(lookup({ mediaDetails: [media([])], video: legacyQuote.video }), noMp4);
  assert.equal((await lookup({ video: null, quoted_tweet: quote })).tweetId, quote.id_str);
  for (const video of [{}, { variants: [] }, { variants: null }, { variants: {} }]) {
    await assert.rejects(lookup({ video, quoted_tweet: quote }), noMp4);
    await assert.rejects(lookup({ quoted_tweet: { video }, quoted_status: legacyQuote }), noMp4);
  }
  await assert.rejects(
    lookup({ mediaDetails: [media([{ type: 'video/mp4', src: url('alias') }])] }),
    noMp4
  );
  await assert.rejects(lookup({ ...tombstone, quoted_tweet: quote }), /unavailable or restricted/);
  await assert.rejects(lookup({ quoted_status: tombstone }), /unavailable or restricted/);
  await assert.rejects(
    lookup({ mediaDetails: [{ type: 'photo' }], media_details: [video], reply_to: quote }),
    /No downloadable video/
  );
  await assert.rejects(lookup(null), /No downloadable video/);
  const invalidJson = loadBackground(async () => new Response('{'));
  await assert.rejects(invalidJson.fetchTweetMetadata(id), /invalid JSON/);
  for (const [status, message] of [
    [401, /unavailable or restricted/],
    [403, /unavailable or restricted/],
    [404, /could not be found/],
    [429, /Rate limited/],
    [503, /lookup failed \(503\)/],
  ] as const) {
    let cancelled = false;
    const worker = loadBackground(async () => ({
      ok: false,
      status,
      body: {
        cancel: async () => {
          cancelled = true;
        },
      },
    }));
    await assert.rejects(worker.fetchTweetMetadata(id), message);
    assert.ok(cancelled);
  }
  for (const [name, message] of [
    ['TimeoutError', /Timed out/],
    ['AbortError', /Timed out/],
    ['TypeError', /Could not reach/],
  ] as const) {
    const error = Object.assign(new Error('Connection interrupted'), { name });
    const worker = loadBackground(async () => {
      throw error;
    });
    await assert.rejects(worker.fetchTweetMetadata(id), message);
    // Headers already arrived. Reading or cancelling the body can still fail.
    const interrupted = (status: number) =>
      loadBackground(
        async () =>
          new Response(new ReadableStream({ start: (controller) => controller.error(error) }), {
            status,
          })
      );
    await assert.rejects(interrupted(200).fetchTweetMetadata(id), message);
    await assert.rejects(interrupted(429).fetchTweetMetadata(id), /Rate limited/);
  }
  report(
    'regression: metadata precedence, legacy variants, filenames, malformed and unavailable responses',
    true
  );
}

await checkMetadata();

const broken: [string, Variant, (l: ReturnType<typeof lawsOf>) => [any[], any[]], string][] = [
  [
    'reporting zero starts as amber',
    { noZeroCheck: true },
    (l) => [[l.amberPartial], []],
    NAMES.amberPartial,
  ],
  [
    'with off-by-one reported count',
    { offByOneReported: true },
    (l) => [[l.amberPartial], []],
    NAMES.amberPartial,
  ],
  [
    'continuing after failure',
    { keepGoingAfterFail: true },
    (l) => [[l.stopsOnFail], []],
    NAMES.stopsOnFail,
  ],
];
for (const [label, variant, pick, law] of broken) {
  const r = multiDownload(label, variant);
  const [ls, steps] = pick(lawsOf(r));
  refuted(`broken ${label}: refused`, proveSteps(r, ls, steps), law);
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exitCode = 1;
}
