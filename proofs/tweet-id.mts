// Structural ownership, not a claim about the author's intent or X's markup.
// Traverse in DOM order, taking the minimum priority among eligible controls.
// IDs are opaque tokens, never rounded through JS Number.
import assert from 'node:assert/strict';
import { bool, fun, nat, oneOf, proveSteps, rule, same, when, yes } from 'gdp-wired';
import { brokenDecision, brokenRule, decisions, provenSteps } from './check.mts';
import { FakeElement, loadContentScript } from './fake-dom.mts';

const tiers = ['time', 'reply', 'analytics', 'status'] as const;
const NONE = tiers.length;
type Bug =
  | 'ignore ownership'
  | 'sidebar'
  | 'body link'
  | 'first match'
  | 'replace ties'
  | 'ignore parse failure';
function resolver(bug?: Bug) {
  return rule('link resolution')
    .params({ tweet: bool })
    .inputs({
      tier: oneOf(...tiers),
      id: nat,
      parsed: bool,
      nearest: oneOf('target', 'other', 'none'),
      modalHere: bool,
      embedded: bool,
    })
    .state({
      best: NONE,
      winner: 0,
      timed: bool.from(false),
      reply: bool.from(false),
      analytics: bool.from(false),
      status: bool.from(false),
    })
    .flags((s) => {
      const modalOwned = bug === 'sidebar' ? s.modalHere : s.modalHere.and(s.nearest.is('none'));
      const context = when(s.tweet, s.nearest.is('target').and(s.modalHere), modalOwned);
      const owned =
        bug === 'ignore ownership'
          ? yes
          : bug === 'body link'
            ? context
            : context.and(s.embedded.not());
      const eligible = bug === 'ignore parse failure' ? owned : owned.and(s.parsed);
      const better =
        bug === 'first match'
          ? s.best.eq(NONE)
          : bug === 'replace ties'
            ? s.tier.index.atMost(s.best)
            : s.tier.index.lt(s.best);
      // Independent history: which tiers have ever supplied a valid owned ID?
      const valid = s.parsed.and(
        s.modalHere,
        s.embedded.not(),
        s.tweet.and(s.nearest.is('target')).or(s.tweet.not().and(s.nearest.is('none')))
      );
      return { take: eligible.and(better), valid };
    })
    .step((s) => ({
      best: when(s.take, s.tier.index, s.best),
      winner: when(s.take, s.id, s.winner),
      timed: s.timed.or(s.valid.and(s.tier.is('time'))),
      reply: s.reply.or(s.valid.and(s.tier.is('reply'))),
      analytics: s.analytics.or(s.valid.and(s.tier.is('analytics'))),
      status: s.status.or(s.valid.and(s.tier.is('status'))),
    }));
}
const priority = 'timestamp > reply > analytics > status among owned parsed links';
const stable = 'equal and lower priorities preserve the first winner';
const ignore = 'foreign and unparsable links have no effect on resolution';
function linkLaws(r: ReturnType<typeof resolver>) {
  return {
    priority: r.law(priority, (s) =>
      s.best.eq(when(s.timed, 0, when(s.reply, 1, when(s.analytics, 2, when(s.status, 3, NONE)))))
    ),
    ignore: r.stepLaw(
      ignore,
      (s, a) => a.best.eq(s.best).and(a.winner.eq(s.winner)),
      (s) => s.valid.not()
    ),
    take: r.stepLaw(
      'a better owned parse supplies the exact winning ID',
      (s, a) => a.best.eq(s.tier.index).and(a.winner.eq(s.id)),
      (s) => s.valid.and(s.tier.index.lt(s.best))
    ),
    stable: r.stepLaw(
      stable,
      (s, a) => a.winner.eq(s.winner).and(a.best.eq(s.best)),
      (s) => s.tier.index.atLeast(s.best)
    ),
  };
}
const links = resolver();
const L = linkLaws(links);
provenSteps(
  'link ownership, parse, priority and stable identity',
  links,
  [L.priority],
  [L.ignore, L.take, L.stable]
);
for (const bug of [
  'ignore ownership',
  'sidebar',
  'body link',
  'ignore parse failure',
  'first match',
  'replace ties',
] as const) {
  const r = resolver(bug),
    laws = linkLaws(r);
  if (bug === 'first match') brokenRule(bug, proveSteps(r, [laws.priority], []), priority);
  else if (bug === 'replace ties') brokenRule(bug, proveSteps(r, [], [laws.stable]), stable);
  else brokenRule(bug, proveSteps(r, [], [laws.ignore]), ignore);
}

// An owned numeric candidate wins priority *before* validation. If invalid,
// the entire decision fails closed rather than looking for a different post.
function finish(bug?: 'any path' | 'any dialog' | 'skip invalid' | 'accept invalid') {
  return fun('pathname fallback')
    .inputs({
      post: bool,
      tweet: bool,
      nested: bool,
      single: bool,
      inDialog: bool,
      viewer: bool,
      link: bool,
      linkId: nat,
      validLink: bool,
      path: bool, // pathname supplied a valid ID
      pathId: nat,
    })
    .returns((s) => {
      const allowed =
        bug === 'any path'
          ? yes
          : when(
              s.tweet,
              s.nested.not().and(s.single, s.inDialog.not()),
              bug === 'any dialog' ? yes : s.viewer
            );
      const useLink = bug === 'skip invalid' ? s.link.and(s.validLink) : s.link;
      const found = s.post.and(
        when(useLink, bug === 'accept invalid' ? yes : s.validLink, allowed.and(s.path))
      );
      return { found, id: when(found, when(useLink, s.linkId, s.pathId), 0) };
    });
}
function fallbackLaws(f: ReturnType<typeof finish>) {
  return {
    missing: f.law(
      'no post or no parse gives no result',
      (s) => s.post.not().or(s.link.not().and(s.path.not())),
      (o) => o.found.not()
    ),
    link: f.law(
      'a valid owned winner always beats the URL',
      (s) => s.post.and(s.link, s.validLink),
      (o, s) => o.found.and(o.id.eq(s.linkId))
    ),
    invalid: f.law(
      'an invalid numeric winner cannot download or fall back to the focal ID',
      (s) => s.post.and(s.link, s.validLink.not()),
      (o) => o.found.not().and(o.id.eq(0))
    ),
    excluded: f.law(
      'linkless nested, sidebar or non-sole tweets never inherit the focal ID',
      (s) => s.tweet.and(s.link.not(), s.nested.or(s.single.not(), s.inDialog)),
      (o) => o.found.not()
    ),
    dialog: f.law(
      'a linkless dialog must be a media viewer to inherit a post ID',
      (s) => s.tweet.not().and(s.link.not(), s.viewer.not()),
      (o) => o.found.not()
    ),
    allowed: f.law(
      'media viewer or standalone tweet can use a matching pathname only after links fail',
      (s) =>
        s.post.and(
          s.link.not(),
          when(s.tweet, s.single.and(s.nested.not(), s.inDialog.not()), s.viewer)
        ),
      (o, s) => same(o.found, s.path).and(s.path.implies(o.id.eq(s.pathId)))
    ),
  };
}
const fallback = finish();
decisions(...Object.values(fallbackLaws(fallback)));
brokenDecision('URL for any tweet', fallbackLaws(finish('any path')).excluded);
brokenDecision('URL for any dialog', fallbackLaws(finish('any dialog')).dialog);
brokenDecision(
  'falling back after an invalid winner',
  fallbackLaws(finish('skip invalid')).invalid
);
brokenDecision('accepting an invalid winner', fallbackLaws(finish('accept invalid')).invalid);

// Pairwise DOM fixtures in both document orders. One status URL can also
// contain an unrelated reply parameter. Only the status path counts there.
const run = links.interpreter();
// 1–4 valid link tokens, 5 valid pathname, 6–8 invalid numeric candidates.
const tokens = [
  '',
  '10000000000000000001',
  '00222',
  '33333',
  '44444',
  '55555',
  '7',
  '9'.repeat(26),
  '12345extra',
];
const patterns = [
  'time',
  'reply',
  'analytics',
  'status',
  'badTime',
  'badReply',
  'overlap',
  'short',
  'longReply',
  'invalidTime',
] as const;
type Anchor = { kind: (typeof patterns)[number]; owner: 'here' | 'tweet' | 'dialog' | 'body' };
function addLink(post: FakeElement, link: Anchor, id: number) {
  const { kind, owner } = link;
  const root =
    owner === 'here'
      ? post
      : post.appendChild(
          owner === 'tweet'
            ? new FakeElement('article')
            : owner === 'body'
              ? new FakeElement('div', { 'data-testid': 'tweetText' })
              : new FakeElement('div', { role: 'dialog' })
        );
  const time =
    kind === 'time' || kind === 'badTime' || kind === 'overlap' || kind === 'invalidTime';
  const reply = kind === 'reply' || kind === 'badReply' || kind === 'longReply';
  const statusId = kind === 'short' ? 6 : kind === 'invalidTime' ? 8 : id;
  const replyId = kind === 'overlap' ? id + 2 : kind === 'longReply' ? 7 : id;
  const status = `/alice/${id === 1 ? 'status' : 'statuses'}/${kind === 'badTime' ? 'not-an-id' : tokens[statusId]}`;
  const href = reply
    ? `/compose?in_reply_to=${kind === 'badReply' ? 'none' : tokens[replyId]}&x=1`
    : status +
      (kind === 'analytics'
        ? '/analytics'
        : kind === 'overlap'
          ? `?x=1&in_reply_to=${tokens[replyId]}`
          : '/video/1');
  const anchor = root.appendChild(new FakeElement('a', { href }));
  if (reply) anchor.setAttribute('data-testid', 'reply');
  if (time) anchor.appendChild(new FakeElement('time'));
  const hits: { tier: (typeof tiers)[number]; parsed: boolean; id: number }[] = [];
  if (time) hits.push({ tier: 'time', parsed: kind !== 'badTime', id: statusId });
  if (reply) hits.push({ tier: 'reply', parsed: kind !== 'badReply', id: replyId });
  if (kind === 'analytics') hits.push({ tier: 'analytics', parsed: true, id: statusId });
  if (!reply) hits.push({ tier: 'status', parsed: kind !== 'badTime', id: statusId });
  return hits;
}
let cases = 0;
for (const context of ['solo', 'list', 'nested', 'modal', 'sidebar']) {
  const tweet = context !== 'modal';
  const nested = context === 'nested';
  const body = new FakeElement('body');
  const outer = nested
    ? body.appendChild(new FakeElement('article'))
    : context === 'sidebar'
      ? body.appendChild(new FakeElement('div', { role: 'dialog' }))
      : body;
  const post = outer.appendChild(
    tweet ? new FakeElement('article') : new FakeElement('div', { 'aria-modal': 'true' })
  );
  if (context === 'list') body.appendChild(new FakeElement('article'));
  const page = loadContentScript({ root: body });
  const params = links.encodeParams({ tweet });
  const options: (Anchor | null)[] = [null];
  for (const kind of patterns) {
    options.push({ kind, owner: 'here' }, { kind, owner: 'tweet' });
    options.push({ kind, owner: 'dialog' }, { kind, owner: 'body' });
  }
  for (const first of options)
    for (const second of options) {
      for (const child of [...post.children]) child.remove();
      let raw = run.init(params);
      if (!tweet) post.appendChild(new FakeElement('video'));
      let single = context === 'solo' || context === 'sidebar';
      for (const [i, link] of [first, second].entries()) {
        if (!link) continue;
        if (link.owner === 'tweet' || link.owner === 'dialog') single = false;
        for (const hit of addLink(post, link, i + 1)) {
          raw = run.step(
            params,
            raw,
            links.encodeInput({
              ...hit,
              nearest: link.owner === 'tweet' ? 'other' : tweet ? 'target' : 'none',
              modalHere: link.owner !== 'dialog',
              embedded: link.owner === 'body',
            })
          );
        }
      }
      const { best, winner } = links.decode(raw);
      for (const [pathname, path] of [
        ['/bob/status/55555/video/1', true],
        ['/bob/status/55555', true],
        ['/home', false],
        ['/bob/status/1234', false],
        [`/bob/statuses/${tokens[7]}`, false],
        ['/bob/status/55555x', false],
      ] as const) {
        page.setPathname(pathname);
        const result = fallback.run({
          post: true,
          tweet,
          nested,
          single,
          inDialog: context === 'sidebar',
          viewer: pathname.endsWith('/video/1'),
          link: best !== NONE,
          linkId: winner,
          validLink: typeof winner === 'number' && winner > 0 && winner <= 4,
          path,
          pathId: 5,
        });
        assert.equal(
          page.getTweetId(post),
          result.found ? tokens[result.id] : null,
          JSON.stringify({ context, first, second, pathname })
        );
        cases++;
      }
    }
  assert.equal(page.getTweetId(null), null);
}
console.log(`ok   getTweetId matches ${cases} DOM/link/path fixtures (structural ownership only)`);

// Exercise the full click boundary. A sidebar or composer must never send the
// displayed page's ID, even if it is the only article or the route shows media.
{
  const root = new FakeElement('body');
  const viewer = root.appendChild(new FakeElement('div', { role: 'dialog' }));
  const sidebar = viewer.appendChild(new FakeElement('article'));
  const bars = [viewer, sidebar].map((post) => {
    post.appendChild(new FakeElement('video'));
    return post.appendChild(new FakeElement('div', { role: 'group' }));
  });
  const sent: string[] = [];
  const page = loadContentScript({
    root,
    pathname: '/alice/status/11111/video/1',
    runtime: { sendMessage: ({ id }: { id: string }) => sent.push(id) },
  });
  page.click(bars[1].children[0]);
  assert.deepEqual(sent, []);
  assert.equal(bars[1].children[0].title, 'Could not find the post link');
  page.click(bars[0].children[0]);
  assert.deepEqual(sent, ['11111']);
  sidebar.appendChild(new FakeElement('a', { href: '/bob/status/22222' }));
  page.click(bars[1].children[0]);
  assert.deepEqual(sent, ['11111', '22222']);
  page.setPathname('/alice/status/11111');
  assert.equal(page.getTweetId(viewer), null);
  const draft = root.appendChild(new FakeElement('div', { role: 'dialog' }));
  draft.appendChild(new FakeElement('div', { contenteditable: 'true' }));
  const video = draft.appendChild(new FakeElement('video'));
  draft.appendChild(new FakeElement('div', { role: 'group' }));
  page.setPathname('/alice/status/11111/video/1');
  page.fire('play', video);
  assert.equal(draft.querySelector('.xvd'), null);
  assert.equal(page.getTweetId(draft), null);
}

{
  const root = new FakeElement('body');
  const post = root.appendChild(new FakeElement('article'));
  const page = loadContentScript({ root });
  const text = post.appendChild(new FakeElement('div', { 'data-testid': 'tweetText' }));
  text.appendChild(new FakeElement('a', { href: '/intent/tweet?in_reply_to=99999' }));
  const quote = post.appendChild(new FakeElement('div', { role: 'link' }));
  quote
    .appendChild(new FakeElement('a', { href: '/quoted/status/99999' }))
    .appendChild(new FakeElement('time'));
  for (const href of [
    'https://x.com.example.org/author/status/99999',
    '/search?q=/bob/status/99999',
    '/compose/post?in_reply_to=99999',
    '/bob#fragment/status/99999',
  ])
    post.appendChild(new FakeElement('a', { href }));
  assert.equal(page.getTweetId(post), null);
  const bar = post.appendChild(new FakeElement('div', { role: 'group' }));
  bar.appendChild(new FakeElement('a', { href: '/compose/post?in_reply_to=11111' }));
  assert.equal(page.getTweetId(post), '11111');
  bar.remove();
  post.appendChild(new FakeElement('a', { href: '/alice/status/11111/analytics?ref=views' }));
  assert.equal(page.getTweetId(post), '11111');
}
console.log('ok   body links, URL boundaries, viewer, sidebar and draft composer');
