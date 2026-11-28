// A page just big enough to run content.js's own onActivity and addButton in
// node:vm. It matches only the selectors content.js uses on that path and
// throws on any other, so a changed selector fails the run instead of passing.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const MATCHERS: Record<string, (el: FakeElement) => boolean> = {
  '[data-testid="tweet"]': (el) => el.attrs['data-testid'] === 'tweet',
  article: (el) => el.tagName === 'ARTICLE',
  '[aria-modal="true"]': (el) => el.attrs['aria-modal'] === 'true',
  '[role="dialog"]': (el) => el.attrs.role === 'dialog',
  '[role="group"]': (el) => el.attrs.role === 'group',
  '[role="button"]': (el) => el.attrs.role === 'button',
  '[data-testid="reply"]': (el) => el.attrs['data-testid'] === 'reply',
  '[data-testid="retweet"]': (el) => el.attrs['data-testid'] === 'retweet',
  '[data-testid="unretweet"]': (el) => el.attrs['data-testid'] === 'unretweet',
  '[data-testid="like"]': (el) => el.attrs['data-testid'] === 'like',
  '[data-testid="unlike"]': (el) => el.attrs['data-testid'] === 'unlike',
  '[data-testid="videoPlayer"]': (el) => el.attrs['data-testid'] === 'videoPlayer',
  '[data-testid="videoComponent"]': (el) => el.attrs['data-testid'] === 'videoComponent',
  'a[href]': (el) => el.tagName === 'A' && 'href' in el.attrs,
  'a[href*="/status/"]': (el) => el.tagName === 'A' && el.href.includes('/status/'),
  'a[href*="/statuses/"]': (el) => el.tagName === 'A' && el.href.includes('/statuses/'),
  'a[href*="/status/"]:has(time)': (el) =>
    el.tagName === 'A' && el.href.includes('/status/') && Boolean(el.querySelector('time')),
  'a[href*="/statuses/"]:has(time)': (el) =>
    el.tagName === 'A' && el.href.includes('/statuses/') && Boolean(el.querySelector('time')),
  'a[href*="in_reply_to="]': (el) => el.tagName === 'A' && el.href.includes('in_reply_to='),
  'a[href*="/status/"][href$="/analytics"]': (el) =>
    el.tagName === 'A' && el.href.includes('/status/') && el.href.endsWith('/analytics'),
  'a[href*="/statuses/"][href$="/analytics"]': (el) =>
    el.tagName === 'A' && el.href.includes('/statuses/') && el.href.endsWith('/analytics'),
  button: (el) => el.tagName === 'BUTTON',
  time: (el) => el.tagName === 'TIME',
  video: (el) => el.tagName === 'VIDEO',
};

export class FakeElement {
  tagName: string;
  attrs: Record<string, string>;
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  className = '';
  title = '';
  type = '';
  innerHTML = '';

  constructor(tag: string, attrs: Record<string, string> = {}) {
    this.tagName = tag.toUpperCase();
    this.attrs = attrs;
  }

  get href(): string {
    return this.attrs.href ?? '';
  }

  get isConnected(): boolean {
    let cur: FakeElement | null = this;
    while (cur.parentElement) cur = cur.parentElement;
    return cur.tagName === 'BODY';
  }

  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }

  appendChild(child: FakeElement) {
    if (child.parentElement) {
      const idx = child.parentElement.children.indexOf(child);
      if (idx >= 0) child.parentElement.children.splice(idx, 1);
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
  }

  replaceWith(next: FakeElement) {
    const parent = this.parentElement!;
    parent.children[parent.children.indexOf(this)] = next;
    next.parentElement = parent;
    this.parentElement = null;
  }

  matches(selector: string): boolean {
    return selector.split(',').some((part) => {
      const matcher = MATCHERS[part.trim()];
      if (!matcher) throw new Error(`fake DOM: no matcher for selector "${part.trim()}"`);
      return matcher(this);
    });
  }

  closest(selector: string) {
    for (let el: FakeElement | null = this; el; el = el.parentElement) {
      if (el.matches(selector)) return el;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const found: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      for (const child of el.children) {
        if (child.matches(selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

const source = new vm.Script(readFileSync(new URL('../content.js', import.meta.url), 'utf8'), {
  filename: 'content.js',
});

// A fresh copy of the shipped content.js, its listeners and its private state.
export function loadContentScript(options: { root?: FakeElement; pathname?: string } = {}) {
  const listeners = new Map<string, (event: object) => void>();
  const location = { pathname: options.pathname ?? '' };
  const document = {
    addEventListener: (type: string, listener: (event: object) => void) =>
      listeners.set(type, listener),
    createElement: (tag: string) => new FakeElement(tag),
    querySelectorAll: (selector: string) => options.root?.querySelectorAll(selector) ?? [],
  };
  const context = vm.createContext({
    document,
    Element: FakeElement,
    location,
    setTimeout: () => 0,
    clearTimeout: () => {},
  });
  source.runInContext(context);

  const buttons: WeakSet<FakeElement> = vm.runInContext('buttons', context);
  const postButtons: WeakMap<FakeElement, FakeElement> = vm.runInContext('postButtons', context);
  let checks = 0;
  // Rebind addButton inside the VM context so both V8 (Node) and JSC (Bun)
  // route onActivity's calls through the counter.
  context.__onAddButton = () => {
    checks++;
  };
  vm.runInContext(
    'const __origAddButton = addButton; addButton = (post) => { __onAddButton(); return __origAddButton(post); };',
    context
  );

  return {
    // Delivers one event as the page would; returns how many posts it checked.
    fire(type: string, target: FakeElement) {
      checks = 0;
      listeners.get(type)!({ type, target });
      return checks;
    },
    getTweetId: (post: FakeElement | null): string | null => context.getTweetId(post),
    setPathname: (pathname: string) => {
      location.pathname = pathname;
    },
    lastPost: (): FakeElement | null => vm.runInContext('lastPost', context),
    isOurs: (el: FakeElement) => buttons.has(el),
    hasPostButton: (post: FakeElement) => postButtons.has(post),
  };
}
