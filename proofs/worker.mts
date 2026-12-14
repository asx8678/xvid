// Real service worker, injected network and Chrome boundaries. No live requests or downloads.
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = new vm.Script(readFileSync(new URL('../background.js', import.meta.url), 'utf8'), {
  filename: 'background.js',
});

type Reply = { ok: boolean; started: number; err?: string };
type Listener = (message: unknown, sender: object, reply: (result: Reply) => void) => boolean;
export type Download = { url: string; filename: string; saveAs: boolean; conflictAction: string };

export function loadBackground(
  fetch: (url: string, init: RequestInit) => Promise<object>,
  download: (options: Download) => Promise<number> = async () => 1
) {
  let onMessage: Listener | undefined;
  const ctx = vm.createContext({
    URL,
    AbortSignal,
    fetch,
    chrome: {
      runtime: { onMessage: { addListener: (fn: Listener) => (onMessage = fn) } },
      downloads: { download },
    },
  });
  source.runInContext(ctx);
  if (!onMessage) throw new Error('Worker did not register its message handler');
  return Object.assign(ctx, { onMessage });
}

// All IO in this fixture resolves in microtasks. Drain them to catch duplicate
// or missing replies without awaiting a potentially unresolved message forever.
export async function dispatch(
  worker: ReturnType<typeof loadBackground>,
  message: unknown,
  accepted = true
) {
  const replies: Reply[] = [];
  assert.equal(
    worker.onMessage(structuredClone(message), {}, (result) =>
      replies.push(structuredClone(result))
    ),
    accepted
  );
  assert.equal(replies.length, 0, 'the listener must respond asynchronously');
  await turn();
  assert.equal(replies.length, accepted ? 1 : 0);
  return replies[0];
}
