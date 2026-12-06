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
import { carry, checkin, createRepo, forkStream, openStream, pull } from '../m3/engine.mjs';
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

/**
 * Multi-level forks: trunk [a,b] then d; mid forked at [a,b] then c; leaf forked from mid at [a,b,c].
 */
export function makeForkTreeRepo() {
  const repo = createRepo();
  const nodes = [{ id: 'p:root', kind: 'pool', root: true }, { id: 'n:t', kind: 'file' }];
  const entries = [{ id: 'E:t', pool: 'p:root', node: 'n:t', name: 't.txt' }];
  const line = (move, bytes) => ({ id: `L:${move}:0`, node: 'n:t', bytes, after: 'START', before: 'END' });
  const ok = (r, id) => { if (!r.ok) throw new Error(`${id} refused: ${r.message}`); };
  ok(checkin(repo, 'trunk', withIntent({ id: 'a', orderKey: '1', nodes, entries, lines: [line('a', 'a\n')] })), 'a');
  ok(checkin(repo, 'trunk', withIntent({ id: 'b', orderKey: '2', saw: ['a'], off: ['L:a:0'], lines: [line('b', 'b\n')] }, { targets: [{ node: 'n:t' }] })), 'b');
  forkStream(repo, 'trunk', 'mid');
  ok(checkin(repo, 'mid', withIntent({ id: 'c', orderKey: '3', saw: ['b'], off: ['L:b:0'], lines: [line('c', 'c\n')] }, { targets: [{ node: 'n:t' }] })), 'c');
  forkStream(repo, 'mid', 'leaf');
  ok(checkin(repo, 'trunk', withIntent({ id: 'd', orderKey: '4', saw: ['b'], off: ['L:b:0'], lines: [line('d', 'd\n')] }, { targets: [{ node: 'n:t' }] })), 'd');
  return repo;
}

/**
 * Two streams hold the same moves (alpha by check-in, beta by carry). Forking alpha to gamma
 * leaves alpha and beta as equal parent candidates.
 */
export function makeAmbiguousForkRepo() {
  const repo = createRepo();
  const nodes = [{ id: 'p:root', kind: 'pool', root: true }, { id: 'n:t', kind: 'file' }];
  const entries = [{ id: 'E:t', pool: 'p:root', node: 'n:t', name: 't.txt' }];
  const line = (move, bytes) => ({ id: `L:${move}:0`, node: 'n:t', bytes, after: 'START', before: 'END' });
  const ok = (r, id) => { if (!r.ok) throw new Error(`${id} refused: ${r.message}`); };
  ok(checkin(repo, 'alpha', withIntent({ id: 'a', orderKey: '1', nodes, entries, lines: [line('a', 'a\n')] })), 'a');
  ok(checkin(repo, 'alpha', withIntent({ id: 'b', orderKey: '2', saw: ['a'], off: ['L:a:0'], lines: [line('b', 'b\n')] }, { targets: [{ node: 'n:t' }] })), 'b');
  openStream(repo, 'beta');
  const c1 = carry(repo, 'beta', 'a', { withNeeds: true });
  ok(c1, 'carry a');
  const c2 = carry(repo, 'beta', 'b', { withNeeds: true });
  ok(c2, 'carry b');
  forkStream(repo, 'alpha', 'gamma');
  return repo;
}
