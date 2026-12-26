// Where content.js puts its download buttons, proven with gdp-wired, and the
// shipped content.js held to the same rule on random runs. `npm run prove`.
//
// The model: one post O with a quoted post Q inside it (X renders one level of
// quote) and two unrelated posts. The page sends pointer, focus and play
// events; X also mounts videos, renders a post's button group and redraws it.
// That group is the real reply/repost/like row or, where findActionBar finds
// none, its fallback group. For pointer/focus events, real means targeting
// the bar when present, otherwise the event lands on text or video.
import { bool, max, nat, no, oneOf, proveSteps, rule, when } from 'gdp-wired';
import { FakeElement, loadContentScript } from './fake-dom.mts';
import { measurePlacement } from './placement-work.mts';

const EVENTS = [
  'pointer',
  'focus',
  'play',
  'meta',
  'loadstart',
  'mountO',
  'unmountO',
  'mountQ',
  'barO',
  'barQ',
  'rerenderO',
  'rerenderQ',
];
// Posts: 0 none, 1 O, 2 Q (inside O), 3 and 4 others. Bars: 0 none, 1 fallback group, 2 real row.
const [NO_BAR, FALLBACK, REAL] = [0, 1, 2];

// Every option off is content.js as shipped; each one on is a bug kept as a test.
type Variant = {
  noDupCheck?: boolean; // addButton without its "bar already has our button" check
  noDedupe?: boolean; // onActivity without its `post === lastPost` check
  rescanKnownVideo?: boolean; // a video event also queries for video eligibility
  skipLate?: boolean; // a late video waits for metadata even in the active post
  skipLateBar?: boolean; // an already active post ignores its newly mounted row
  playMovesLast?: boolean; // a media event updates lastPost too
  noOuterPosts?: boolean; // only the post itself gets a button, not the post quoting it
  noReconnectCheck?: boolean; // ignore detached buttons when staying in the same post
  noRecycleClear?: boolean; // addButton skips deleting postButtons/button when video disappears
  barCanSwitch?: boolean; // X shows a fallback group first and the real row later
};

function placement(name: string, v: Variant = {}) {
  return (
    rule(name)
      .inputs({ ev: oneOf(...EVENTS), t: nat, real: bool })
      .state({
        last: 0,
        oVid: bool.from(false),
        qVid: bool.from(false),
        oBar: 0,
        qBar: 0,
        oF: 0,
        oR: 0,
        qF: 0,
        qR: 0,
        oHad: bool.from(false),
        qHad: bool.from(false),
        oWaiting: bool.from(false),
        qWaiting: bool.from(false),
        scans: 0,
        videoQueries: 0,
        prev: 0,
        entries: 0,
        plays: 0,
        lost: 0,
        arrivals: 0,
      })
      // Media events come from a mounted video.
      .assume(({ ev, t, oVid, qVid }) =>
        t.atMost(4).and(
          ev
            .is('play')
            .or(ev.is('meta'), ev.is('loadstart'))
            .implies(t.eq(1).implies(oVid).and(t.eq(2).implies(qVid)))
        )
      )
      .flags(
        ({
          ev,
          t,
          real,
          last,
          oVid,
          qVid,
          oBar,
          qBar,
          oF,
          oR,
          qF,
          qR,
          oHad,
          qHad,
          oWaiting,
          qWaiting,
        }) => {
          const isNP = ev.is('pointer').or(ev.is('focus'));
          const isPlay = ev.is('play').or(ev.is('meta'), ev.is('loadstart'));
          // Q is inside O. The unrelated posts have no action bars in this model.
          const activeMissing = last
            .eq(1)
            .and(t.eq(1).or(t.eq(2)), oF.plus(oR).eq(0))
            .or(last.eq(2).and(t.eq(2), qF.plus(qR).eq(0)), last.eq(t).and(t.atLeast(3)));
          const lateVideo = ev.is('loadstart').and(activeMissing);
          const lateBar = isNP.and(
            t.eq(last),
            real,
            t
              .eq(1)
              .and(oWaiting, oBar.gt(NO_BAR))
              .or(t.eq(2).and(qWaiting, qBar.gt(NO_BAR)))
          );
          const oDetached = oHad.and(oF.plus(oR).eq(0));
          const qDetached = qHad.and(qF.plus(qR).eq(0));
          const retry = v.noReconnectCheck
            ? t.lt(0)
            : t.eq(1).and(oDetached).or(t.eq(2).and(qDetached));
          const moved = v.noDedupe
            ? isNP
            : isNP.and(
                t
                  .eq(last)
                  .not()
                  .or(retry, v.skipLateBar ? no : lateBar)
              );
          const scanning = moved
            .or(ev.is('play'), ev.is('meta'), v.skipLate ? no : lateVideo)
            .and(t.atLeast(1));
          const scanO = scanning.and(v.noOuterPosts ? t.eq(1) : t.eq(1).or(t.eq(2)));
          const scanQ = scanning.and(t.eq(2));
          const clearO = scanO.and(oVid.not(), qVid.not());
          const freeO = v.noDupCheck ? oBar.atLeast(0) : when(oBar.eq(REAL), oR, oF).eq(0);
          const freeQ = v.noDupCheck ? qBar.atLeast(0) : when(qBar.eq(REAL), qR, qF).eq(0);
          const addO = scanO.and(oVid.or(qVid), oBar.atLeast(FALLBACK), freeO);
          const addQ = scanQ.and(qVid, qBar.atLeast(FALLBACK), freeQ);
          return {
            isNP,
            isPlay,
            lateVideo,
            lateBar,
            oDetached,
            qDetached,
            scanning,
            scanO,
            scanQ,
            clearO,
            addO,
            addQ,
            addOF: addO.and(oBar.eq(FALLBACK)),
            addOR: addO.and(oBar.eq(REAL)),
            addQF: addQ.and(qBar.eq(FALLBACK)),
            addQR: addQ.and(qBar.eq(REAL)),
            oLost: ev.is('rerenderO').and(oF.plus(oR).gt(0)),
            qLost: ev.is('rerenderQ').and(qF.plus(qR).gt(0)),
          };
        }
      )
      .step((s) => {
        const { ev, t, real, isNP, isPlay, scanning } = s;
        const bar = (b: typeof s.oBar, event: string) =>
          v.barCanSwitch
            ? when(ev.is(event), when(real, REAL, max(b, FALLBACK)), b)
            : when(ev.is(event).and(b.eq(NO_BAR)), when(real, REAL, FALLBACK), b);
        const dropO = ev.is('rerenderO').or(v.noRecycleClear ? no : s.clearO);
        const fallbackCount = (
          n: typeof s.oF,
          addF: typeof isNP,
          addR: typeof isNP,
          drop: typeof isNP
        ) =>
          when(
            drop,
            0,
            v.barCanSwitch && !v.noDupCheck
              ? when(addR, 0, n.plus(when(addF, 1, 0)))
              : n.plus(when(addF, 1, 0))
          );
        const realCount = (n: typeof s.oR, addR: typeof isNP, drop: typeof isNP) =>
          when(drop, 0, n.plus(when(addR, 1, 0)));
        const checkVideo = v.rescanKnownVideo ? scanning : scanning.and(isNP);
        return {
          last: when(v.playMovesLast ? isNP.or(isPlay) : isNP, t, s.last),
          oVid: when(ev.is('unmountO'), no, s.oVid.or(ev.is('mountO'))),
          qVid: s.qVid.or(ev.is('mountQ')),
          oBar: bar(s.oBar, 'barO'),
          qBar: bar(s.qBar, 'barQ'),
          oF: fallbackCount(s.oF, s.addOF, s.addOR, dropO),
          oR: realCount(s.oR, s.addOR, dropO),
          qF: fallbackCount(s.qF, s.addQF, s.addQR, ev.is('rerenderQ')),
          qR: realCount(s.qR, s.addQR, ev.is('rerenderQ')),
          oHad: when(v.noRecycleClear ? no : s.clearO, no, s.oHad.or(s.addO)),
          qHad: s.qHad.or(s.addQ),
          oWaiting: when(s.scanO, s.oBar.eq(NO_BAR).and(s.oVid.or(s.qVid)), s.oWaiting),
          qWaiting: when(s.scanQ, s.qBar.eq(NO_BAR).and(s.qVid), s.qWaiting),
          scans: s.scans.plus(when(scanning, 1, 0)),
          videoQueries: s.videoQueries.plus(
            when(checkVideo, v.noOuterPosts ? 1 : when(t.eq(2), 2, 1), 0)
          ),
          prev: when(isNP, t, s.prev),
          entries: s.entries.plus(when(isNP.and(t.eq(s.prev).not(), t.atLeast(1)), 1, 0)),
          plays: s.plays.plus(when(isPlay.and(t.atLeast(1)), 1, 0)),
          lost: s.lost.plus(when(s.oLost.or(s.qLost), 1, 0)),
          arrivals: s.arrivals.plus(
            when(
              ev
                .is('barO')
                .and(s.oBar.eq(NO_BAR), s.oWaiting)
                .or(ev.is('barQ').and(s.qBar.eq(NO_BAR), s.qWaiting)),
              1,
              0
            )
          ),
        };
      })
  );
}

const NAMES = {
  onePerPost: 'a post shows at most one download button',
  work: 'checks never exceed entries, media events, dropped buttons and late bar arrivals',
  entry:
    'entering a post or playing/loading its video leaves a button on it and on the post quoting it',
  restore: 'a pointer or focus event restores a button dropped by a bar redraw',
  recycle: 'scanning a recycled post without videos removes any stale button and clears retries',
  knownVideo: 'a video event does not query to rediscover video eligibility',
  late: 'a video starting to load restores a missing button in the active post',
  lateBar: 'entering a late action bar places the missing button without leaving the post',
  gap: 'any pointer or focus move in a video post leaves it a button',
};

function lawsOf(r: ReturnType<typeof placement>) {
  // A post with a video and a bar has a button in the bar findActionBar returns.
  const shows = (vid: any, bar: any, fallback: any, realRow: any) =>
    vid.and(bar.atLeast(FALLBACK)).implies(when(bar.eq(REAL), realRow, fallback).atLeast(1));
  const showsO = (a: any) => shows(a.oVid.or(a.qVid), a.oBar, a.oF, a.oR);
  const showsQ = (a: any) => shows(a.qVid, a.qBar, a.qF, a.qR);
  return {
    // Helpers the main laws need, stated so the prover runs alone.
    barKinds: r.law('a bar is none, the fallback group or the real row', ({ oBar, qBar }) =>
      oBar.atMost(REAL).and(qBar.atMost(REAL))
    ),
    barsAgree: r.law(
      'buttons sit only in the bar findActionBar returns now',
      ({ oBar, qBar, oF, oR, qF, qR }) =>
        oBar
          .eq(REAL)
          .implies(oF.eq(0))
          .and(
            oBar.atMost(FALLBACK).implies(oR.eq(0)),
            oBar.eq(NO_BAR).implies(oF.eq(0)),
            qBar.eq(REAL).implies(qF.eq(0)),
            qBar.atMost(FALLBACK).implies(qR.eq(0)),
            qBar.eq(NO_BAR).implies(qF.eq(0))
          )
    ),
    countNeedsHad: r.law(
      'any attached button marks the post as seen',
      ({ oF, oR, qF, qR, oHad, qHad }) =>
        oF.plus(oR).gt(0).implies(oHad).and(qF.plus(qR).gt(0).implies(qHad))
    ),
    hadNeedsVidBar: r.law(
      'a seen post has an action bar (and Q still has its video)',
      ({ oHad, qHad, qVid, oBar, qBar }) =>
        oHad.implies(oBar.atLeast(FALLBACK)).and(qHad.implies(qVid.and(qBar.atLeast(FALLBACK))))
    ),
    workBound: r.law(
      'each dropped button or late bar allows at most one extra scan',
      ({
        scans,
        entries,
        plays,
        lost,
        arrivals,
        oHad,
        qHad,
        oF,
        oR,
        qF,
        qR,
        oWaiting,
        qWaiting,
        oBar,
        qBar,
      }) => {
        const oDet = oHad.and(oF.plus(oR).eq(0));
        const qDet = qHad.and(qF.plus(qR).eq(0));
        return scans
          .plus(when(oDet, 1, 0))
          .plus(when(qDet, 1, 0))
          .plus(when(oWaiting.and(oBar.gt(NO_BAR)), 1, 0))
          .plus(when(qWaiting.and(qBar.gt(NO_BAR)), 1, 0))
          .atMost(entries.plus(plays).plus(lost).plus(arrivals));
      }
    ),
    lastIsPrev: r.law('lastPost is the post of the last pointer or focus event', ({ last, prev }) =>
      last.eq(prev)
    ),
    // The laws that matter.
    onePerPost: r.law(NAMES.onePerPost, ({ oF, oR, qF, qR }) =>
      oF.plus(oR).atMost(1).and(qF.plus(qR).atMost(1))
    ),
    work: r.law(NAMES.work, ({ scans, entries, plays, lost, arrivals }) =>
      scans.atMost(entries.plus(plays).plus(lost).plus(arrivals))
    ),
    entry: r.stepLaw(
      NAMES.entry,
      ({ t }, a) => showsO(a).and(t.eq(2).implies(showsQ(a))),
      ({ scanning, t }) => scanning.and(t.eq(1).or(t.eq(2)))
    ),
    restore: r.stepLaw(
      NAMES.restore,
      ({ t }, a) =>
        t
          .eq(1)
          .implies(showsO(a))
          .and(t.eq(2).implies(showsQ(a))),
      ({ isNP, t, oDetached, qDetached }) =>
        isNP.and(t.eq(1).and(oDetached).or(t.eq(2).and(qDetached)))
    ),
    recycle: r.stepLaw(
      NAMES.recycle,
      (_e, a) => a.oF.plus(a.oR).eq(0).and(a.oHad.not()),
      ({ clearO }) => clearO
    ),
    knownVideo: r.stepLaw(
      NAMES.knownVideo,
      ({ videoQueries }, a) => a.videoQueries.eq(videoQueries),
      ({ isPlay }) => isPlay
    ),
    late: r.stepLaw(
      NAMES.late,
      ({ last }, a) =>
        last
          .eq(1)
          .implies(showsO(a))
          .and(last.eq(2).implies(showsQ(a))),
      ({ lateVideo }) => lateVideo
    ),
    lateBar: r.stepLaw(
      NAMES.lateBar,
      ({ t }, a) =>
        t
          .eq(1)
          .implies(showsO(a))
          .and(t.eq(2).implies(showsQ(a))),
      ({ lateBar }) => lateBar
    ),
    // A silent DOM change without a media event is not observable from an
    // unrelated pointer move unless we scan on every move. Keep this refuted.
    gap: r.stepLaw(
      NAMES.gap,
      (_e, a) => showsO(a),
      ({ isNP, t }) => isNP.and(t.eq(1))
    ),
  };
}

// The shipped content.js on a fake page, read back as the model's state.
function shippedPage(options: { barCanSwitch?: boolean } = {}) {
  const script = loadContentScript();
  const body = new FakeElement('body');
  const outside = body.appendChild(new FakeElement('div'));
  const makePost = (parent: FakeElement) => {
    const post = parent.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    post.appendChild(new FakeElement('div')); // its text: where the pointer lands
    return post;
  };
  const o = makePost(body);
  const q = makePost(o.appendChild(new FakeElement('div'))); // the quote card
  const p3 = makePost(body);
  const p4 = makePost(body);
  const posts = [null, o, q, p3, p4];
  const videos = new Map<FakeElement | null, FakeElement>(); // a post's own video
  const bars = new Map<FakeElement, { fallback?: FakeElement; real?: FakeElement }>();
  let scans = 0;
  let lost = 0;

  const makeBar = (level: number) => {
    const group = new FakeElement('div', { role: 'group' });
    if (level === REAL) for (let i = 0; i < 4; i++) group.appendChild(new FakeElement('button'));
    else group.appendChild(new FakeElement('div'));
    return group;
  };
  const mount = (post: FakeElement | null) => {
    if (!videos.has(post))
      videos.set(post, (post ?? outside).appendChild(new FakeElement('video')));
  };
  const pointerTarget = (post: FakeElement | null, real: boolean) => {
    if (!post) return outside;
    if (!real) return post.children[0];
    const bar = bars.get(post)?.real ?? bars.get(post)?.fallback;
    if (bar?.children[0]) return bar.children[0];
    return videos.get(post) ?? post.children[0];
  };

  return {
    apply({ ev, t, real }: { ev: string; t: number; real: boolean }) {
      const post = posts[t];
      if (ev === 'pointer' || ev === 'focus') {
        const type = ev === 'pointer' ? 'pointerover' : 'focusin';
        if (script.fire(type, pointerTarget(post, real))) scans++;
      } else if (ev === 'play' || ev === 'meta' || ev === 'loadstart') {
        mount(post); // the rule assumes O and Q already have theirs
        const type = ev === 'meta' ? 'loadedmetadata' : ev;
        if (script.fire(type, videos.get(post)!)) scans++;
      } else if (ev === 'mountO' || ev === 'mountQ') {
        mount(ev === 'mountO' ? o : q);
      } else if (ev === 'unmountO') {
        const v = videos.get(o);
        if (v) {
          v.remove();
          videos.delete(o);
        }
      } else if (ev === 'barO' || ev === 'barQ') {
        const owner = ev === 'barO' ? o : q;
        const entry = bars.get(owner) ?? {};
        if (options.barCanSwitch) {
          if (real) {
            if (!entry.real) entry.real = owner.appendChild(makeBar(REAL));
          } else if (!entry.fallback && !entry.real) {
            entry.fallback = owner.appendChild(makeBar(FALLBACK));
          }
          bars.set(owner, entry);
        } else if (!entry.fallback && !entry.real) {
          if (real) entry.real = owner.appendChild(makeBar(REAL));
          else entry.fallback = owner.appendChild(makeBar(FALLBACK));
          bars.set(owner, entry);
        }
      } else {
        const entry = bars.get(ev === 'rerenderO' ? o : q);
        if (entry) {
          const hadOurs =
            Boolean(entry.fallback?.children.some((el) => script.isOurs(el))) ||
            Boolean(entry.real?.children.some((el) => script.isOurs(el)));
          if (hadOurs) lost++;
          if (entry.fallback) {
            const fresh = makeBar(FALLBACK);
            entry.fallback.replaceWith(fresh);
            entry.fallback = fresh;
          }
          if (entry.real) {
            const fresh = makeBar(REAL);
            entry.real.replaceWith(fresh);
            entry.real = fresh;
          }
        }
      }
    },
    state() {
      const ours = (owner: FakeElement) => {
        const entry = bars.get(owner);
        const fallback = entry?.fallback
          ? entry.fallback.children.filter((el) => script.isOurs(el)).length
          : 0;
        const realRow = entry?.real
          ? entry.real.children.filter((el) => script.isOurs(el)).length
          : 0;
        const level = entry?.real ? REAL : entry?.fallback ? FALLBACK : NO_BAR;
        return { level, fallback, realRow };
      };
      const [os, qs] = [ours(o), ours(q)];
      const all = body.querySelectorAll('button').filter((el) => script.isOurs(el)).length;
      if (all !== os.fallback + os.realRow + qs.fallback + qs.realRow) {
        throw new Error('content.js put a button outside a post bar');
      }
      return {
        last: posts.indexOf(script.lastPost()),
        oVid: videos.has(o),
        qVid: videos.has(q),
        oBar: os.level,
        qBar: qs.level,
        oF: os.fallback,
        oR: os.realRow,
        qF: qs.fallback,
        qR: qs.realRow,
        oHad: script.hasPostButton(o),
        qHad: script.hasPostButton(q),
        videoQueries: script.videoQueries(),
        scans,
        lost,
      };
    },
  };
}

const failures: string[] = [];
const report = (label: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `\n       ${detail}` : ''}`);
  if (!ok) failures.push(label);
};
const runOf = (verdict: any, events: readonly string[] = EVENTS) =>
  (verdict.run?.trace ?? [])
    .map((s: any) => {
      const ev = typeof s.ev === 'number' ? events[s.ev] : s.ev;
      if (ev.startsWith('bar') && 'real' in s) return `${ev}(${s.real ? 'real' : 'fallback'})`;
      return ['pointer', 'focus', 'play', 'meta', 'loadstart'].includes(ev) ? `${ev}@${s.t}` : ev;
    })
    .join(' → ');
const proven = (label: string, verdict: any) =>
  report(label, verdict.proven && verdict.checked, verdict.proven ? '' : verdict.goal);
// Refuted by a real run from the start, at the named law (not merely unproven).
const refuted = (label: string, verdict: any, law: string, events: readonly string[] = EVENTS) =>
  report(
    label,
    !verdict.proven && Boolean(verdict.run) && String(verdict.goal).startsWith(law),
    verdict.run ? `run: ${runOf(verdict, events)}` : `not refuted by a run: ${verdict.goal}`
  );

const shipped = placement('button placement');
const L = lawsOf(shipped);
const laws = [
  L.barKinds,
  L.barsAgree,
  L.countNeedsHad,
  L.hadNeedsVidBar,
  L.workBound,
  L.lastIsPrev,
  L.onePerPost,
  L.work,
];

const steps = [L.entry, L.restore, L.recycle, L.knownVideo, L.late, L.lateBar];
proven(
  `proven: ${NAMES.onePerPost}; ${NAMES.work}; ${NAMES.entry}; ${NAMES.restore}; ${NAMES.recycle}; ${NAMES.knownVideo}; ${NAMES.late}; ${NAMES.lateBar}`,
  proveSteps(shipped, laws, steps, { search: false })
);
const cross = shipped.crossCheck(laws, steps);
report(`laws replay as stated (${cross.checked} checks)`, !cross.failure, cross.failure);

// content.js itself, on random runs and on the runs that matter.
const page = { current: shippedPage() };
const conform = shipped.compare(
  {
    init: () => {
      page.current = shippedPage();
      return page.current.state();
    },
    step: (_params, _state, request) => {
      page.current.apply(request as { ev: string; t: number; real: boolean });
      return page.current.state();
    },
  },
  {
    trials: 400,
    depth: 30,
    draw: (rand: (k: number) => number) => ({
      ev: EVENTS[rand(EVENTS.length)],
      t: rand(5),
      real: rand(2) === 1,
    }),
    edges: [
      { ev: 'barO', t: 0, real: true },
      { ev: 'pointer', t: 1, real: false },
      { ev: 'mountO', t: 0, real: false },
      { ev: 'pointer', t: 1, real: false },
      { ev: 'loadstart', t: 1, real: false },
      { ev: 'loadstart', t: 1, real: false },
      { ev: 'barQ', t: 0, real: false },
      { ev: 'mountQ', t: 0, real: false },
      { ev: 'pointer', t: 2, real: false },
      { ev: 'play', t: 2, real: false },
      { ev: 'rerenderO', t: 0, real: false },
      { ev: 'focus', t: 1, real: false },
      { ev: 'pointer', t: 1, real: false },
      { ev: 'rerenderO', t: 0, real: false },
      { ev: 'pointer', t: 1, real: false },
      { ev: 'pointer', t: 3, real: false },
      { ev: 'play', t: 0, real: false },
      { ev: 'pointer', t: 3, real: false },
    ],
  } as any
);
report(
  `shipped content.js matches the rule (${conform.checked} steps compared)`,
  !conform.failure,
  conform.failure
);

// A silent mount can still wait for a media event or re-entry.
refuted(`known gap: ${NAMES.gap}`, proveSteps(shipped, [], [L.gap]), NAMES.gap);

// Even if findActionBar switches from a fallback group to the real row,
// postButtons moves the existing button instead of adding a second one.
const switching = placement('bar can switch', { barCanSwitch: true });
const sL = lawsOf(switching);
proven(
  'proven: switching from fallback to real bar keeps at most one button',
  proveSteps(
    switching,
    [
      sL.barKinds,
      sL.onePerPost,
      switching.law('no real-bar buttons under fallback', ({ oBar, qBar, oR, qR }) =>
        oBar
          .atMost(FALLBACK)
          .implies(oR.eq(0))
          .and(qBar.atMost(FALLBACK).implies(qR.eq(0)))
      ),
    ],
    [],
    { search: false }
  )
);
const switchPage = { current: shippedPage({ barCanSwitch: true }) };
const switchConform = switching.compare(
  {
    init: () => {
      switchPage.current = shippedPage({ barCanSwitch: true });
      return switchPage.current.state();
    },
    step: (_params, _state, request) => {
      switchPage.current.apply(request as { ev: string; t: number; real: boolean });
      return switchPage.current.state();
    },
  },
  {
    trials: 200,
    depth: 30,
    draw: (rand: (k: number) => number) => ({
      ev: EVENTS[rand(EVENTS.length)],
      t: rand(5),
      real: rand(2) === 1,
    }),
    edges: [
      { ev: 'mountO', t: 0, real: false },
      { ev: 'barO', t: 0, real: false },
      { ev: 'pointer', t: 1, real: false },
      { ev: 'barO', t: 0, real: true },
      { ev: 'pointer', t: 3, real: false },
      { ev: 'pointer', t: 1, real: false },
      { ev: 'rerenderO', t: 0, real: false },
      { ev: 'pointer', t: 1, real: false },
    ],
  } as any
);
report(
  `shipped content.js matches the bar-switching rule (${switchConform.checked} steps compared)`,
  !switchConform.failure,
  switchConform.failure
);

// Targeted regression checks on shipped content.js for DOM cases outside the
// two-post state machine (modals, recycling, last-resort bars, tweet IDs).
function runDomRegressions() {
  const makeGroup = (count = 4, withMarker = false) => {
    const g = new FakeElement('div', { role: 'group' });
    if (withMarker) g.appendChild(new FakeElement('button', { 'data-testid': 'like' }));
    while (g.children.length < count) g.appendChild(new FakeElement('button'));
    return g;
  };
  const oursIn = (el: FakeElement, s: ReturnType<typeof loadContentScript>) =>
    el.querySelectorAll('button').filter((b) => s.isOurs(b)).length;

  // 1. Hovering inside a non-video post's [role="group"] does no extra scans.
  {
    const s = loadContentScript();
    const body = new FakeElement('body');
    const post = body.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    const text = post.appendChild(new FakeElement('div'));
    const bar = post.appendChild(makeGroup(4));
    const first = s.fire('pointerover', text);
    const onBar = s.fire('pointerover', bar.children[0]) + s.fire('pointerover', bar.children[1]);
    report(
      'regression: hovering action bar of non-video post triggers no retries',
      first === 1 && onBar === 0,
      `first=${first}, onBar=${onBar}`
    );
  }

  // 2. Recycled article (video removed) drops stale button and clears retries.
  {
    const s = loadContentScript();
    const body = new FakeElement('body');
    const post = body.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    const text = post.appendChild(new FakeElement('div'));
    const video = post.appendChild(new FakeElement('video'));
    const bar = post.appendChild(makeGroup(4));
    s.fire('pointerover', text);
    const hadBtn = oursIn(bar, s) === 1;
    video.remove();
    bar.replaceWith(makeGroup(4)); // detached old button, now non-video post
    const afterRecycle = s.fire('pointerover', text);
    const repeat = s.fire('pointerover', text);
    report(
      'regression: recycled non-video post clears detached button without repeat scans',
      hadBtn &&
        afterRecycle === 1 &&
        repeat === 0 &&
        !s.hasPostButton(post) &&
        oursIn(post, s) === 0,
      `hadBtn=${hadBtn}, afterRecycle=${afterRecycle}, repeat=${repeat}, has=${s.hasPostButton(post)}`
    );
  }

  // 3. Reply modal containing a video tweet never injects into composer toolbar.
  {
    const s = loadContentScript();
    const body = new FakeElement('body');
    const modal = body.appendChild(
      new FakeElement('div', { role: 'dialog', 'aria-modal': 'true' })
    );
    const tweet = modal.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    tweet.appendChild(new FakeElement('video'));
    tweet.appendChild(makeGroup(4));
    const composer = modal.appendChild(new FakeElement('div'));
    const composerBar = composer.appendChild(makeGroup(5));
    const first = s.fire('pointerover', composer);
    const second = s.fire('pointerover', composerBar.children[0]);
    report(
      'regression: reply modal ignores nested tweet video and skips composer bar',
      first === 1 && second === 0 && oursIn(composerBar, s) === 0,
      `first=${first}, second=${second}, composerButtons=${oursIn(composerBar, s)}`
    );
  }

  // 4. Lightbox modal with sidebar replies injects into modal bar & reads URL ID.
  {
    const body = new FakeElement('body');
    const modal = body.appendChild(new FakeElement('div', { 'aria-modal': 'true' }));
    const video = modal.appendChild(new FakeElement('video'));
    const modalBar = modal.appendChild(makeGroup(4, true));
    const reply = modal.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    const replyLink = reply.appendChild(
      new FakeElement('a', { href: 'https://x.com/u/status/99999' })
    );
    replyLink.appendChild(new FakeElement('time'));
    const replyBar = reply.appendChild(makeGroup(4, true));
    const s = loadContentScript({ root: body, pathname: '/alice/status/12345/video/1' });
    const id = s.getTweetId(modal);
    report(
      'regression: lightbox modal places button in modal bar and ignores sidebar reply ID',
      oursIn(modalBar, s) === 1 && oursIn(replyBar, s) === 0 && id === '12345' && Boolean(video),
      `modalBtns=${oursIn(modalBar, s)}, replyBtns=${oursIn(replyBar, s)}, id=${id}`
    );
  }

  // 5. getTweetId does not fall back to location.pathname for replies/quotes.
  {
    const body = new FakeElement('body');
    const focal = body.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    const quote = focal.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    const reply = body.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    const sMulti = loadContentScript({ root: body, pathname: '/alice/status/11111' });
    const soloBody = new FakeElement('body');
    const solo = soloBody.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    const sSolo = loadContentScript({ root: soloBody, pathname: '/alice/status/11111' });
    report(
      'regression: URL fallback applies to standalone post, not replies or quotes',
      sMulti.getTweetId(quote) === null &&
        sMulti.getTweetId(reply) === null &&
        sSolo.getTweetId(solo) === '11111',
      `quote=${sMulti.getTweetId(quote)}, reply=${sMulti.getTweetId(reply)}, solo=${sSolo.getTweetId(solo)}`
    );
  }

  // 6. Last-resort findActionBar (no role="group") skips nested quote markers.
  {
    const s = loadContentScript();
    const body = new FakeElement('body');
    const outer = body.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    const quote = outer.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    quote.appendChild(new FakeElement('div', { 'data-testid': 'videoPlayer' }));
    const quoteRow = quote.appendChild(new FakeElement('div'));
    quoteRow.appendChild(new FakeElement('button', { 'data-testid': 'like' }));
    quoteRow.appendChild(new FakeElement('button'));
    quoteRow.appendChild(new FakeElement('button'));
    const outerRow = outer.appendChild(new FakeElement('div'));
    outerRow.appendChild(new FakeElement('button', { 'data-testid': 'reply' }));
    outerRow.appendChild(new FakeElement('button', { 'data-testid': 'retweet' }));
    outerRow.appendChild(new FakeElement('button', { 'data-testid': 'like' }));
    s.fire('pointerover', outer);
    report(
      'regression: last-resort action bar skips quoted tweet markers and covers videoPlayer',
      oursIn(outerRow, s) === 1 && oursIn(quoteRow, s) === 0,
      `outer=${oursIn(outerRow, s)}, quote=${oursIn(quoteRow, s)}`
    );
  }

  // 7. loadedmetadata adds button without moving lastPost.
  {
    const s = loadContentScript();
    const body = new FakeElement('body');
    const p1 = body.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    const p2 = body.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
    const vid = p2.appendChild(new FakeElement('video'));
    const bar = p2.appendChild(makeGroup(4));
    s.fire('pointerover', p1);
    s.fire('loadedmetadata', vid);
    report(
      'regression: loadedmetadata injects button without moving lastPost',
      oursIn(bar, s) === 1 && s.lastPost() === p1,
      `btns=${oursIn(bar, s)}, sameLast=${s.lastPost() === p1}`
    );
  }
  // 8. Player controls and unrelated groups cannot outrank an engagement row.
  {
    const root = new FakeElement('body');
    const post = root.appendChild(new FakeElement('article'));
    post.appendChild(new FakeElement('video'));
    const row = post.appendChild(new FakeElement('div'));
    for (const id of ['reply', 'retweet', 'like']) {
      row.appendChild(new FakeElement('button', { 'data-testid': id }));
    }
    post.appendChild(makeGroup(4));
    const hidden = post.appendChild(new FakeElement('div', { hidden: '' }));
    hidden.appendChild(makeGroup(2, true));
    const s = loadContentScript({ root });
    report(
      'regression: visible roleless engagement row wins over unrelated and hidden groups',
      oursIn(row, s) === 1 && oursIn(post, s) === 1
    );
  }
  // 9. A late bar is actionable before play or metadata, including by keyboard.
  for (const type of ['pointerover', 'focusin']) {
    const root = new FakeElement('body');
    const post = root.appendChild(new FakeElement('article'));
    const video = post.appendChild(new FakeElement('video'));
    const s = loadContentScript({ root });
    s.fire('pointerover', video);
    const row = post.appendChild(new FakeElement('div'));
    const like = row.appendChild(new FakeElement('button', { 'data-testid': 'like' }));
    row.appendChild(new FakeElement('button'));
    row.appendChild(new FakeElement('button'));
    report(
      `regression: ${type} on late roleless action restores once`,
      s.fire(type, like) === 1 && oursIn(row, s) === 1 && s.fire(type, like) === 0
    );
  }
}

runDomRegressions();

const work = measurePlacement();
for (const [fixture, limit] of Object.entries({
  startup: 3,
  moves: 0,
  alreadyPlaced: 0,
  lateMount: 3,
  lateBar: 3,
  playback: 8,
  redraw: 2,
  quoteStartup: 5,
  quotePlay: 4,
  modal: 8,
}) as [keyof typeof work, number][]) {
  report(
    `selector budget: ${fixture}`,
    work[fixture].queries <= limit,
    `${work[fixture].queries} / ${limit} queries`
  );
}

// Modal isolation rule: a modal M (t=1) with a nested tweet T (t=2) inside it.
// Proves reply composers ignore nested tweet videos, sidebar tweets ignore
// lightbox videos, and non-video modals incur no repeated scans.
const MODAL_EVENTS = [
  'pointer',
  'focus',
  'play',
  'meta',
  'loadstart',
  'mountM',
  'mountT',
  'barM',
  'barT',
  'rerenderM',
  'rerenderT',
] as const;

function modalPlacement(name: string, v: { modalLeaksTweetVideo?: boolean } = {}) {
  return rule(name)
    .inputs({ ev: oneOf(...MODAL_EVENTS), t: nat })
    .state({
      last: 0,
      mVid: bool.from(false),
      tVid: bool.from(false),
      mBar: bool.from(false),
      tBar: bool.from(false),
      mBtn: 0,
      tBtn: 0,
      mHad: bool.from(false),
      tHad: bool.from(false),
      scans: 0,
      prev: 0,
      entries: 0,
      plays: 0,
      lost: 0,
    })
    .assume(({ ev, t, mVid, tVid }) =>
      t.atMost(2).and(
        ev
          .is('play')
          .or(ev.is('meta'), ev.is('loadstart'))
          .implies(t.eq(1).implies(mVid).and(t.eq(2).implies(tVid)))
      )
    )
    .flags(({ ev, t, last, mVid, tVid, mBar, tBar, mBtn, tBtn, mHad, tHad }) => {
      const isNP = ev.is('pointer').or(ev.is('focus'));
      const isMedia = ev.is('play').or(ev.is('meta'), ev.is('loadstart'));
      const activeMissing = last
        .eq(1)
        .and(mBtn.eq(0))
        .or(last.eq(2).and(t.eq(2), tBtn.eq(0)));
      const mDet = mHad.and(mBtn.eq(0));
      const tDet = tHad.and(tBtn.eq(0));
      const retry = t.eq(1).and(mDet).or(t.eq(2).and(tDet));
      const moved = isNP.and(t.eq(last).not().or(retry));
      const scanning = moved
        .or(ev.is('play'), ev.is('meta'), ev.is('loadstart').and(activeMissing))
        .and(t.atLeast(1));
      const mHasVid = v.modalLeaksTweetVideo ? mVid.or(tVid) : mVid;
      const addM = scanning.and(t.eq(1), mHasVid, mBar, mBtn.eq(0));
      const addT = scanning.and(t.eq(2), tVid, tBar, tBtn.eq(0));
      return {
        isNP,
        isMedia,
        scanning,
        addM,
        addT,
        mLost: ev.is('rerenderM').and(mBtn.gt(0)),
        tLost: ev.is('rerenderT').and(tBtn.gt(0)),
      };
    })
    .step((s) => ({
      last: when(s.isNP, s.t, s.last),
      mVid: s.mVid.or(s.ev.is('mountM')),
      tVid: s.tVid.or(s.ev.is('mountT')),
      mBar: s.mBar.or(s.ev.is('barM')),
      tBar: s.tBar.or(s.ev.is('barT')),
      mBtn: when(s.ev.is('rerenderM'), 0, s.mBtn.plus(when(s.addM, 1, 0))),
      tBtn: when(s.ev.is('rerenderT'), 0, s.tBtn.plus(when(s.addT, 1, 0))),
      mHad: s.mHad.or(s.addM),
      tHad: s.tHad.or(s.addT),
      scans: s.scans.plus(when(s.scanning, 1, 0)),
      prev: when(s.isNP, s.t, s.prev),
      entries: s.entries.plus(when(s.isNP.and(s.t.eq(s.prev).not(), s.t.atLeast(1)), 1, 0)),
      plays: s.plays.plus(when(s.isMedia.and(s.t.atLeast(1)), 1, 0)),
      lost: s.lost.plus(when(s.mLost.or(s.tLost), 1, 0)),
    }));
}

function modalLawsOf(r: ReturnType<typeof modalPlacement>) {
  return {
    countNeedsHad: r.law(
      'attached modal/tweet button marks container seen',
      ({ mBtn, tBtn, mHad, tHad }) => mBtn.gt(0).implies(mHad).and(tBtn.gt(0).implies(tHad))
    ),
    hadNeedsVidBar: r.law(
      'seen modal/tweet container has its own video and action bar',
      ({ mHad, tHad, mVid, tVid, mBar, tBar }) =>
        mHad.implies(mVid.and(mBar)).and(tHad.implies(tVid.and(tBar)))
    ),
    workBound: r.law(
      'modal scans plus pending retries never exceed entries, media events, and lost buttons',
      ({ scans, entries, plays, lost, mHad, tHad, mBtn, tBtn }) =>
        scans
          .plus(when(mHad.and(mBtn.eq(0)), 1, 0))
          .plus(when(tHad.and(tBtn.eq(0)), 1, 0))
          .atMost(entries.plus(plays).plus(lost))
    ),
    lastIsPrev: r.law('modal lastPost tracks pointer/focus target', ({ last, prev }) =>
      last.eq(prev)
    ),
    atMostOne: r.law('modal and nested tweet each show at most one button', ({ mBtn, tBtn }) =>
      mBtn.atMost(1).and(tBtn.atMost(1))
    ),
    modalIgnoresTweet: r.law(
      'a modal without its own video never shows a button',
      ({ mVid, mBtn }) => mVid.not().implies(mBtn.eq(0))
    ),
    tweetIgnoresModal: r.law(
      'a tweet without its own video never shows a button',
      ({ tVid, tBtn }) => tVid.not().implies(tBtn.eq(0))
    ),
    work: r.law(
      'modal checks never exceed entries plus media events plus dropped buttons',
      ({ scans, entries, plays, lost }) => scans.atMost(entries.plus(plays).plus(lost))
    ),
  };
}

function shippedModalPage() {
  const script = loadContentScript();
  const body = new FakeElement('body');
  const outside = body.appendChild(new FakeElement('div'));
  const modal = body.appendChild(new FakeElement('div', { role: 'dialog', 'aria-modal': 'true' }));
  const modalChrome = modal.appendChild(new FakeElement('div'));
  const tweet = modal.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
  const tweetText = tweet.appendChild(new FakeElement('div'));
  const targets = [outside, modalChrome, tweetText];
  const containers = [null, modal, tweet];
  let mVid: FakeElement | null = null;
  let tVid: FakeElement | null = null;
  let mBar: FakeElement | null = null;
  let tBar: FakeElement | null = null;
  let scans = 0;
  let lost = 0;

  const makeBar = () => {
    const g = new FakeElement('div', { role: 'group' });
    for (let i = 0; i < 4; i++) g.appendChild(new FakeElement('button'));
    return g;
  };

  return {
    apply({ ev, t }: { ev: (typeof MODAL_EVENTS)[number]; t: number }) {
      if (ev === 'pointer' || ev === 'focus') {
        const type = ev === 'pointer' ? 'pointerover' : 'focusin';
        if (script.fire(type, targets[t])) scans++;
      } else if (ev === 'play' || ev === 'meta' || ev === 'loadstart') {
        const type = ev === 'meta' ? 'loadedmetadata' : ev;
        const vid =
          t === 1 ? mVid! : t === 2 ? tVid! : outside.appendChild(new FakeElement('video'));
        if (script.fire(type, vid)) scans++;
      } else if (ev === 'mountM') {
        if (!mVid) mVid = modal.appendChild(new FakeElement('video'));
      } else if (ev === 'mountT') {
        if (!tVid) tVid = tweet.appendChild(new FakeElement('video'));
      } else if (ev === 'barM') {
        if (!mBar) mBar = modal.appendChild(makeBar());
      } else if (ev === 'barT') {
        if (!tBar) tBar = tweet.appendChild(makeBar());
      } else if (ev === 'rerenderM') {
        if (mBar) {
          if (mBar.children.some((el) => script.isOurs(el))) lost++;
          const fresh = makeBar();
          mBar.replaceWith(fresh);
          mBar = fresh;
        }
      } else if (ev === 'rerenderT') {
        if (tBar) {
          if (tBar.children.some((el) => script.isOurs(el))) lost++;
          const fresh = makeBar();
          tBar.replaceWith(fresh);
          tBar = fresh;
        }
      }
    },
    state() {
      return {
        last: containers.indexOf(script.lastPost()),
        mVid: Boolean(mVid),
        tVid: Boolean(tVid),
        mBar: Boolean(mBar),
        tBar: Boolean(tBar),
        mBtn: mBar ? mBar.children.filter((el) => script.isOurs(el)).length : 0,
        tBtn: tBar ? tBar.children.filter((el) => script.isOurs(el)).length : 0,
        mHad: script.hasPostButton(modal),
        tHad: script.hasPostButton(tweet),
        scans,
        lost,
      };
    },
  };
}

const modalRule = modalPlacement('modal isolation');
const mL = modalLawsOf(modalRule);
const mLaws = [
  mL.countNeedsHad,
  mL.hadNeedsVidBar,
  mL.workBound,
  mL.lastIsPrev,
  mL.atMostOne,
  mL.modalIgnoresTweet,
  mL.tweetIgnoresModal,
  mL.work,
];
proven(
  'proven: modal isolation (reply modal ignores tweet video, sidebar tweet ignores modal video, bounded work)',
  proveSteps(modalRule, mLaws, [], { search: false })
);
const mPage = { current: shippedModalPage() };
const mConform = modalRule.compare(
  {
    init: () => {
      mPage.current = shippedModalPage();
      return mPage.current.state();
    },
    step: (_params, _state, request) => {
      mPage.current.apply(request as { ev: (typeof MODAL_EVENTS)[number]; t: number });
      return mPage.current.state();
    },
  },
  {
    trials: 200,
    depth: 25,
    draw: (rand: (k: number) => number) => ({
      ev: MODAL_EVENTS[rand(MODAL_EVENTS.length)],
      t: rand(3),
    }),
  } as any
);
report(
  `shipped content.js matches modal isolation rule (${mConform.checked} steps compared)`,
  !mConform.failure,
  mConform.failure
);
const leakyModal = modalPlacement('modal leaking nested tweet video', {
  modalLeaksTweetVideo: true,
});
refuted(
  'broken modal leaking nested tweet video: refused',
  proveSteps(leakyModal, [modalLawsOf(leakyModal).modalIgnoresTweet], []),
  'a modal without its own video never shows a button',
  MODAL_EVENTS
);

// Broken variants, each refused by the law that rules it out.
const broken: [string, Variant, (l: ReturnType<typeof lawsOf>) => [any[], any[]], string][] = [
  [
    'without the duplicate check',
    { noDupCheck: true },
    (l) => [[l.onePerPost], []],
    NAMES.onePerPost,
  ],
  ['without the lastPost check', { noDedupe: true }, (l) => [[l.work], []], NAMES.work],
  [
    'with redundant video queries',
    { rescanKnownVideo: true },
    (l) => [[], [l.knownVideo]],
    NAMES.knownVideo,
  ],
  ['without late-video recovery', { skipLate: true }, (l) => [[], [l.late]], NAMES.late],
  ['without late-bar recovery', { skipLateBar: true }, (l) => [[], [l.lateBar]], NAMES.lateBar],
  ['with play moving lastPost', { playMovesLast: true }, (l) => [[l.work], []], NAMES.work],
  ['without buttons on quoting posts', { noOuterPosts: true }, (l) => [[], [l.entry]], NAMES.entry],
  [
    'without detached-button retry',
    { noReconnectCheck: true },
    (l) => [[l.countNeedsHad, l.hadNeedsVidBar], [l.restore]],
    NAMES.restore,
  ],
  [
    'without recycled-post button cleanup',
    { noRecycleClear: true },
    (l) => [[l.work], []],
    NAMES.work,
  ],
];
for (const [label, variant, pick, law] of broken) {
  const r = placement(label, variant);
  const [ls, steps] = pick(lawsOf(r));
  refuted(`broken ${label}: refused`, proveSteps(r, ls, steps), law);
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exitCode = 1;
}
