// bestMp4Variant() selection and security filtering, proven with gdp-wired, and
// the shipped background.js held to the rule on random variant lists.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { bool, fun, nat, no, proveDecision, proveSteps, rule, same, when } from 'gdp-wired';

type Variant = {
  noFirstKeep?: boolean; // omits `!best`, breaking lone bitrate-0 GIF variants
  noAreaTiebreak?: boolean; // omits `area > best.area`, breaking bitrate-less video.variants
  noHostCheck?: boolean; // accepts non-https or non-twimg.com URLs
};

function variantSelection(name: string, v: Variant = {}) {
  return rule(name)
    .inputs({
      isMp4: bool,
      httpsTwimg: bool,
      bitrate: nat,
      area: nat,
    })
    .state({
      hasBest: bool.from(false),
      bestBitrate: 0,
      bestArea: 0,
      bestSafe: bool.from(true),
      anyValid: bool.from(false),
      maxBitrate: 0,
      maxAreaAtMax: 0,
    })
    .flags(
      ({
        isMp4,
        httpsTwimg,
        bitrate,
        area,
        hasBest,
        bestBitrate,
        bestArea,
        anyValid,
        maxBitrate,
        maxAreaAtMax,
      }) => {
        const safe = isMp4.and(httpsTwimg);
        const accepted = v.noHostCheck ? isMp4 : safe;
        const beatsBitrate = bitrate.gt(bestBitrate);
        const beatsArea = v.noAreaTiebreak ? no : bitrate.eq(bestBitrate).and(area.gt(bestArea));
        const firstPick = v.noFirstKeep ? no : hasBest.not();
        const takes = accepted.and(firstPick.or(beatsBitrate, beatsArea));
        const raisesMax = safe.and(anyValid.not().or(bitrate.gt(maxBitrate)));
        const tiesMaxArea = safe.and(anyValid, bitrate.eq(maxBitrate), area.gt(maxAreaAtMax));
        return { safe, accepted, takes, raisesMax, tiesMaxArea };
      }
    )
    .step((s) => ({
      hasBest: s.hasBest.or(s.takes),
      bestBitrate: when(s.takes, s.bitrate, s.bestBitrate),
      bestArea: when(s.takes, s.area, s.bestArea),
      bestSafe: when(s.takes, s.safe, s.bestSafe),
      anyValid: s.anyValid.or(s.safe),
      maxBitrate: when(s.raisesMax, s.bitrate, s.maxBitrate),
      maxAreaAtMax: when(s.raisesMax.or(s.tiesMaxArea), s.area, s.maxAreaAtMax),
    }));
}

const NAMES = {
  onlySafe: 'only https twimg.com video/mp4 variants are ever selected',
  complete: 'any valid MP4 (including a lone bitrate-0 GIF) produces a selection',
  sound: 'no variant is selected when no valid MP4 was seen',
  bestBitrate: 'selected variant always has the highest bitrate among valid MP4s',
  bestArea: 'among equal-bitrate valid MP4s, the highest-resolution variant wins',
  monotone: 'selected quality never degrades as more variants are inspected',
};

function lawsOf(r: ReturnType<typeof variantSelection>) {
  return {
    zeroWhenEmpty: r.law(
      'empty selection has zeroed metrics',
      ({ hasBest, bestBitrate, bestArea, anyValid, maxBitrate, maxAreaAtMax }) =>
        hasBest
          .not()
          .implies(bestBitrate.eq(0).and(bestArea.eq(0)))
          .and(anyValid.not().implies(maxBitrate.eq(0).and(maxAreaAtMax.eq(0))))
    ),
    onlySafe: r.law(NAMES.onlySafe, ({ hasBest, bestSafe }) => hasBest.implies(bestSafe)),
    complete: r.law(NAMES.complete, ({ anyValid, hasBest }) => anyValid.implies(hasBest)),
    sound: r.law(NAMES.sound, ({ hasBest, anyValid }) => hasBest.implies(anyValid)),
    bestBitrate: r.law(NAMES.bestBitrate, ({ hasBest, bestBitrate, maxBitrate }) =>
      hasBest.implies(bestBitrate.eq(maxBitrate))
    ),
    bestArea: r.law(NAMES.bestArea, ({ hasBest, bestArea, maxAreaAtMax }) =>
      hasBest.implies(bestArea.eq(maxAreaAtMax))
    ),
    monotone: r.stepLaw(
      NAMES.monotone,
      ({ bestBitrate, bestArea }, a) =>
        a.hasBest.and(
          a.bestBitrate
            .gt(bestBitrate)
            .or(a.bestBitrate.eq(bestBitrate).and(a.bestArea.atLeast(bestArea)))
        ),
      ({ hasBest }) => hasBest
    ),
  };
}

// Order-independence of the max key on any two variants.
const pickTwo = fun('pickTwo')
  .inputs({
    v1: bool,
    b1: nat,
    a1: nat,
    v2: bool,
    b2: nat,
    a2: nat,
  })
  .returns(({ v1, b1, a1, v2, b2, a2 }) => {
    const take2 = v2.and(v1.not().or(b2.gt(b1), b2.eq(b1).and(a2.gt(a1))));
    return {
      has: v1.or(v2),
      bitrate: when(take2, b2, when(v1, b1, 0)),
      area: when(take2, a2, when(v1, a1, 0)),
    };
  });

const bgSource = new vm.Script(readFileSync(new URL('../background.js', import.meta.url), 'utf8'), {
  filename: 'background.js',
});

function loadBestMp4Variant() {
  const ctx = vm.createContext({
    chrome: { runtime: { onMessage: { addListener: () => {} } }, downloads: {} },
    URL,
  });
  bgSource.runInContext(ctx);
  return ctx.bestMp4Variant as (media: {
    video_info: { variants: Array<{ content_type: string; url: string; bitrate?: unknown }> };
  }) => { url: string; bitrate: number; resolution: string; area: number } | null;
}

const RESOLUTIONS: Array<[string, number]> = [
  ['', 0],
  ['320x180', 320 * 180],
  ['640x360', 640 * 360],
  ['1280x720', 1280 * 720],
  ['1920x1080', 1920 * 1080],
];

function shippedVariants() {
  const bestMp4Variant = loadBestMp4Variant();
  const seen: Array<{ content_type: string; url: string; bitrate?: unknown }> = [];
  let anyValid = false;
  let maxBitrate = 0;
  let maxAreaAtMax = 0;

  return {
    apply(req: { isMp4: boolean; httpsTwimg: boolean; bitrate: number; area: number }) {
      const resEntry = RESOLUTIONS.find(([, a]) => a === req.area) ?? ['', 0];
      const pathRes = resEntry[0] ? `/${resEntry[0]}/` : '/';
      const hosts = req.httpsTwimg
        ? ['https://video.twimg.com', 'https://twimg.com']
        : ['http://video.twimg.com', 'https://evil-twimg.com', 'https://twimg.com.evil.com'];
      const host = hosts[(seen.length + req.bitrate) % hosts.length];
      const url = `${host}/ext_tw_video/1/vid${pathRes}clip.mp4`;
      const mp4Types = ['video/mp4', 'video/mp4; codecs="avc1.640028"', 'VIDEO/MP4'];
      const badTypes = ['application/x-mpegURL', 'video/mp42', 'video/webm'];
      const content_type = req.isMp4
        ? mp4Types[seen.length % mp4Types.length]
        : badTypes[seen.length % badTypes.length];
      // Exercise string bitrates, missing/non-positive, and non-finite values.
      const zeroLike = [undefined, 0, -10, Infinity, 'NaN'];
      const bitrate =
        req.bitrate === 0
          ? zeroLike[seen.length % zeroLike.length]
          : seen.length % 2 === 0
            ? String(req.bitrate)
            : req.bitrate;
      seen.push({ content_type, url, bitrate });

      if (req.isMp4 && req.httpsTwimg) {
        if (!anyValid || req.bitrate > maxBitrate) {
          maxBitrate = req.bitrate;
          maxAreaAtMax = req.area;
        } else if (req.bitrate === maxBitrate && req.area > maxAreaAtMax) {
          maxAreaAtMax = req.area;
        }
        anyValid = true;
      }
    },
    state() {
      const best = bestMp4Variant({ video_info: { variants: seen } });
      const bestSafe = !best
        ? true
        : (() => {
            const p = new URL(best.url);
            return p.protocol === 'https:' && /(^|\.)twimg\.com$/i.test(p.hostname);
          })();
      return {
        hasBest: Boolean(best),
        bestBitrate: best?.bitrate ?? 0,
        bestArea: best?.area ?? 0,
        bestSafe,
        anyValid,
        maxBitrate,
        maxAreaAtMax,
      };
    },
  };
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

const shipped = variantSelection('bestMp4Variant');
const L = lawsOf(shipped);
const laws = [L.zeroWhenEmpty, L.onlySafe, L.complete, L.sound, L.bestBitrate, L.bestArea];

proven(
  'proven: bestMp4Variant (https twimg MP4 only, GIF completeness, optimal bitrate & resolution, monotone)',
  proveSteps(shipped, laws, [L.monotone], { search: false })
);
proven(
  'proven: bestMp4Variant max (bitrate, area) is independent of variant order',
  proveDecision(
    pickTwo.relate(
      'swapping two variants keeps the same winning (has, bitrate, area)',
      (a, b) =>
        same(a.v1, b.v2).and(
          a.b1.eq(b.b2),
          a.a1.eq(b.a2),
          same(a.v2, b.v1),
          a.b2.eq(b.b1),
          a.a2.eq(b.a1)
        ),
      (x, y) => same(x.has, y.has).and(x.bitrate.eq(y.bitrate), x.area.eq(y.area))
    )
  )
);
const cross = shipped.crossCheck(laws, [L.monotone]);
report(`variant laws replay as stated (${cross.checked} checks)`, !cross.failure, cross.failure);

const harness = { current: shippedVariants() };
const bitrates = [0, 256_000, 832_000, 2_176_000];
const conform = shipped.compare(
  {
    init: () => {
      harness.current = shippedVariants();
      return harness.current.state();
    },
    step: (_params, _state, request) => {
      harness.current.apply(request as any);
      return harness.current.state();
    },
  },
  {
    trials: 300,
    depth: 12,
    draw: (rand: (k: number) => number) => ({
      isMp4: rand(4) !== 0,
      httpsTwimg: rand(3) !== 0,
      bitrate: bitrates[rand(bitrates.length)],
      area: RESOLUTIONS[rand(RESOLUTIONS.length)][1],
    }),
    edges: [
      { isMp4: false, httpsTwimg: true, bitrate: 2_176_000, area: 1920 * 1080 },
      { isMp4: true, httpsTwimg: false, bitrate: 2_176_000, area: 1920 * 1080 },
      { isMp4: true, httpsTwimg: true, bitrate: 0, area: 0 },
      { isMp4: true, httpsTwimg: true, bitrate: 0, area: 1280 * 720 },
      { isMp4: true, httpsTwimg: true, bitrate: 832_000, area: 640 * 360 },
      { isMp4: true, httpsTwimg: true, bitrate: 832_000, area: 1280 * 720 },
    ],
  } as any
);
report(
  `shipped background.js bestMp4Variant matches the rule (${conform.checked} fields compared)`,
  !conform.failure,
  conform.failure
);

const broken: [string, Variant, (l: ReturnType<typeof lawsOf>) => [any[], any[]], string][] = [
  ['without !best (drops GIFs)', { noFirstKeep: true }, (l) => [[l.complete], []], NAMES.complete],
  [
    'without area tiebreaker',
    { noAreaTiebreak: true },
    (l) => [[l.zeroWhenEmpty, l.bestBitrate, l.bestArea], []],
    NAMES.bestArea,
  ],
  [
    'without https/twimg host check',
    { noHostCheck: true },
    (l) => [[l.onlySafe], []],
    NAMES.onlySafe,
  ],
];
for (const [label, variant, pick, law] of broken) {
  const r = variantSelection(label, variant);
  const [ls, steps] = pick(lawsOf(r));
  refuted(`broken ${label}: refused`, proveSteps(r, ls, steps), law);
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exitCode = 1;
}
