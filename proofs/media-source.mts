// What fetchTweetMetadata does AFTER parsing JSON. Source slots double as opaque
// provenance tags: 0 for a field means requested ID / default screen name.
import assert from 'node:assert/strict';
import { bool, fun, no, oneOf, same, when } from 'gdp-wired';
import { brokenDecision, decisions } from './check.mts';
import { loadBackground } from './worker.mts';

const [NONE, OWN, QUOTE, STATUS, PARENT, BLOCKED, UNAVAILABLE] = [0, 1, 2, 3, 4, 5, 6];
const classes = ['empty', 'blocked', 'ready'] as const;
const media = oneOf(...classes);
type Bug = 'skip blocked' | 'quote first' | 'parent fallback' | 'own metadata' | 'early tombstone';

function selection(bug?: Bug) {
  return fun('source selection')
    .params({
      own: media,
      quote: media,
      status: media,
      tomb: bool,
      quoteTomb: bool,
      statusTomb: bool,
      ownId: bool,
      quoteId: bool,
      statusId: bool,
      ownName: bool,
      quoteName: bool,
      statusName: bool,
    })
    .inputs({ parent: media }) // .relate varies ONLY this input, sharing all params
    .returns((s) => {
      const quotedTomb = s.quoteTomb.or(s.statusTomb);
      let result = when(quotedTomb, UNAVAILABLE, NONE);
      const sources = [
        { slot: OWN, entries: s.own },
        { slot: QUOTE, entries: s.quote },
        { slot: STATUS, entries: s.status },
      ];
      if (bug === 'quote first') [sources[0], sources[1]] = [sources[1], sources[0]];
      if (bug === 'parent fallback') sources.push({ slot: PARENT, entries: s.parent });
      for (const { slot, entries } of sources.reverse()) {
        const blocked = bug === 'skip blocked' ? no : entries.is('blocked');
        result = when(entries.is('ready'), slot, when(blocked, BLOCKED, result));
      }
      result = when(
        bug === 'early tombstone' ? s.tomb.or(quotedTomb) : s.tomb,
        UNAVAILABLE,
        result
      );
      const meta =
        bug === 'own metadata' ? when(result.eq(QUOTE).or(result.eq(STATUS)), OWN, result) : result;
      const field = (own: typeof s.ownId, quote: typeof s.quoteId, status: typeof s.statusId) =>
        when(
          meta.eq(OWN).and(own).or(meta.eq(QUOTE).and(quote), meta.eq(STATUS).and(status)),
          meta,
          0
        );
      return {
        result,
        id: field(s.ownId, s.quoteId, s.statusId),
        name: field(s.ownName, s.quoteName, s.statusName),
      };
    });
}

function laws(f: ReturnType<typeof selection>) {
  return {
    tomb: f.law(
      'root tombstone overrides every source',
      (s) => s.tomb,
      (o) => o.result.eq(UNAVAILABLE)
    ),
    own: f.law(
      'own MP4s dominate both quotes',
      (s) => s.tomb.not().and(s.own.is('ready')),
      (o) => o.result.eq(OWN)
    ),
    quote: f.law(
      'quoted_tweet beats quoted_status',
      (s) => s.tomb.not().and(s.own.is('empty'), s.quote.is('ready')),
      (o) => o.result.eq(QUOTE)
    ),
    status: f.law(
      'quoted_status wins after two empty sources, even after a quoted tombstone',
      (s) => s.tomb.not().and(s.own.is('empty'), s.quote.is('empty'), s.status.is('ready')),
      (o) => o.result.eq(STATUS)
    ),
    blocked: f.law(
      'the first video-bearing source without MP4s stops fallback',
      (s) =>
        s.tomb
          .not()
          .and(
            s.own
              .is('blocked')
              .or(
                s.own.is('empty').and(s.quote.is('blocked')),
                s.own.is('empty').and(s.quote.is('empty'), s.status.is('blocked'))
              )
          ),
      (o) => o.result.eq(BLOCKED)
    ),
    exhausted: f.law(
      'only quoted tombstones distinguish unavailable from no video after exhaustion',
      (s) => s.tomb.not().and(s.own.is('empty'), s.quote.is('empty'), s.status.is('empty')),
      (o, s) => o.result.eq(when(s.quoteTomb.or(s.statusTomb), UNAVAILABLE, NONE))
    ),
    provenance: f.law(
      'successful media and valid fields come from one source, otherwise use field defaults',
      () => [],
      (o, s) =>
        o.result
          .eq(OWN)
          .implies(
            s.own
              .is('ready')
              .and(o.id.eq(when(s.ownId, OWN, 0)), o.name.eq(when(s.ownName, OWN, 0)))
          )
          .and(
            o.result
              .eq(QUOTE)
              .implies(
                s.quote
                  .is('ready')
                  .and(o.id.eq(when(s.quoteId, QUOTE, 0)), o.name.eq(when(s.quoteName, QUOTE, 0)))
              ),
            o.result
              .eq(STATUS)
              .implies(
                s.status
                  .is('ready')
                  .and(
                    o.id.eq(when(s.statusId, STATUS, 0)),
                    o.name.eq(when(s.statusName, STATUS, 0))
                  )
              ),
            o.result.ne(PARENT)
          )
    ),
    parent: f.relate(
      'changing reply-parent media cannot change the outcome or provenance',
      () => [],
      (a, b) => same(a, b)
    ),
  };
}
const select = selection();
decisions(...Object.values(laws(select)));
for (const [bug, law] of [
  ['quote first', 'own'],
  ['skip blocked', 'blocked'],
  ['parent fallback', 'parent'],
  ['own metadata', 'provenance'],
  ['early tombstone', 'status'],
] as const)
  brokenDecision(bug, laws(selection(bug))[law]);

// Enumerate three media classes in each of four slots, three independent tombstone bits and
// six validity bits. Quoted tombstones deliberately need not be media-less.
const ids = ['99999', '11111', '22222', '33333', '44444'];
const names = ['video', 'own', 'quote', 'status', 'parent'];
const url = (slot: number) => `https://video.twimg.com/${names[slot]}.mp4`;
function node(
  slot: number,
  kind: (typeof classes)[number],
  tomb: boolean,
  id: boolean,
  name: boolean
) {
  const variants = kind === 'ready' ? [{ content_type: 'video/mp4', url: url(slot) }] : [];
  return {
    __typename: tomb ? 'TweetTombstone' : 'Tweet',
    id_str: id ? ids[slot] : 'bad/id',
    user: { screen_name: name ? names[slot] : 'bad/name' },
    mediaDetails: kind === 'empty' ? [] : [{ type: 'video', video_info: { variants } }],
  };
}
let data: object;
const worker = loadBackground(async () => ({ ok: true, json: async () => data }));
const errors = new Map([
  [NONE, /No downloadable video/],
  [BLOCKED, /no direct MP4/],
  [UNAVAILABLE, /unavailable or restricted/],
]);
let cases = 0;
for (const own of classes)
  for (const quote of classes)
    for (const status of classes)
      for (const parent of classes) {
        for (let mask = 0; mask < 512; mask++) {
          const bit = (n: number) => Boolean(mask & (1 << n));
          const params = {
            own,
            quote,
            status,
            tomb: bit(0),
            quoteTomb: bit(1),
            statusTomb: bit(2),
            ownId: bit(3),
            quoteId: bit(4),
            statusId: bit(5),
            ownName: bit(6),
            quoteName: bit(7),
            statusName: bit(8),
          };
          const expected = select.run({ parent }, params);
          data = {
            ...node(OWN, own, params.tomb, params.ownId, params.ownName),
            quoted_tweet: node(QUOTE, quote, params.quoteTomb, params.quoteId, params.quoteName),
            quoted_status: node(
              STATUS,
              status,
              params.statusTomb,
              params.statusId,
              params.statusName
            ),
            reply_to: node(PARENT, parent, false, true, true),
          };
          const lookup = worker.fetchTweetMetadata(ids[0]);
          const error = errors.get(expected.result);
          const label = `${own}/${quote}/${status}/${parent} mask=${mask}`;
          if (error) await assert.rejects(lookup, error, label);
          else {
            const actual = await lookup;
            assert.deepEqual(
              Array.from(actual.mediaItems, (item: { url: string }) => item.url),
              [url(expected.result)],
              label
            );
            assert.equal(actual.tweetId, ids[expected.id], label);
            assert.equal(actual.screenName, names[expected.name], label);
          }
          cases++;
        }
      }
assert.equal(cases, 3 ** 4 * 2 ** 9);
console.log(`ok   fetchTweetMetadata matches all ${cases} abstract source/metadata combinations`);
