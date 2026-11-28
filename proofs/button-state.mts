// The download button's click / request-in-flight / reset-timer state machine,
// proven with gdp-wired, and the shipped content.js held to the rule on random
// runs. `bun run prove` / `npm run prove`.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { bool, nat, no, oneOf, proveSteps, rule, same, when, yes } from 'gdp-wired';
import { FakeElement } from './fake-dom.mts';

const EVENTS = ['click', 'reply', 'timeout', 'redraw'] as const;
const STATES = ['idle', 'busy', 'ok', 'part', 'err'] as const;

type Variant = {
  noBusyGuard?: boolean; // onClick ignores xvd--busy check
  timerOnBusy?: boolean; // setState arms reset timer on 'busy' too
  noClearTimer?: boolean; // setState skips clearTimeout on new state
  redOnPartial?: boolean; // onClick treats saved > 0 as 'err' instead of 'part'
  noTrustCheck?: boolean; // onClick skips event.isTrusted / buttons.has(btn)
  recreateOnRedraw?: boolean; // addButton creates a fresh idle button instead of re-attaching prev
};

function buttonState(name: string, v: Variant = {}) {
  return rule(name)
    .inputs({
      ev: oneOf(...EVENTS),
      trusted: bool,
      ours: bool,
      hasId: bool,
      syncThrow: bool,
      chromeErr: bool,
      ok: bool,
      saved: nat,
    })
    .state({
      vis: oneOf(...STATES).from('idle'),
      inFlight: 0,
      timerArmed: bool.from(false),
      sent: 0,
      replies: 0,
      staleReplies: 0,
    })
    .assume(({ ev, inFlight, timerArmed }) =>
      ev.is('reply').implies(inFlight.gt(0)).and(ev.is('timeout').implies(timerArmed))
    )
    .flags(({ ev, trusted, ours, hasId, syncThrow, chromeErr, ok, saved, vis }) => {
      const validClick = ev.is('click').and(v.noTrustCheck ? yes : trusted.and(ours));
      const handledClick = validClick.and(v.noBusyGuard ? yes : vis.is('busy').not());
      const missingId = handledClick.and(hasId.not());
      const startsReq = handledClick.and(hasId, syncThrow.not());
      const syncFail = handledClick.and(hasId, syncThrow);
      const isReply = ev.is('reply');
      const replyOk = isReply.and(chromeErr.not(), ok);
      const replyPart = isReply.and(chromeErr.not(), ok.not(), v.redOnPartial ? no : saved.gt(0));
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
        replyOk,
        replyPart,
        replyErr,
        isTimeout,
        isRedraw,
      };
    })
    .step((s) => {
      const resetByRedraw = v.recreateOnRedraw ? s.isRedraw : no;
      const nextVis = when(
        resetByRedraw,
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
        resetByRedraw,
        no,
        when(
          s.startsReq,
          v.timerOnBusy ? yes : v.noClearTimer ? s.timerArmed : no,
          when(s.missingId.or(s.syncFail, s.isReply), yes, when(s.isTimeout, no, s.timerArmed))
        )
      );
      return {
        vis: nextVis,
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
  outcomeColor: 'replies map to green on ok, amber on partial save, and red when nothing saved',
  timeoutResets: 'an armed reset timer returns the button to idle',
};

function lawsOf(r: ReturnType<typeof buttonState>) {
  return {
    oneInFlight: r.law(NAMES.oneInFlight, ({ inFlight }) => inFlight.atMost(1)),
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
    outcomeColor: r.stepLaw(
      NAMES.outcomeColor,
      ({ chromeErr, ok, saved }, a) =>
        chromeErr
          .not()
          .and(ok)
          .implies(a.vis.is('ok'))
          .and(
            chromeErr.not().and(ok.not(), saved.gt(0)).implies(a.vis.is('part')),
            chromeErr.or(ok.not().and(saved.eq(0))).implies(a.vis.is('err'))
          ),
      ({ ev }) => ev.is('reply')
    ),
    timeoutResets: r.stepLaw(
      NAMES.timeoutResets,
      (_e, a) => a.vis.is('idle').and(a.timerArmed.not()),
      ({ ev }) => ev.is('timeout')
    ),
  };
}

// A FakeElement subclass with classList so content.js's setState and onClick run untouched.
class ClickableElement extends FakeElement {
  classes = new Set<string>();
  classList = {
    add: (...names: string[]) => {
      for (const n of names) this.classes.add(n);
    },
    remove: (...names: string[]) => {
      for (const n of names) this.classes.delete(n);
    },
    contains: (name: string) => this.classes.has(name),
  };

  override matches(selector: string): boolean {
    if (selector === '.xvd') return this.className.split(/\s+/).includes('xvd');
    return super.matches(selector);
  }
}

const contentSource = new vm.Script(
  readFileSync(new URL('../content.js', import.meta.url), 'utf8'),
  { filename: 'content.js' }
);

function shippedButton() {
  const listeners = new Map<string, (event: object) => void>();
  const timers = new Map<number, () => void>();
  let nextTimer = 1;
  const pending: Array<(resp: unknown) => void> = [];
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
      sendMessage(_msg: object, cb: (resp: unknown) => void) {
        if (nextSyncThrow) throw new Error('Extension context invalidated.');
        sent++;
        pending.push(cb);
      },
    },
  };

  const document = {
    addEventListener: (type: string, listener: (event: object) => void) =>
      listeners.set(type, listener),
    createElement: (tag: string) => new ClickableElement(tag),
    querySelectorAll: () => [],
  };

  const context = vm.createContext({
    document,
    Element: FakeElement,
    location: { pathname: '' },
    chrome,
    setTimeout: (fn: () => void) => {
      const id = nextTimer++;
      timers.set(id, fn);
      return id;
    },
    clearTimeout: (id?: number) => {
      if (id != null) timers.delete(id);
    },
  });
  contentSource.runInContext(context);

  const IDLE_LABEL: string = vm.runInContext('IDLE_LABEL', context);
  const body = new ClickableElement('body');
  const post = body.appendChild(new ClickableElement('article', { 'data-testid': 'tweet' }));
  post.appendChild(new ClickableElement('video'));
  const link = post.appendChild(
    new ClickableElement('a', { href: 'https://x.com/alice/status/123456789' })
  );
  link.appendChild(new ClickableElement('time'));
  let bar = post.appendChild(new ClickableElement('div', { role: 'group' }));
  for (let i = 0; i < 4; i++) bar.appendChild(new ClickableElement('button'));

  // Let content.js inject its own button.
  listeners.get('pointerover')!({ type: 'pointerover', target: post });
  let btn = bar.children.find((el) => el.className === 'xvd') as ClickableElement;
  if (!btn) throw new Error('content.js did not inject button');

  // A page-forged element wearing .xvd that is NOT in content.js's private WeakSet.
  const foreign = bar.appendChild(new ClickableElement('button'));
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
      hasId: boolean;
      syncThrow: boolean;
      chromeErr: boolean;
      ok: boolean;
      saved: number;
    }) {
      if (req.ev === 'click') {
        link.attrs.href = req.hasId ? 'https://x.com/alice/status/123456789' : 'https://x.com/home';
        nextSyncThrow = req.syncThrow;
        listeners.get('click')!({
          type: 'click',
          isTrusted: req.trusted,
          target: req.ours ? btn : foreign,
          altKey: false,
          preventDefault() {},
          stopImmediatePropagation() {},
        });
      } else if (req.ev === 'reply') {
        const cb = pending.shift();
        if (!cb) throw new Error('reply without in-flight request');
        if (visOf() !== 'busy') staleReplies++;
        replies++;
        lastError = req.chromeErr ? { message: 'Message port closed' } : undefined;
        cb(req.chromeErr ? undefined : { ok: req.ok, saved: req.saved, err: 'Download failed' });
        lastError = undefined;
      } else if (req.ev === 'redraw') {
        const fresh = new ClickableElement('div', { role: 'group' });
        for (let i = 0; i < 4; i++) fresh.appendChild(new ClickableElement('button'));
        bar.replaceWith(fresh);
        bar = fresh;
        listeners.get('pointerover')!({ type: 'pointerover', target: post });
        const restored = bar.children.find((el) => el.className === 'xvd') as ClickableElement;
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
  L.busyIffInFlight,
  L.noBusyTimer,
  L.terminalTimer,
  L.idleNoTimer,
  L.noStaleReply,
  L.balanced,
];
const stepLaws = [L.ignoreBadClick, L.outcomeColor, L.timeoutResets];

proven(
  'proven: button state machine (single in-flight, busy timer safety, colors, resets, trust)',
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
      hasId: rand(2) === 1,
      syncThrow: rand(4) === 0,
      chromeErr: rand(4) === 0,
      ok: rand(2) === 1,
      saved: rand(4),
    }),
    edges: [
      {
        ev: 'click',
        trusted: false,
        ours: true,
        hasId: true,
        syncThrow: false,
        chromeErr: false,
        ok: false,
        saved: 0,
      },
      {
        ev: 'click',
        trusted: true,
        ours: false,
        hasId: true,
        syncThrow: false,
        chromeErr: false,
        ok: false,
        saved: 0,
      },
      {
        ev: 'click',
        trusted: true,
        ours: true,
        hasId: false,
        syncThrow: false,
        chromeErr: false,
        ok: false,
        saved: 0,
      },
      {
        ev: 'click',
        trusted: true,
        ours: true,
        hasId: true,
        syncThrow: false,
        chromeErr: false,
        ok: false,
        saved: 0,
      },
      {
        ev: 'click',
        trusted: true,
        ours: true,
        hasId: true,
        syncThrow: false,
        chromeErr: false,
        ok: false,
        saved: 0,
      },
      {
        ev: 'reply',
        trusted: true,
        ours: true,
        hasId: true,
        syncThrow: false,
        chromeErr: false,
        ok: false,
        saved: 1,
      },
      {
        ev: 'timeout',
        trusted: true,
        ours: true,
        hasId: true,
        syncThrow: false,
        chromeErr: false,
        ok: false,
        saved: 0,
      },
      {
        ev: 'click',
        trusted: true,
        ours: true,
        hasId: true,
        syncThrow: true,
        chromeErr: false,
        ok: false,
        saved: 0,
      },
      {
        ev: 'timeout',
        trusted: true,
        ours: true,
        hasId: true,
        syncThrow: false,
        chromeErr: false,
        ok: false,
        saved: 0,
      },
    ],
  } as any
);
report(
  `shipped content.js matches button state rule (${conform.checked} fields compared)`,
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
    'turning red on partial save',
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
