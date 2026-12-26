// One physical button, two distinct post IDs and a missing ID (0). Either
// post can be active when either callback arrives, in either completion order.
import assert from 'node:assert/strict';
import { bool, nat, no, oneOf, proveSteps, rule, same, when, yes } from 'gdp-wired';
import { brokenRule, provenSteps } from './check.mts';
import { FakeElement, loadContentScript } from './fake-dom.mts';

const EVENTS = ['click', 'reply', 'timeout', 'redraw'] as const;
const STATES = ['idle', 'busy', 'ok', 'part', 'err'] as const;

type Bug =
  | 'no busy guard'
  | 'block other posts'
  | 'timer on busy'
  | 'keep old timer'
  | 'red on partial'
  | 'ignore post change'
  | 'clear newer result'
  | 'no trust check'
  | 'recreate on redraw';

function buttonState(bug?: Bug) {
  return rule(bug ?? 'button state')
    .inputs({
      ev: oneOf(...EVENTS),
      trusted: bool,
      ours: bool,
      postId: nat,
      replyB: bool, // false = callback for A, true = callback for B
      syncThrow: bool,
      chromeErr: bool,
      ok: bool,
      started: nat,
    })
    .state({
      vis: oneOf(...STATES).from('idle'),
      owner: 0, // ID of the displayed state, or 0 for idle / missing link
      inA: 0,
      inB: 0,
      timerArmed: bool.from(false),
      sent: 0,
      replies: 0,
    })
    .assume((s) =>
      s.postId
        .atMost(2)
        .and(
          s.ev.is('reply').implies(when(s.replyB, s.inB, s.inA).gt(0)),
          s.ev.is('timeout').implies(s.timerArmed)
        )
    )
    .flags((s) => {
      const click = s.ev.is('click').and(bug === 'no trust check' ? yes : s.trusted.and(s.ours));
      const pending = s.postId
        .eq(1)
        .and(s.inA.gt(0))
        .or(s.postId.eq(2).and(s.inB.gt(0)));
      const blocked = bug === 'block other posts' ? s.vis.is('busy') : pending;
      const send = click.and(
        s.postId.gt(0),
        bug === 'no busy guard' ? yes : blocked.not(),
        s.syncThrow.not()
      );
      const redraw = s.ev.is('redraw').and(s.postId.ne(s.owner));
      const busy = send.or(click.or(redraw).and(pending));
      const reply = s.ev.is('reply');
      const sender = when(s.replyB, 2, 1);
      const visible = reply.and(bug === 'clear newer result' ? yes : s.owner.eq(sender));
      const stale = bug === 'ignore post change' ? no : visible.and(s.postId.ne(sender));
      const reset = stale.or(
        s.ev.is('timeout'),
        bug === 'recreate on redraw' ? s.ev.is('redraw') : redraw.and(pending.not())
      );
      const ok = visible.and(s.chromeErr.not(), s.ok);
      const part = visible.and(
        s.chromeErr.not(),
        s.ok.not(),
        bug === 'red on partial' ? no : s.started.gt(0)
      );
      return { click, send, busy, reply, visible, reset, okReply: ok, part };
    })
    .step((s) => {
      const result = s.visible.or(s.click.and(s.busy.not()));
      return {
        vis: when(
          s.reset,
          'idle',
          when(
            s.busy,
            'busy',
            when(s.okReply, 'ok', when(s.part, 'part', when(result, 'err', s.vis)))
          )
        ),
        owner: when(s.reset, 0, when(s.click.or(s.busy), s.postId, s.owner)),
        inA: s.inA
          .plus(when(s.send.and(s.postId.eq(1)), 1, 0))
          .minus(when(s.reply.and(s.replyB.not()), 1, 0)),
        inB: s.inB
          .plus(when(s.send.and(s.postId.eq(2)), 1, 0))
          .minus(when(s.reply.and(s.replyB), 1, 0)),
        timerArmed: when(
          s.reset,
          no,
          when(
            s.busy,
            bug === 'timer on busy' ? yes : bug === 'keep old timer' ? s.timerArmed : no,
            result.or(s.timerArmed)
          )
        ),
        sent: s.sent.plus(when(s.send, 1, 0)),
        replies: s.replies.plus(when(s.reply, 1, 0)),
      };
    });
}

function lawsOf(r: ReturnType<typeof buttonState>) {
  return {
    oneInFlight: r.law('at most one in-flight request per post ID on a button', (s) =>
      s.inA.atMost(1).and(s.inB.atMost(1))
    ),
    busyOwner: r.law('busy iff the displayed ID has a pending request', (s) =>
      same(
        s.vis.is('busy'),
        s.owner
          .eq(1)
          .and(s.inA.gt(0))
          .or(s.owner.eq(2).and(s.inB.gt(0)))
      )
    ),
    owner: r.law('idle clears ownership, valid feedback belongs to a post', (s) =>
      s.owner
        .atMost(2)
        .and(
          s.vis.is('idle').implies(s.owner.eq(0)),
          s.vis.is('ok').or(s.vis.is('part')).implies(s.owner.gt(0))
        )
    ),
    timers: r.law('only result states have reset timers and all of them do', (s) =>
      same(s.timerArmed, s.vis.is('ok').or(s.vis.is('part'), s.vis.is('err')))
    ),
    balanced: r.law('in-flight requests equal sends minus replies', (s) =>
      s.replies.plus(s.inA).plus(s.inB).eq(s.sent)
    ),
    ignoreBadClick: r.stepLaw(
      'untrusted or foreign clicks never change state or send requests',
      (s, a) =>
        same(a.vis, s.vis).and(
          a.owner.eq(s.owner),
          a.inA.eq(s.inA),
          a.inB.eq(s.inB),
          same(a.timerArmed, s.timerArmed),
          a.sent.eq(s.sent)
        ),
      (s) => s.ev.is('click').and(s.trusted.and(s.ours).not())
    ),
    dispatch: r.stepLaw(
      'only the clicked ID can suppress or start its own request',
      (s, a) => {
        const pending = when(s.postId.eq(1), s.inA, s.inB).gt(0);
        return a.owner
          .eq(s.postId)
          .and(
            same(a.sent.gt(s.sent), pending.or(s.syncThrow).not()),
            same(a.vis.is('busy'), pending.or(s.syncThrow.not())),
            same(a.vis.is('err'), pending.not().and(s.syncThrow))
          );
      },
      (s) => s.ev.is('click').and(s.trusted, s.ours, s.postId.gt(0))
    ),
    redraw: r.stepLaw(
      'redraw preserves same-post feedback and clears or restores a recycled button',
      (s, a) => {
        const pending = s.postId
          .eq(1)
          .and(s.inA.gt(0))
          .or(s.postId.eq(2).and(s.inB.gt(0)));
        return s.owner
          .eq(s.postId)
          .implies(same(a.vis, s.vis))
          .and(
            s.owner
              .ne(s.postId)
              .implies(when(pending, a.vis.is('busy').and(a.owner.eq(s.postId)), a.vis.is('idle')))
          );
      },
      (s) => s.ev.is('redraw')
    ),
    otherReply: r.stepLaw(
      'a callback for another ID never changes the visible state or timer',
      (s, a) => same(a.vis, s.vis).and(a.owner.eq(s.owner), same(a.timerArmed, s.timerArmed)),
      (s) => s.ev.is('reply').and(s.owner.ne(when(s.replyB, 2, 1)))
    ),
    recycled: r.stepLaw(
      'a reply for a recycled or detached post clears its own busy state',
      (_s, a) => a.vis.is('idle').and(a.timerArmed.not()),
      (s) => s.ev.is('reply').and(s.owner.eq(when(s.replyB, 2, 1)), s.owner.ne(s.postId))
    ),
    outcomeColor: r.stepLaw(
      'current replies show success, partial start or error',
      (s, a) =>
        s.chromeErr
          .not()
          .and(s.ok)
          .implies(a.vis.is('ok'))
          .and(
            s.chromeErr.not().and(s.ok.not(), s.started.gt(0)).implies(a.vis.is('part')),
            s.chromeErr.or(s.ok.not().and(s.started.eq(0))).implies(a.vis.is('err'))
          ),
      (s) => s.ev.is('reply').and(s.owner.eq(when(s.replyB, 2, 1)), s.owner.eq(s.postId))
    ),
    timeoutResets: r.stepLaw(
      'an armed reset timer returns the button to idle',
      (_s, a) => a.vis.is('idle').and(a.timerArmed.not()),
      (s) => s.ev.is('timeout')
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
      replyB: boolean;
      syncThrow: boolean;
      chromeErr: boolean;
      ok: boolean;
      started: number;
    }) {
      if (req.ev !== 'timeout') {
        link.attrs.href = req.postId
          ? `https://x.com/alice/status/${ids[req.postId]}`
          : 'https://x.com/home';
      }
      if (req.ev === 'click') {
        nextSyncThrow = req.syncThrow;
        page.click(req.ours ? btn : foreign, false, req.trusted);
      } else if (req.ev === 'reply') {
        const index = pending.findIndex((p) => p.id === (req.replyB ? 2 : 1));
        assert.ok(index >= 0, 'reply without in-flight request');
        const [{ cb }] = pending.splice(index, 1);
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
        owner: ids.indexOf(page.stateId(btn) ?? ''),
        inA: pending.filter((p) => p.id === 1).length,
        inB: pending.filter((p) => p.id === 2).length,
        timerArmed: timers.size > 0,
        sent,
        replies,
      };
    },
  };
}

const shipped = buttonState();
const L = lawsOf(shipped);
const laws = [L.oneInFlight, L.busyOwner, L.owner, L.timers, L.balanced];
const steps = [
  L.ignoreBadClick,
  L.dispatch,
  L.redraw,
  L.otherReply,
  L.recycled,
  L.outcomeColor,
  L.timeoutResets,
];
provenSteps(
  'per-ID requests, callback ownership, timer safety, colors, redraws and trust',
  shipped,
  laws,
  steps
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
      replyB: rand(2) === 1,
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
      { ev: 'reply', postId: 0, replyB: true, started: 1 },
      { ev: 'click' },
      { ev: 'click', postId: 2 },
      { ev: 'click' },
      { ev: 'reply', replyB: true },
      { ev: 'reply', ok: true },
    ].map((edge) => ({
      trusted: true,
      ours: true,
      postId: 1,
      replyB: false,
      syncThrow: false,
      chromeErr: false,
      ok: false,
      started: 0,
      ...edge,
    })),
  } as any
);
assert.ok(conform.checked && !conform.failure, conform.failure);
console.log(
  `ok   shipped content.js matches button state rule (${conform.checked} steps compared)`
);

for (const [bug, key] of [
  ['no busy guard', 'oneInFlight'],
  ['block other posts', 'dispatch'],
  ['timer on busy', 'timers'],
  ['keep old timer', 'timers'],
  ['ignore post change', 'recycled'],
  ['clear newer result', 'otherReply'],
  ['red on partial', 'outcomeColor'],
  ['no trust check', 'ignoreBadClick'],
  ['recreate on redraw', 'redraw'],
] as const) {
  const r = buttonState(bug);
  const law = lawsOf(r)[key];
  const verdict = 'holds' in law ? proveSteps(r, [law], []) : proveSteps(r, [], [law]);
  brokenRule(bug, verdict, law.name);
}
