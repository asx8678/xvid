// collectMediaItems: a representation choice and an unbounded stable filter.
// Eligibility of a single entry's best MP4 belongs to variants.mts.
import assert from 'node:assert/strict';
import { bool, fun, nat, oneOf, proveSteps, rule, same, when } from 'gdp-wired';
import { brokenDecision, brokenRule, decisions, provenSteps } from './check.mts';
import { loadBackground } from './worker.mts';

const worker = loadBackground(async () => assert.fail('unexpected fetch'));
const url = (tag: number) => `https://video.twimg.com/${tag}.mp4`;
const video = (tag: number, type = 'video') => ({
  type,
  video_info: { variants: tag ? [{ content_type: 'video/mp4', url: url(tag) }] : [] },
});
const entries = oneOf('absent', 'photos', 'blocked', 'ready');
const [EMPTY, MODERN, ALTERNATE, LEGACY, BLOCKED] = [0, 1, 2, 3, 4];
function representation(bug?: 'skip photos' | 'retry blocked' | 'skip empty video') {
  return fun('representation')
    .inputs({
      modern: entries,
      alternate: entries,
      legacy: oneOf('absent', 'empty', 'blocked', 'ready'),
    })
    .returns(({ modern, alternate, legacy }) => {
      const useAlt =
        bug === 'skip photos' ? modern.is('absent').or(modern.is('photos')) : modern.is('absent');
      const chosen = when(useAlt, alternate, modern);
      const absent =
        bug === 'skip empty video'
          ? legacy.is('absent').or(legacy.is('empty'))
          : legacy.is('absent');
      const fallback = when(absent, EMPTY, when(legacy.is('ready'), LEGACY, BLOCKED));
      return {
        result: when(
          chosen.is('ready'),
          when(useAlt, ALTERNATE, MODERN),
          bug === 'retry blocked' ? fallback : when(chosen.is('blocked'), BLOCKED, fallback)
        ),
      };
    });
}
function choiceLaws(f: ReturnType<typeof representation>) {
  return {
    modern: f.law(
      'usable mediaDetails wins',
      (s) => s.modern.is('ready'),
      (o) => o.result.eq(MODERN)
    ),
    alternate: f.law(
      'media_details wins only with absent/empty modern array and usable alternate',
      () => [],
      (o, s) => same(o.result.eq(ALTERNATE), s.modern.is('absent').and(s.alternate.is('ready')))
    ),
    blocked: f.law(
      'recognized but unplayable entries suppress legacy video',
      (s) => s.modern.is('blocked').or(s.modern.is('absent').and(s.alternate.is('blocked'))),
      (o) => o.result.eq(BLOCKED)
    ),
    fallback: f.law(
      'only an absent legacy video allows quote fallback after non-video entries',
      (s) =>
        s.modern
          .is('photos')
          .or(s.modern.is('absent').and(s.alternate.is('absent').or(s.alternate.is('photos')))),
      (o, s) =>
        o.result.eq(when(s.legacy.is('ready'), LEGACY, when(s.legacy.is('absent'), EMPTY, BLOCKED)))
    ),
  };
}
const choose = representation();
decisions(...Object.values(choiceLaws(choose)));
brokenDecision('skip photo-only modern array', choiceLaws(representation('skip photos')).alternate);
brokenDecision('legacy after blocked video', choiceLaws(representation('retry blocked')).blocked);
brokenDecision('skip empty legacy video', choiceLaws(representation('skip empty video')).fallback);
const array = (kind: string, tag: number) => {
  if (kind === 'absent') return [];
  if (kind === 'photos') return [{ type: 'photo' }];
  return [video(kind === 'ready' ? tag : 0)];
};
const comparison = choose.compare(({ modern, alternate, legacy }) => {
  const items = worker.collectMediaItems({
    mediaDetails: array(modern, MODERN),
    media_details: array(alternate, ALTERNATE),
    video: {
      absent: undefined,
      empty: { variants: [] },
      blocked: { variants: [null] },
      ready: { variants: [{ type: 'video/mp4', src: url(LEGACY) }] },
    }[legacy],
  });
  if (items === null) return { result: EMPTY };
  if (!items.length) return { result: BLOCKED };
  assert.equal(items.length, 1);
  return { result: [MODERN, ALTERNATE, LEGACY].find((tag) => url(tag) === items[0].url) ?? -1 };
});
assert.ok(comparison.exhaustive && !comparison.failure, comparison.failure);
assert.equal(comparison.checked, 64);
console.log(`ok   collectMediaItems matches all ${comparison.checked} representation combinations`);

// watch is an arbitrary zero-based input position. rank is that item's one-based
// position in the output, or zero if not seen / filtered out. No bound on length.
function collect(bug?: 'first only' | 'include blocked' | 'prepend' | 'clear on skip') {
  return rule('stable media filter')
    .params({ watch: nat })
    .inputs({ recognized: bool, playable: bool })
    .state({ processed: 0, videos: 0, hasVideo: bool.from(false), count: 0, rank: 0 })
    .step((s) => {
      const wanted = bug === 'include blocked' ? s.recognized : s.recognized.and(s.playable);
      const emit = bug === 'first only' ? wanted.and(s.count.eq(0)) : wanted;
      const rank =
        bug === 'prepend'
          ? when(s.processed.eq(s.watch), 1, when(s.rank.gt(0), s.rank.plus(1), 0))
          : when(s.processed.eq(s.watch), s.count.plus(1), s.rank);
      return {
        processed: s.processed.plus(1),
        videos: s.videos.plus(when(s.recognized, 1, 0)),
        hasVideo: s.hasVideo.or(s.recognized),
        count: when(emit, s.count.plus(1), bug === 'clear on skip' ? 0 : s.count),
        rank: when(emit, rank, s.rank),
      };
    });
}
const cardinality = 'exactly one output per usable video/GIF and none for other entries';
const order = 'every retained input takes the next rank and keeps it';
function filterLaws(r: ReturnType<typeof collect>) {
  return {
    bounds: r.law('count bounded by videos; distinguish null, blocked and nonempty', (s) =>
      s.count
        .atMost(s.videos)
        .and(
          s.videos.atMost(s.processed),
          same(s.hasVideo, s.videos.gt(0)),
          s.rank.atMost(s.count),
          s.rank.gt(0).implies(s.watch.lt(s.processed))
        )
    ),
    count: r.stepLaw(cardinality, (s, a) =>
      s.recognized
        .and(s.playable)
        .implies(a.count.eq(s.count.plus(1)))
        .and(s.recognized.not().or(s.playable.not()).implies(a.count.eq(s.count)))
    ),
    order: r.stepLaw(order, (s, a) =>
      a.rank.eq(
        when(s.watch.eq(s.processed).and(s.recognized, s.playable), s.count.plus(1), s.rank)
      )
    ),
    progress: r.stepLaw(
      'every entry advances once and every recognized entry counts even without an MP4',
      (s, a) =>
        a.processed
          .eq(s.processed.plus(1))
          .and(a.videos.eq(s.videos.plus(when(s.recognized, 1, 0))))
    ),
  };
}
const filter = collect();
const { bounds, ...steps } = filterLaws(filter);
provenSteps(
  'stable media filtering, order, presence and cardinality',
  filter,
  [bounds],
  Object.values(steps)
);
for (const bug of ['first only', 'include blocked', 'clear on skip', 'prepend'] as const) {
  const r = collect(bug);
  const key = bug === 'prepend' ? 'order' : 'count';
  brokenRule(bug, proveSteps(r, [], [filterLaws(r)[key]]), key === 'order' ? order : cardinality);
}

// Every prefix through four entries. Include a photo carrying variants, malformed
// entries, a video with two MP4s, and a bitrate-less animated GIF.
const stream = filter.interpreter();
const kinds = ['null', 'photo', 'malformed', 'blocked', 'video', 'gif'] as const;
let prefixes = 0;
function check(list: (typeof kinds)[number][]) {
  const mediaDetails = list.map((kind, i) => {
    if (kind === 'null') return null;
    if (kind === 'malformed') return { type: 'video', video_info: { variants: {} } };
    const entry = video(
      kind === 'blocked' ? 0 : i + 1,
      kind === 'gif' ? 'animated_gif' : kind === 'photo' ? 'photo' : 'video'
    );
    if (kind === 'video')
      entry.video_info.variants.push({ content_type: 'video/mp4', url: url(99) });
    return entry;
  });
  const items = worker.collectMediaItems({ mediaDetails });
  const inputs = list.map((kind) =>
    filter.encodeInput({
      recognized: kind !== 'null' && kind !== 'photo',
      playable: kind === 'video' || kind === 'gif' || kind === 'photo',
    })
  );
  for (let watch = 0; watch <= list.length; watch++) {
    const params = filter.encodeParams({ watch });
    let state = stream.init(params);
    for (const input of inputs) state = stream.step(params, state, input);
    const { hasVideo, count, rank } = filter.decode(state);
    assert.equal(items !== null, hasVideo, list.join());
    assert.equal(items?.length ?? 0, count, list.join());
    assert.ok(typeof rank === 'number');
    if (rank) assert.equal(items[rank - 1].url, url(watch + 1), list.join());
  }
  prefixes++;
  if (list.length < 4) for (const kind of kinds) check([...list, kind]);
}
check([]);
console.log(`ok   collectMediaItems matches all ${prefixes} mixed prefixes through length four`);
