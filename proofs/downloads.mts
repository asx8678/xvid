// Sequential multi-media download & partial-failure accounting in background.js,
// composed with content.js's result color mapping (green / amber / red), proven
// with gdp-wired and checked against shipped downloadTweetMedia().
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { bool, nat, oneOf, proveSteps, rule, when, yes } from 'gdp-wired';

const COLORS = ['pending', 'ok', 'part', 'err'] as const;

type Variant = {
  noZeroCheck?: boolean; // omits `if (!index) throw err`, reporting 0 saved as amber
  offByOneSaved?: boolean; // reports `saved: index + 1` instead of `index`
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
      saved: 0,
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
      saved: when(s.partialFail, v.offByOneSaved ? s.index.plus(1) : s.index, s.saved),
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
  greenAll: 'green (ok) means every video in the post started',
  amberPartial:
    'amber (part) means strictly between 1 and total-1 videos started with exact saved count',
  redZero: 'red (err) means zero videos were saved',
  doneColored: 'every finished download attempt has a terminal color',
  noCallsAfterDone: 'no further downloads start after completion or failure',
};

function lawsOf(r: ReturnType<typeof multiDownload>) {
  return {
    progress: r.law(
      'progress counters stay aligned before completion',
      ({ total, index, calls, started, done, ok, saved, color }) =>
        index
          .eq(started)
          .and(
            index.atMost(total),
            done
              .not()
              .implies(
                calls.eq(started).and(ok.not(), saved.eq(0), color.is('pending'), index.lt(total))
              ),
            done
              .and(ok)
              .implies(color.is('ok').and(started.eq(total), calls.eq(total), saved.eq(0))),
            done
              .and(ok.not())
              .implies(
                calls
                  .eq(started.plus(1))
                  .and(
                    started.lt(total),
                    started.gt(0).implies(color.is('part').and(saved.eq(started))),
                    started.eq(0).implies(color.is('err').and(saved.eq(0)))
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
    amberPartial: r.law(NAMES.amberPartial, ({ color, done, ok, saved, started, total }) =>
      color
        .is('part')
        .implies(done.and(ok.not(), saved.eq(started), started.gt(0), started.lt(total)))
    ),
    redZero: r.law(NAMES.redZero, ({ color, done, ok, started, saved }) =>
      color.is('err').implies(done.and(ok.not(), started.eq(0), saved.eq(0)))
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

const bgSource = new vm.Script(readFileSync(new URL('../background.js', import.meta.url), 'utf8'), {
  filename: 'background.js',
});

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

  const ctx = vm.createContext({
    URL,
    AbortSignal,
    fetch: async () => ({
      ok: true,
      json: async () => ({ id_str: '1234567890', user: { screen_name: 'alice' }, mediaDetails }),
    }),
    chrome: {
      runtime: { onMessage: { addListener: () => {} } },
      downloads: {
        download: async () => {
          const ok = outcomes[calls] ?? false;
          calls++;
          if (!ok) throw new Error('USER_CANCELED');
          started++;
          return calls;
        },
      },
    },
  });
  bgSource.runInContext(ctx);

  let ok = false;
  let saved = 0;
  let color: (typeof COLORS)[number] = 'err';
  try {
    const res = await ctx.downloadTweetMedia('1234567890', true);
    ok = Boolean(res?.ok);
    saved = res?.saved ?? 0;
    color = ok ? 'ok' : saved > 0 ? 'part' : 'err';
  } catch {
    ok = false;
    saved = 0;
    color = 'err';
  }
  return { calls, started, done: true, ok, saved, color };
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
  'proven: multi-media download (stop-on-fail, exact partial-save count, green/amber/red mapping)',
  proveSteps(shipped, laws, [L.noCallsAfterDone], { search: false })
);
const cross = shipped.crossCheck(laws, [L.noCallsAfterDone]);
report(`download laws replay as stated (${cross.checked} checks)`, !cross.failure, cross.failure);

// Exhaustively check shipped downloadTweetMedia() against the proven rule for total = 1..5.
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
    const fields = ['calls', 'started', 'done', 'ok', 'saved', 'color'] as const;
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
  `shipped background.js downloadTweetMedia matches the rule (${cases} exhaustive outcomes across 1..5 videos)`,
  !mismatch,
  mismatch
);

const broken: [string, Variant, (l: ReturnType<typeof lawsOf>) => [any[], any[]], string][] = [
  [
    'without first-item throw (reports 0 saved as amber)',
    { noZeroCheck: true },
    (l) => [[l.amberPartial], []],
    NAMES.amberPartial,
  ],
  [
    'with off-by-one saved count',
    { offByOneSaved: true },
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
