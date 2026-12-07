/**
 * Query API tests on the synthetic history in fixture.mjs.
 * Covers: attribution, status and reasons, move footprints, move line lists, line info,
 * determinism, read-only behaviour, warnings, redaction, whole-content files, errors.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { checkin, createRepo, forkStream, pull, redact } from '../m3/engine.mjs';
import { hashOf } from '../m3/canon.mjs';
import { O, makeOdbcRepo, script121, script122, withIntent } from '../m3/fixture.mjs';
import {
  INACTIVE_REASONS,
  ViewerError,
  fileLines,
  lineInfo,
  listStreams,
  moveLines,
  openStreamView,
  repoFromSaved,
  streamFiles,
  streamMoves,
  streamTree,
  toJson,
} from './api.mjs';
import { A, makeAmbiguousForkRepo, makeForkTreeRepo, makeViewerRepo } from './fixture.mjs';

const texts = (lines) => lines.map((l) => l.text);

test('listStreams: sorted names and event kinds, no view computed', () => {
  const doc = listStreams(makeViewerRepo());
  assert.equal(doc.schema, 'kawa-viewer/streams/v1');
  assert.deepEqual(doc.streams.map((s) => s.stream), ['early', 'main', 'side']);
  const main = doc.streams.find((s) => s.stream === 'main');
  assert.deepEqual(main.event_kinds, ['checkin', 'checkin', 'checkin']);
});

test('fileLines: each active line carries its id and introducing move', () => {
  const ctx = openStreamView(makeViewerRepo(), 'main');
  const doc = fileLines(ctx, 'a.txt');
  assert.equal(doc.kind, 'lines');
  assert.deepEqual(texts(doc.lines), ['one\n', 'TWO\n', 'four\n']);
  assert.deepEqual(doc.lines.map((l) => l.move), ['seed', 'm2', 'm2']);
  assert.deepEqual(doc.lines.map((l) => l.index), [1, 2, 3]);
  assert.deepEqual(doc.lines.map((l) => l.id), ['L:seed:0', 'L:m2:0', 'L:m2:1']);
  for (const line of doc.lines) {
    assert.equal(line.status, 'active');
    assert.equal(line.inactive_reason, null);
    assert.equal(line.attribution_consistent, true);
    assert.equal(line.id_move, line.move);
    assert.equal(line.path, 'a.txt');
  }
  assert.equal(doc.lines[1].replaces, 'L:seed:1');
});

test('fileLines inactive modes: none, stream, all', () => {
  const repo = makeViewerRepo();
  const main = openStreamView(repo, 'main');
  assert.equal(fileLines(main, 'a.txt', { inactive: 'none' }).inactive_lines.length, 0);
  const some = fileLines(main, 'a.txt', { inactive: 'stream' });
  assert.deepEqual(some.inactive_lines.map((l) => l.id).sort(), ['L:seed:1', 'L:seed:2']);
  const byId = Object.fromEntries(some.inactive_lines.map((l) => [l.id, l]));
  assert.equal(byId['L:seed:1'].inactive_reason, 'switched_off');
  assert.deepEqual(byId['L:seed:1'].off_by, [{ move: 'm2', on_stream: true, effective: true }]);
  assert.deepEqual(byId['L:seed:1'].replaced_by, ['L:m2:0']);
  assert.deepEqual(byId['L:seed:2'].off_by, [{ move: 'm3', on_stream: true, effective: true }]);
  assert.equal(byId['L:seed:2'].index, null);
  assert.equal(byId['L:seed:2'].move, 'seed');

  // On `early` only seed is on: m2 and m3 lines are inactive for a different reason.
  const early = openStreamView(repo, 'early');
  const noneOn = fileLines(early, 'a.txt', { inactive: 'stream' });
  assert.deepEqual(texts(noneOn.lines), ['one\n', 'two\n', 'three\n']);
  assert.equal(noneOn.inactive_lines.length, 0);
  const all = fileLines(early, 'a.txt', { inactive: 'all' });
  assert.ok(all.inactive_lines.length > 0);
  for (const line of all.inactive_lines) {
    assert.equal(line.inactive_reason, 'move_not_on_stream');
    assert.ok(['m2', 'm3'].includes(line.move));
  }
});

test('status follows the stream: the same line is active or inactive per stream', () => {
  const repo = makeViewerRepo();
  const main = lineInfo(openStreamView(repo, 'main'), 'L:seed:2').line;
  assert.equal(main.status, 'inactive');
  assert.equal(main.inactive_reason, 'switched_off');
  assert.deepEqual(main.off_by, [{ move: 'm3', on_stream: true, effective: true }]);
  const side = lineInfo(openStreamView(repo, 'side'), 'L:seed:2').line;
  assert.equal(side.status, 'active');
  assert.equal(side.index, 3);
  // m3 is listed in off_by but not on the stream, so it does not switch the line off.
  assert.deepEqual(side.off_by, [{ move: 'm3', on_stream: false, effective: false }]);
});

test('removed file: its lines are switched off by the same move; path comes from the historical entry', () => {
  const ctx = openStreamView(makeViewerRepo(), 'main');
  const info = lineInfo(ctx, 'L:seed:3').line;
  assert.equal(info.text, 'alpha\n');
  assert.equal(info.status, 'inactive');
  assert.equal(info.inactive_reason, 'switched_off');
  assert.equal(info.path, 'b.txt', 'path of a removed file comes from its historical entry');
  assert.ok(INACTIVE_REASONS.includes(info.inactive_reason));
  assert.throws(() => fileLines(ctx, 'b.txt'), (err) => err instanceof ViewerError && err.code === 'unknown_path');
});

test('streamFiles: tree data, line counts, introducing moves, export state', () => {
  const doc = streamFiles(openStreamView(makeViewerRepo(), 'main'));
  assert.equal(doc.schema, 'kawa-viewer/files/v1');
  assert.deepEqual(doc.moves_on, ['seed', 'm2', 'm3']);
  assert.equal(doc.exportable, true);
  assert.equal(doc.snag_count, 0);
  assert.deepEqual(doc.files.map((f) => f.path), ['a.txt']);
  assert.deepEqual(doc.files[0].introduced_by, [
    { move: 'm2', lines: 2 },
    { move: 'seed', lines: 1 },
  ]);
  assert.equal(doc.files[0].line_count, 3);
  const early = streamFiles(openStreamView(makeViewerRepo(), 'early'));
  assert.deepEqual(early.files.map((f) => f.path), ['a.txt', 'b.txt']);
});

test('streamMoves: files and line counts per move, flow-log order', () => {
  const doc = streamMoves(openStreamView(makeViewerRepo(), 'main'));
  assert.equal(doc.schema, 'kawa-viewer/moves/v1');
  assert.deepEqual(doc.moves.map((m) => m.id), ['seed', 'm2', 'm3']);
  assert.deepEqual(doc.moves.map((m) => m.position), [0, 1, 2]);
  const [seed, m2, m3] = doc.moves;
  assert.deepEqual(seed.totals, {
    files: 2, lines_added: 4, lines_added_active: 1, lines_added_inactive: 3, lines_removed: 0,
    entries_added: 2, entries_removed: 0, nodes_created: 3,
  });
  assert.deepEqual(m2.files.map((f) => [f.path, f.lines_added, f.lines_added_active, f.lines_removed]), [['a.txt', 2, 2, 1]]);
  assert.equal(m2.purpose, 'fix');
  assert.equal(m2.reason, 'upper-case two, add four');
  assert.equal(m2.order_key, '2');
  assert.equal(m2.author, 'fixture');
  const b = m3.files.find((f) => f.node === 'n:b');
  assert.deepEqual([b.path, b.path_present, b.lines_removed, b.entries_removed], ['b.txt', false, 1, 1]);
  assert.equal(m3.totals.lines_removed, 2);
  assert.deepEqual(doc.moves_not_on_stream, []);
  const side = streamMoves(openStreamView(makeViewerRepo(), 'side'));
  assert.deepEqual(side.moves.map((m) => m.id), ['seed', 'm2']);
  assert.deepEqual(side.moves_not_on_stream, ['m3']);
});

test('moveLines: lines a move added and removed, with status on the stream', () => {
  const repo = makeViewerRepo();
  const m2 = moveLines(openStreamView(repo, 'main'), 'm2');
  assert.equal(m2.schema, 'kawa-viewer/move/v1');
  assert.deepEqual(m2.counts, { added: 2, removed: 1 });
  assert.deepEqual(m2.added.map((l) => [l.id, l.status]), [['L:m2:0', 'active'], ['L:m2:1', 'active']]);
  assert.deepEqual(m2.removed.map((l) => [l.id, l.move, l.text, l.status]), [['L:seed:1', 'seed', 'two\n', 'inactive']]);
  const m3 = moveLines(openStreamView(repo, 'main'), 'm3');
  assert.deepEqual(m3.removed.map((l) => l.id).sort(), ['L:seed:2', 'L:seed:3']);
  assert.deepEqual(m3.entries_removed.map((e) => [e.id, e.path, e.known]), [['E:b', 'b.txt', true]]);
  assert.deepEqual(m3.added.map((l) => l.id), []);
  const seed = moveLines(openStreamView(repo, 'main'), 'seed');
  assert.deepEqual(seed.nodes_created.map((n) => [n.id, n.path]), [['p:root', ''], ['n:a', 'a.txt'], ['n:b', 'b.txt']]);
  assert.deepEqual(seed.entries_added.map((e) => e.path), ['a.txt', 'b.txt']);
  // A move that is not on the stream still reports, with honest statuses.
  const off = moveLines(openStreamView(repo, 'side'), 'm3');
  assert.equal(off.on_stream, false);
  assert.deepEqual(off.removed.map((l) => [l.id, l.status]), [['L:seed:2', 'active'], ['L:seed:3', 'active']]);
  assert.throws(() => moveLines(openStreamView(repo, 'main'), 'nope'), (err) => err.code === 'unknown_move');
});

test('lineInfo: replacement chain and unknown line', () => {
  const ctx = openStreamView(makeViewerRepo(), 'main');
  const info = lineInfo(ctx, 'L:m2:0');
  assert.equal(info.line.move, 'm2');
  assert.deepEqual(info.replaces_chain, [{ id: 'L:seed:1', move: 'seed', known: true }]);
  assert.throws(() => lineInfo(ctx, 'L:nope:9'), (err) => err instanceof ViewerError && err.code === 'unknown_line');
});

test('errors: unknown stream, bad inactive option', () => {
  const repo = makeViewerRepo();
  assert.throws(() => openStreamView(repo, 'nope'), (err) => err.code === 'unknown_stream');
  const ctx = openStreamView(repo, 'main');
  assert.throws(() => fileLines(ctx, 'a.txt', { inactive: 'maybe' }), (err) => err.code === 'bad_option');
  assert.throws(() => repoFromSaved({}), (err) => err.code === 'repo_invalid');
});

test('read-only and deterministic: repo unchanged, two runs give identical JSON', () => {
  const repo = makeViewerRepo();
  const before = hashOf({ scripts: repo.scripts, events: repo.repoEvents, seq: repo.seq });
  const run = () => {
    const ctx = openStreamView(repo, 'main');
    return toJson({
      files: streamFiles(ctx),
      moves: streamMoves(ctx),
      lines: fileLines(ctx, 'a.txt', { inactive: 'all' }),
      move: moveLines(ctx, 'm3'),
      line: lineInfo(ctx, 'L:m2:0'),
    });
  };
  const first = run();
  assert.equal(run(), first);
  assert.equal(hashOf({ scripts: repo.scripts, events: repo.repoEvents, seq: repo.seq }), before);
  assert.ok(!first.includes('undefined'));
  // Canonical form: keys sorted at every level.
  const reparsed = JSON.parse(first);
  assert.deepEqual(Object.keys(reparsed), Object.keys(reparsed).slice().sort());
});

test('repoFromSaved round trip: saved JSON gives the same answers', () => {
  const repo = makeViewerRepo();
  const saved = JSON.parse(JSON.stringify({ scripts: repo.scripts, streams: repo.streams, repoEvents: repo.repoEvents, seq: repo.seq }));
  const again = repoFromSaved(saved);
  const q = (r) => toJson(fileLines(openStreamView(r, 'main'), 'a.txt', { inactive: 'all' }));
  assert.equal(q(again), q(repo));
});

test('redaction: shown text is the marker and the line is flagged', () => {
  const repo = makeViewerRepo();
  const res = redact(repo, { lineId: 'L:m2:1', marker: '[redacted]\n' });
  assert.equal(res.ok, true);
  const doc = fileLines(openStreamView(repo, 'main'), 'a.txt');
  const hit = doc.lines.find((l) => l.id === 'L:m2:1');
  assert.equal(hit.text, '[redacted]\n');
  assert.equal(hit.redacted, true);
  assert.equal(doc.lines.find((l) => l.id === 'L:seed:0').redacted, false);
});

test('duplicate_record_id warning: two moves define one line id', () => {
  const repo = createRepo();
  const mk = (id, orderKey, node, name, entryId) => withIntent({
    id,
    orderKey,
    nodes: [{ id: 'p:root', kind: 'pool', root: id === 'd1' }, { id: node, kind: 'file' }].filter((n) => id === 'd1' || n.id !== 'p:root'),
    entries: [{ id: entryId, pool: 'p:root', node, name }],
    lines: [{ id: 'L:shared:0', node, bytes: `${id}\n`, after: 'START', before: 'END' }],
  });
  assert.equal(checkin(repo, 's', mk('d1', '1', 'n:x', 'x.txt', 'E:x')).ok, true);
  const second = checkin(repo, 's', mk('d2', '2', 'n:y', 'y.txt', 'E:y'));
  assert.equal(second.ok, true, second.message);
  const ctx = openStreamView(repo, 's');
  assert.deepEqual(ctx.warnings, [{ code: 'duplicate_record_id', record: 'line', id: 'L:shared:0', moves: ['d1', 'd2'] }]);
  assert.deepEqual(streamFiles(ctx).warnings, ctx.warnings);
  const info = lineInfo(ctx, 'L:shared:0');
  assert.equal(info.line.move, 'd1', 'the engine keeps the first record by order_key (D-M1-25)');
  assert.equal(info.line.attribution_consistent, false, 'id names move "shared", which is neither');
  assert.deepEqual(info.warnings, ctx.warnings);
  const d2 = moveLines(ctx, 'd2');
  assert.equal(d2.added[0].move, 'd2');
  assert.equal(d2.added[0].superseded_by_move, 'd1');
  // The engine now reports the repeat as snag kind 12 on the stream (D-M1-25).
  const dup = ctx.view.snags.filter((s) => s.kind === 12);
  assert.deepEqual(dup.map((s) => [s.code, s.spot, s.moves, s.kept]), [['duplicate_id', 'line:L:shared:0', ['d1', 'd2'], 'd1']]);
});

test('whole_content file: no line records, reported as such', () => {
  const repo = createRepo();
  const res = checkin(repo, 's', withIntent({
    id: 'w1',
    orderKey: '1',
    nodes: [{ id: 'p:root', kind: 'pool', root: true }, { id: A, kind: 'file' }],
    entries: [{ id: 'E:a', pool: 'p:root', node: A, name: 'blob.bin' }],
    attributes: [{ node: A, key: 'content', value: 'whole\n' }],
  }));
  assert.equal(res.ok, true, res.message);
  const ctx = openStreamView(repo, 's');
  const doc = fileLines(ctx, 'blob.bin');
  assert.equal(doc.kind, 'whole_content');
  assert.equal(doc.line_count, 0);
  assert.equal(streamFiles(ctx).files[0].kind, 'whole_content');
});

test('file_not_visible: entry switched off, line records untouched', () => {
  const repo = createRepo();
  const seeded = checkin(repo, 's', withIntent({
    id: 'k1',
    orderKey: '1',
    nodes: [{ id: 'p:root', kind: 'pool', root: true }, { id: 'n:k', kind: 'file' }],
    entries: [{ id: 'E:k', pool: 'p:root', node: 'n:k', name: 'k.txt' }],
    lines: [{ id: 'L:k1:0', node: 'n:k', bytes: 'keep\n', after: 'START', before: 'END' }],
  }));
  assert.equal(seeded.ok, true, seeded.message);
  const gone = checkin(repo, 's', withIntent({ id: 'k2', orderKey: '2', saw: ['k1'], entryOff: ['E:k'] }, { targets: [{ node: 'n:k' }] }));
  assert.equal(gone.ok, true, gone.message);
  const ctx = openStreamView(repo, 's');
  assert.deepEqual(streamFiles(ctx).files, []);
  const line = lineInfo(ctx, 'L:k1:0').line;
  assert.equal(line.status, 'inactive');
  assert.equal(line.inactive_reason, 'file_not_visible');
  assert.equal(line.path, 'k.txt');
  const k2 = streamMoves(ctx).moves.find((m) => m.id === 'k2');
  assert.deepEqual(k2.files.map((f) => [f.path, f.path_present, f.entries_removed]), [['k.txt', false, 1]]);
});

test('hand-written line ids are legal: attribution comes from the record, id fields are null', () => {
  const repo = makeOdbcRepo();
  const ctx = openStreamView(repo, 'dev');
  const doc = fileLines(ctx, 'src/db.c', { inactive: 'stream' });
  assert.equal(doc.path, 'src/db.c', 'the rename move 118 moved the entry');
  const first = doc.lines[0];
  assert.deepEqual([first.id, first.move, first.n, first.id_move, first.attribution_consistent], ['L4.0', O.seed4, null, null, null]);
  const byMove = Object.fromEntries(doc.lines.map((l) => [l.id, l.move]));
  assert.equal(byMove['L117.0'], O.m117);
  assert.equal(byMove['L118.0'], O.m118);
  assert.deepEqual(doc.inactive_lines.map((l) => [l.id, l.inactive_reason, l.replaced_by]), [['L4.1', 'switched_off', ['L118.0']]]);
  const moves = streamMoves(ctx).moves;
  const m118 = moves.find((m) => m.id === O.m118);
  assert.deepEqual(m118.files.map((f) => f.path), ['src/db.c']);
  assert.equal(m118.files[0].entries_added, 1);
  assert.equal(m118.files[0].entries_removed, 1);
});

test('resolution_dormant: a resolution whose input move is off keeps its lines inactive', () => {
  const repo = makeOdbcRepo();
  for (const script of [script121(), script122()]) {
    const res = checkin(repo, 'dev', script);
    assert.equal(res.ok, true, res.message);
  }
  const live = openStreamView(repo, 'dev');
  const m122 = streamMoves(live).moves.find((m) => m.id === O.m122);
  assert.deepEqual([m122.resolves, m122.resolution_active], [true, true]);
  assert.equal(lineInfo(live, 'L122.0').line.status, 'active');

  forkStream(repo, 'dev', 'dormant');
  pull(repo, 'dormant', O.m118);
  const dormant = openStreamView(repo, 'dormant');
  const line = lineInfo(dormant, 'L122.0').line;
  assert.equal(line.status, 'inactive');
  assert.equal(line.inactive_reason, 'resolution_dormant');
  const dm = streamMoves(dormant).moves.find((m) => m.id === O.m122);
  assert.deepEqual([dm.resolves, dm.resolution_active], [true, false]);
});

test('streamTree: fixture forks hang off main; pulls show as pulled_since_fork', () => {
  const repo = makeViewerRepo();
  const doc = streamTree(repo);
  assert.equal(doc.schema, 'kawa-viewer/tree/v1');
  assert.equal(doc.parent_rule, 'inferred_longest_prefix_v1');
  assert.equal(doc.focused_stream, null);
  assert.deepEqual(doc.forest, [
    { stream: 'main', children: [{ stream: 'early', children: [] }, { stream: 'side', children: [] }] },
  ]);
  const by = Object.fromEntries(doc.streams.map((s) => [s.stream, s]));
  assert.equal(by.main.parent, null);
  assert.equal(by.main.parent_inferred, false);
  assert.deepEqual(by.main.moves, ['seed', 'm2', 'm3']);
  assert.deepEqual(by.side.parent, 'main');
  assert.equal(by.side.parent_inferred, true);
  assert.equal(by.side.parent_ambiguous, false);
  assert.equal(by.side.match, 'exact');
  assert.equal(by.side.fork_point, 'm3');
  assert.deepEqual(by.side.shared_moves, ['seed', 'm2', 'm3']);
  assert.deepEqual(by.side.carried_moves, ['seed', 'm2', 'm3']);
  assert.deepEqual(by.side.moves, ['seed', 'm2']);
  assert.deepEqual(by.side.diverged_moves, []);
  assert.deepEqual(by.side.pulled_since_fork, ['m3']);
  assert.deepEqual(by.early.parent, 'main');
  assert.deepEqual(by.early.pulled_since_fork, ['m2', 'm3']);
  assert.deepEqual(doc.warnings, []);
  const ctx = openStreamView(repo, 'side');
  assert.equal(streamTree(ctx).focused_stream, 'side');
  assert.equal(toJson(streamTree(ctx).streams), toJson(doc.streams));
});

test('streamTree: multi-level forks and parent divergence after the fork point', () => {
  const doc = streamTree(makeForkTreeRepo());
  assert.deepEqual(doc.forest, [{ stream: 'trunk', children: [{ stream: 'mid', children: [{ stream: 'leaf', children: [] }] }] }]);
  const by = Object.fromEntries(doc.streams.map((s) => [s.stream, s]));
  assert.equal(by.trunk.parent, null);
  assert.deepEqual(by.trunk.moves, ['a', 'b', 'd']);
  assert.deepEqual([by.mid.parent, by.mid.fork_point, by.mid.shared_moves, by.mid.diverged_moves, by.mid.parent_diverged_moves],
    ['trunk', 'b', ['a', 'b'], ['c'], ['d']]);
  assert.deepEqual([by.leaf.parent, by.leaf.fork_point, by.leaf.shared_moves, by.leaf.diverged_moves],
    ['mid', 'c', ['a', 'b', 'c'], []]);
  assert.deepEqual(doc.warnings, []);
});

test('streamTree: ambiguous parent is flagged and then named in UTF-16 order', () => {
  const doc = streamTree(makeAmbiguousForkRepo());
  const gamma = doc.streams.find((s) => s.stream === 'gamma');
  assert.equal(gamma.parent, 'alpha');
  assert.equal(gamma.parent_inferred, true);
  assert.equal(gamma.parent_ambiguous, true);
  assert.deepEqual(gamma.infer_basis.tied_streams, ['alpha', 'beta']);
  assert.deepEqual(doc.warnings, [{
    code: 'parent_ambiguous',
    stream: 'gamma',
    parent: 'alpha',
    tied_streams: ['alpha', 'beta'],
    shared_moves: ['a', 'b'],
  }]);
  assert.deepEqual(doc.forest.map((n) => n.stream), ['alpha', 'beta']);
});

test('streamTree: deterministic, read-only, rejects a bad argument', () => {
  const repo = makeForkTreeRepo();
  const before = toJson({ scripts: repo.scripts, events: repo.repoEvents, seq: repo.seq });
  const first = toJson(streamTree(repo));
  assert.equal(toJson(streamTree(repo)), first);
  assert.equal(toJson({ scripts: repo.scripts, events: repo.repoEvents, seq: repo.seq }), before);
  assert.throws(() => streamTree({}), (err) => err.code === 'repo_invalid');
});
