// Deterministic selector-call counts, not a browser timing benchmark.
// Run with: node --input-type=module -e "import { measurePlacement } from './proofs/placement-work.mts'; console.table(measurePlacement())"
import assert from 'node:assert/strict';
import { FakeElement, loadContentScript } from './fake-dom.mts';

type Counts = { queries: number; bars: number; closest: number };

export function measurePlacement() {
  let counts: Counts;
  const begin = () => (counts = { queries: 0, bars: 0, closest: 0 });

  class MeasuredElement extends FakeElement {
    override querySelectorAll(selector: string) {
      counts.queries++;
      if (selector.includes('[role="group"]')) counts.bars++;
      return super.querySelectorAll(selector);
    }
    override closest(selector: string) {
      counts.closest++;
      return super.closest(selector);
    }
  }
  // FakeElement.querySelector delegates to querySelectorAll, so it counts as
  // one query too. Fake matches calls internal to closest aren't counted.
  const el = (tag: string, attrs?: Record<string, string>) => new MeasuredElement(tag, attrs);
  const addBar = (post: FakeElement) => {
    const bar = post.appendChild(el('div', { role: 'group' }));
    for (let i = 0; i < 4; i++) bar.appendChild(el('button'));
    return bar;
  };
  const addMedia = (post: FakeElement) => {
    const player = post.appendChild(el('div', { 'data-testid': 'videoPlayer' }));
    return Array.from({ length: 2 }, () => player.appendChild(el('video')));
  };

  const startup = begin();
  const body = el('body');
  const post = body.appendChild(el('article'));
  const bar = addBar(post);
  const [video] = addMedia(post);
  const s = loadContentScript({ root: body });
  const ours = (bar: FakeElement, script = s) => bar.children.filter(script.isOurs);
  assert.equal(ours(bar).length, 1);
  const [button] = ours(bar);

  begin();
  s.fire('pointerover', video); // enter before measuring moves within the post
  const moves = begin();
  for (const target of bar.children.slice(0, 4)) {
    s.fire('pointerover', target);
    s.fire('focusin', target);
  }
  assert.equal(ours(bar).length, 1);

  const alreadyPlaced = begin();
  assert.equal(s.fire('loadstart', video), 0);

  const playback = begin();
  s.fire('loadedmetadata', video);
  for (let i = 0; i < 3; i++) s.fire('play', video);
  assert.equal(ours(bar)[0], button);

  const redraw = begin();
  const fresh = addBar(post);
  bar.remove();
  s.fire('play', video);
  assert.deepEqual(ours(fresh), [button]);

  const quoteStartup = begin();
  const quoteBody = el('body');
  const outer = quoteBody.appendChild(el('article'));
  const outerBar = addBar(outer);
  const quote = outer.appendChild(el('div', { 'data-testid': 'tweet' }));
  const quoteBar = addBar(quote);
  const [quoteVideo] = addMedia(quote);
  const quoteScript = loadContentScript({ root: quoteBody });
  assert.equal(ours(outerBar, quoteScript).length, 1);
  assert.equal(ours(quoteBar, quoteScript).length, 1);

  const quotePlay = begin();
  quoteScript.fire('play', quoteVideo);
  assert.equal(ours(outerBar, quoteScript).length, 1);
  assert.equal(ours(quoteBar, quoteScript).length, 1);

  const modal = begin();
  const modalBody = el('body');
  const lightbox = modalBody.appendChild(el('div', { 'aria-modal': 'true' }));
  const modalBar = addBar(lightbox);
  const sidebar = lightbox.appendChild(el('article'));
  const sidebarBar = addBar(sidebar);
  const [sidebarVideo] = addMedia(sidebar);
  const modalScript = loadContentScript({ root: modalBody });
  assert.equal(ours(modalBar, modalScript).length, 0);
  assert.equal(ours(sidebarBar, modalScript).length, 1);
  modalScript.fire('play', sidebarVideo);
  assert.equal(ours(modalBar, modalScript).length, 0);
  const lightboxVideo = lightbox.appendChild(el('video'));
  modalScript.fire('loadedmetadata', lightboxVideo);
  assert.equal(ours(modalBar, modalScript).length, 1);
  assert.equal(ours(sidebarBar, modalScript).length, 1);

  const lateMount = begin();
  const latePost = body.appendChild(el('article'));
  const lateVideoBar = addBar(latePost);
  s.fire('focusin', latePost);
  const lateVideo = latePost.appendChild(el('video'));
  assert.equal(s.fire('loadstart', video), 0); // unrelated post
  assert.equal(s.fire('loadstart', lateVideo), 1);
  assert.equal(ours(lateVideoBar).length, 1);
  assert.equal(s.fire('loadstart', lateVideo), 0);
  assert.equal(s.lastPost(), latePost);

  begin();
  const waiting = body.appendChild(el('article'));
  const [waitingVideo] = addMedia(waiting);
  const playerControls = addBar(waitingVideo.parentElement!);
  s.fire('pointerover', waitingVideo);
  assert.equal(ours(playerControls).length, 0);
  const lateBar = begin();
  assert.equal(s.fire('pointerover', waitingVideo), 0);
  assert.equal(s.fire('pointerover', playerControls.children[0]), 0);
  const row = addBar(waiting);
  assert.equal(s.fire('focusin', row.children[0]), 1);
  assert.equal(ours(row).length, 1);
  assert.equal(s.fire('pointerover', row.children[1]), 0);
  assert.equal(lateBar.bars, 1);

  return {
    startup,
    moves,
    alreadyPlaced,
    playback,
    redraw,
    quoteStartup,
    quotePlay,
    modal,
    lateMount,
    lateBar,
  };
}
