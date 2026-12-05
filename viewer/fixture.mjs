/**
 * Tiny synthetic history for the viewer tests (no Hearth data).
 *
 * Stream `main`: moves seed, m2, m3.
 *   seed  creates a.txt (one,two,three) and b.txt (alpha).
 *   m2    a.txt -> one,TWO,three,four   (replaces `two`, adds `four`).
 *   m3    a.txt -> one,TWO,four         (removes `three`), and removes b.txt (entryOff).
 * Stream `side`: forked from main, then m3 pulled (m3 not on stream).
 * Stream `early`: forked from main, then m3 and m2 pulled (only seed on).
 */
import { checkin, createRepo, forkStream, pull } from '../m3/engine.mjs';
import { beforeFromView, mintScript } from '../m3/mint.mjs';
import { inspect } from '../m3/engine.mjs';
import { withIntent } from '../m3/fixture.mjs';

export const A = 'n:a';
export const B = 'n:b';

function mintNode(repo, stream, node, moveId, after, firstIndex = 0) {
  const view = inspect(repo, stream);
  const before = view.files.some((f) => f.node === node) ? beforeFromView(repo, view, node) : [];
  return mintScript(node, before, after, moveId, { firstIndex });
}

export function makeViewerRepo() {
  const repo = createRepo();
  const sa = mintScript(A, [], 'one\ntwo\nthree\n', 'seed');
  const sb = mintScript(B, [], 'alpha\n', 'seed', { firstIndex: sa.nextIndex });
  let r = checkin(
    repo,
    'main',
    withIntent({
      id: 'seed',
      orderKey: '1',
      author: 'fixture',
      nodes: [
        { id: 'p:root', kind: 'pool', root: true },
        { id: A, kind: 'file' },
        { id: B, kind: 'file' },
      ],
      entries: [
        { id: 'E:a', pool: 'p:root', node: A, name: 'a.txt' },
        { id: 'E:b', pool: 'p:root', node: B, name: 'b.txt' },
      ],
      lines: [...sa.lines, ...sb.lines],
    }),
  );
  if (!r.ok) throw new Error(`seed refused: ${r.message}`);

  const m2 = mintNode(repo, 'main', A, 'm2', 'one\nTWO\nthree\nfour\n');
  r = checkin(repo, 'main', withIntent({ id: 'm2', orderKey: '2', author: 'fixture', saw: m2.saw, lines: m2.lines, off: m2.off }, { targets: [{ node: A }], purpose: 'fix', reason: 'upper-case two, add four' }));
  if (!r.ok) throw new Error(`m2 refused: ${r.message}`);

  const m3a = mintNode(repo, 'main', A, 'm3', 'one\nTWO\nfour\n');
  const view = inspect(repo, 'main');
  const bBefore = beforeFromView(repo, view, B);
  r = checkin(
    repo,
    'main',
    withIntent(
      {
        id: 'm3',
        orderKey: '3',
        author: 'fixture',
        saw: [...new Set([...m3a.saw, ...bBefore.map((l) => l.addedBy)])].sort(),
        lines: m3a.lines,
        off: [...m3a.off, ...bBefore.map((l) => l.id)],
        entryOff: ['E:b'],
      },
      { targets: [{ node: A }, { node: B }], purpose: 'refactor', reason: 'drop three, drop b.txt' },
    ),
  );
  if (!r.ok) throw new Error(`m3 refused: ${r.message}`);

  forkStream(repo, 'main', 'side');
  pull(repo, 'side', 'm3');
  forkStream(repo, 'main', 'early');
  pull(repo, 'early', 'm3');
  pull(repo, 'early', 'm2');
  return repo;
}
