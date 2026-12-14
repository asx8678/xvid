// The download button's click / request-in-flight / reset-timer state machine,
// proven with gdp-wired, and the shipped content.js held to the rule on random
// runs. `bun run prove` / `npm run prove`.
import { bool, nat, no, oneOf, proveSteps, rule, same, when, yes } from 'gdp-wired';
import { FakeElement, loadContentScript } from './fake-dom.mts';

const EVENTS = ['click', 'reply', 'timeout', 'redraw'] as const;
const STATES = ['idle', 'busy', 'ok', 'part', 'err'] as const;

type Variant = {
  noBusyGuard?: boolean; // onClick ignores xvd--busy check
  timerOnBusy?: boolean; // setState arms reset timer on 'busy' too
  noClearTimer?: boolean; // setState skips clearTimeout on new state
  redOnPartial?: boolean; // started > 0 wrongly turns red
  ignorePostChange?: boolean; // an old reply paints a recycled button
  noTrustCheck?: boolean; // onClick skips event.isTrusted / buttons.has(btn)
  recreateOnRedraw?: boolean; // addButton creates a fresh idle button instead of re-attaching prev
};

function buttonState(name: string, v: Variant = {}) {
  return rule(name)
    .inputs({
      ev: oneOf(...EVENTS),
      trusted: bool,
      ours: bool,
      postId: nat, // opaque identity at click/reply; 0 = missing, invalid or detached
      syncThrow: bool,
      chromeErr: bool,
      ok: bool,
      started: nat,
    })
    .state({
      vis: oneOf(...STATES).from('idle'),
      inFlight: 0,
      requestedId: 0,
      timerArmed: bool.from(false),
      sent: 0,
      replies: 0,
      staleReplies: 0,
    })
    .assume(({ ev, inFlight, timerArmed }) =>
      ev.is('reply').implies(inFlight.gt(0)).and(ev.is('timeout').implies(timerArmed))
    )
    .flags(({ ev, trusted, ours, postId, requestedId, syncThrow, chromeErr, ok, started, vis }) => {
      const hasId = postId.gt(0);
      const recycled = v.ignorePostChange ? no : ev.is('reply').and(postId.ne(requestedId));
      const validClick = ev.is('click').and(v.noTrustCheck ? yes : trusted.and(ours));
      const handledClick = validClick.and(v.noBusyGuard ? yes : vis.is('busy').not());
      const missingId = handledClick.and(hasId.not());
      const startsReq = handledClick.and(hasId, syncThrow.not());
      const syncFail = handledClick.and(hasId, syncThrow);
      const isReply = ev.is('reply');
      const replyOk = isReply.and(chromeErr.not(), ok);
      const replyPart = isReply.and(chromeErr.not(), ok.not(), v.redOnPartial ? no : started.gt(0));
      const replyErr = isReply.and(replyOk.not(), replyPart.not());
      const isTimeout = ev.is('timeout');
      const isRedraw = ev.is('redraw');
      return {
        validClick,
        handledClick,
        missingId,
        startsReq,
        syncFail,
        isReply,
        recycled,
        replyOk,
        replyPart,
        replyErr,
        isTimeout,
        isRedraw,
      };
    })
    .step((s) => {
      const reset = s.recycled.or(v.recreateOnRedraw ? s.isRedraw : no);
      const nextVis = when(
        reset,
        'idle',
        when(
          s.startsReq,
          'busy',
          when(
            s.missingId.or(s.syncFail, s.replyErr),
            'err',
            when(s.replyOk, 'ok', when(s.replyPart, 'part', when(s.isTimeout, 'idle', s.vis)))
          )
        )
      );
      const nextTimer = when(
        reset,
        no,
        when(
          s.startsReq,
          v.timerOnBusy ? yes : v.noClearTimer ? s.timerArmed : no,
          when(s.missingId.or(s.syncFail, s.isReply), yes, when(s.isTimeout, no, s.timerArmed))
        )
      );
      return {
        vis: nextVis,
        requestedId: when(s.startsReq, s.postId, when(s.isReply, 0, s.requestedId)),
        inFlight: when(
          s.startsReq,
          s.inFlight.plus(1),
          when(s.isReply, s.inFlight.minus(1), s.inFlight)
        ),
        timerArmed: nextTimer,
        sent: s.sent.plus(when(s.startsReq, 1, 0)),
        replies: s.replies.plus(when(s.isReply, 1, 0)),
        staleReplies: s.staleReplies.plus(when(s.isReply.and(s.vis.is('busy').not()), 1, 0)),
      };
    });
}

const NAMES = {
  oneInFlight: 'at most one download request is in flight per button',
  busyIffInFlight: 'button is busy if and only if a request is in flight',
  noBusyTimer: 'a busy button never has an active reset timer',
  terminalTimer: 'every result state arms a reset timer',
  idleNoTimer: 'an idle button has no pending reset timer',
  noStaleReply: 'every arriving reply belongs to the active busy attempt',
  balanced: 'in-flight count equals sent minus replied',
  ignoreBadClick: 'untrusted or foreign clicks never mutate state or send requests',
  outcomeColor:
    'current-post replies map to green on success, amber on partial start, red otherwise',
  recycled:
    'a reply for a different or missing post clears busy without painting a result or arming a timer',
  timeoutResets: 'an armed reset timer returns the button to idle',
};

function lawsOf(r: ReturnType<typeof buttonState>) {
  return {
    oneInFlight: r.law(NAMES.oneInFlight, ({ inFlight }) => inFlight.atMost(1)),
    requestOwner: r.law('only a pending request has a post ID', (s) =>
      same(s.inFlight.gt(0), s.requestedId.gt(0))
    ),
    busyIffInFlight: r.law(NAMES.busyIffInFlight, ({ vis, inFlight }) =>
      vis
        .is('busy')
        .implies(inFlight.eq(1))
        .and(inFlight.gt(0).implies(vis.is('busy')))
    ),
    noBusyTimer: r.law(NAMES.noBusyTimer, ({ vis, timerArmed }) =>
      vis.is('busy').implies(timerArmed.not())
    ),
    terminalTimer: r.law(NAMES.terminalTimer, ({ vis, timerArmed }) =>
      vis.is('ok').or(vis.is('part'), vis.is('err')).implies(timerArmed)
    ),
    idleNoTimer: r.law(NAMES.idleNoTimer, ({ vis, timerArmed }) =>
      vis.is('idle').implies(timerArmed.not())
    ),
    noStaleReply: r.law(NAMES.noStaleReply, ({ staleReplies }) => staleReplies.eq(0)),
    balanced: r.law(NAMES.balanced, ({ sent, replies, inFlight }) =>
      replies.plus(inFlight).eq(sent)
    ),
    ignoreBadClick: r.stepLaw(
      NAMES.ignoreBadClick,
      ({ vis, inFlight, timerArmed, sent }, a) =>
        same(a.vis, vis).and(
          a.inFlight.eq(inFlight),
          same(a.timerArmed, timerArmed),
          a.sent.eq(sent)
        ),
      ({ ev, trusted, ours }) => ev.is('click').and(trusted.and(ours).not())
    ),
    capture: r.stepLaw('a request captures the clicked post until its reply', (s, a) =>
      a.sent
        .gt(s.sent)
        .implies(a.requestedId.eq(s.postId))
        .and(
          s.ev.is('reply').implies(a.requestedId.eq(0)),
          a.sent.eq(s.sent).and(s.ev.is('reply').not()).implies(a.requestedId.eq(s.requestedId))
        )
    ),
    recycled: r.stepLaw(
      NAMES.recycled,
      (_s, a) => a.vis.is('idle').and(a.timerArmed.not(), a.inFlight.eq(0)),
      (s) => s.ev.is('reply').and(s.postId.ne(s.requestedId))
    ),
    outcomeColor: r.stepLaw(
      NAMES.outcomeColor,
      ({ chromeErr, ok, started }, a) =>
        chromeErr
          .not()
          .and(ok)
          .implies(a.vis.is('ok'))
          .and(
            chromeErr.not().and(ok.not(), started.gt(0)).implies(a.vis.is('part')),
            chromeErr.or(ok.not().and(started.eq(0))).implies(a.vis.is('err'))
          ),
      (s) => s.ev.is('reply').and(s.postId.eq(s.requestedId))
    ),
    timeoutResets: r.stepLaw(
      NAMES.timeoutResets,
      (_e, a) => a.vis.is('idle').and(a.timerArmed.not()),
      ({ ev }) => ev.is('timeout')
    ),
  };
}

function shippedButton() {
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const ids = ['', '123456789', '987654321'];
  const pending: Array<{ id: number; cb: (resp: unknown) => void }> = [];
  let sent = 0;
  let replies = 0;
  let staleReplies = 0;
  let nextSyncThrow = false;
  let lastError: { message: string } | undefined;

  const chrome = {
    runtime: {
      get lastError() {
        return lastError;
      },
      sendMessage(msg: { id: string }, cb: (resp: unknown) => void) {
        if (nextSyncThrow) throw new Error('Extension context invalidated.');
        sent++;
        pending.push({ id: ids.indexOf(msg.id), cb });
      },
    },
  };

  const page = loadContentScript({
    runtime: chrome.runtime,
    setTimeout: (fn) => {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      if (id != null) timers.delete(id);
    },
  });
  const IDLE_LABEL = page.idleLabel;
  const body = new FakeElement('body');
  const post = body.appendChild(new FakeElement('article', { 'data-testid': 'tweet' }));
  post.appendChild(new FakeElement('video'));
  const link = post.appendChild(
    new FakeElement('a', { href: 'https://x.com/alice/status/123456789' })
  );
  link.appendChild(new FakeElement('time'));
  let bar = post.appendChild(new FakeElement('div', { role: 'group' }));
  for (let i = 0; i < 4; i++) bar.appendChild(new FakeElement('button'));

  // Let content.js inject its own button.
  page.fire('pointerover', post);
  let btn = bar.children.find(page.isOurs) as FakeElement;
  if (!btn) throw new Error('content.js did not inject button');

  // A page-forged element wearing .xvd that is NOT in content.js's private WeakSet.
  const foreign = bar.appendChild(new FakeElement('button'));
  foreign.className = 'xvd';

  const visOf = (): (typeof STATES)[number] => {
    for (const s of ['busy', 'ok', 'part', 'err'] as const) {
      if (btn.classList.contains(`xvd--${s}`)) return s;
    }
    return 'idle';
  };

  const assertAria = () => {
    const v = visOf();
    const expected = v === 'idle' ? IDLE_LABEL : btn.title;
    if (btn.attrs['aria-label'] !== expected) {
      throw new Error(
        `aria-label mismatch in state ${v}: ${btn.attrs['aria-label']} !== ${expected}`
      );
    }
  };
  assertAria();

  return {
    apply(req: {
      ev: (typeof EVENTS)[number];
      trusted: boolean;
      ours: boolean;
      postId: number;
      syncThrow: boolean;
      chromeErr: boolean;
      ok: boolean;
      started: number;
    }) {
      if (req.ev === 'click' || req.ev === 'reply') {
        link.attrs.href = req.postId
          ? `https://x.com/alice/status/${ids[req.postId]}`
          : 'https://x.com/home';
      }
      if (req.ev === 'click') {
        nextSyncThrow = req.syncThrow;
        page.click(req.ours ? btn : foreign, false, req.trusted);
      } else if (req.ev === 'reply') {
        const cb = pending.shift()?.cb;
        if (!cb) throw new Error('reply without in-flight request');
        if (visOf() !== 'busy') staleReplies++;
        replies++;
        lastError = req.chromeErr ? { message: 'Message port closed' } : undefined;
        cb(
          req.chromeErr ? undefined : { ok: req.ok, started: req.started, err: 'Download failed' }
        );
        lastError = undefined;
      } else if (req.ev === 'redraw') {
        const fresh = new FakeElement('div', { role: 'group' });
        for (let i = 0; i < 4; i++) fresh.appendChild(new FakeElement('button'));
        bar.replaceWith(fresh);
        bar = fresh;
        page.fire('pointerover', post);
        const restored = bar.children.find(page.isOurs) as FakeElement;
        if (!restored) throw new Error('content.js did not restore button after bar redraw');
        if (restored !== btn)
          throw new Error('content.js recreated button instead of re-attaching');
        btn = restored;
      } else {
        const first = timers.entries().next().value as [number, () => void] | undefined;
        if (!first) throw new Error('timeout without armed timer');
        timers.delete(first[0]);
        first[1]();
      }
      assertAria();
    },
    state() {
      return {
        vis: visOf(),
        inFlight: pending.length,
        requestedId: pending[0]?.id ?? 0,
        timerArmed: timers.size > 0,
        sent,
        replies,
        staleReplies,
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

const shipped = buttonState('button state');
const L = lawsOf(shipped);
const laws = [
  L.oneInFlight,
  L.requestOwner,
  L.busyIffInFlight,
  L.noBusyTimer,
  L.terminalTimer,
  L.idleNoTimer,
  L.noStaleReply,
  L.balanced,
];
const stepLaws = [L.ignoreBadClick, L.capture, L.recycled, L.outcomeColor, L.timeoutResets];

proven(
  'proven: button state machine (single in-flight, post identity, busy timer safety, colors, resets, trust)',
  proveSteps(shipped, laws, stepLaws, { search: false })
);
const cross = shipped.crossCheck(laws, stepLaws);
report(
  `button-state laws replay as stated (${cross.checked} checks)`,
  !cross.failure,
  cross.failure
);

const harness = { current: shippedButton() };
const conform = shipped.compare(
  {
    init: () => {
      harness.current = shippedButton();
      return harness.current.state();
    },
    step: (_params, _state, request) => {
      harness.current.apply(request as any);
      return harness.current.state();
    },
  },
  {
    trials: 300,
    depth: 30,
    draw: (rand: (k: number) => number) => ({
      ev: EVENTS[rand(EVENTS.length)],
      trusted: rand(2) === 1,
      ours: rand(2) === 1,
      postId: rand(3),
      syncThrow: rand(4) === 0,
      chromeErr: rand(4) === 0,
      ok: rand(2) === 1,
      started: rand(4),
    }),
    edges: [
      { ev: 'click', trusted: false },
      { ev: 'click', ours: false },
      { ev: 'click', postId: 0 },
      { ev: 'click' },
      { ev: 'click' },
      { ev: 'reply', started: 1 },
      { ev: 'timeout' },
      { ev: 'click', syncThrow: true },
      { ev: 'timeout' },
      { ev: 'click' },
      { ev: 'redraw' },
      { ev: 'reply', postId: 2, ok: true },
      { ev: 'click', postId: 2 },
      { ev: 'reply', postId: 0, started: 1 },
    ].map((edge) => ({
      trusted: true,
      ours: true,
      postId: 1,
      syncThrow: false,
      chromeErr: false,
      ok: false,
      started: 0,
      ...edge,
    })),
  } as any
);
report(
  `shipped content.js matches button state rule (${conform.checked} steps compared)`,
  !conform.failure,
  conform.failure
);

const broken: [string, Variant, (l: ReturnType<typeof lawsOf>) => [any[], any[]], string][] = [
  ['without busy guard', { noBusyGuard: true }, (l) => [[l.oneInFlight], []], NAMES.oneInFlight],
  [
    'with reset timer on busy',
    { timerOnBusy: true },
    (l) => [[l.noBusyTimer], []],
    NAMES.noBusyTimer,
  ],
  [
    'without clearTimeout on new click',
    { noClearTimer: true },
    (l) => [[l.noBusyTimer], []],
    NAMES.noBusyTimer,
  ],
  [
    'painting an old result on a recycled post',
    { ignorePostChange: true },
    (l) => [[], [l.recycled]],
    NAMES.recycled,
  ],
  [
    'turning red on partial start',
    { redOnPartial: true },
    (l) => [[], [l.outcomeColor]],
    NAMES.outcomeColor,
  ],
  [
    'without isTrusted/ownership check',
    { noTrustCheck: true },
    (l) => [[], [l.ignoreBadClick]],
    NAMES.ignoreBadClick,
  ],
  [
    'recreating button on bar redraw while busy',
    { recreateOnRedraw: true },
    (l) => [[l.oneInFlight], []],
    NAMES.oneInFlight,
  ],
];
for (const [label, variant, pick, law] of broken) {
  const r = buttonState(label, variant);
  const [ls, steps] = pick(lawsOf(r));
  refuted(`broken ${label}: refused`, proveSteps(r, ls, steps), law);
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exitCode = 1;
}
