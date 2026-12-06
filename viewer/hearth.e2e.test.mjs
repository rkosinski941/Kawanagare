/**
 * End-to-end check against a real minted record (the Hearth history), read-only.
 *
 * Inputs (skipped when absent, so CI without the data stays green):
 *   KAWA_VIEWER_HEARTH_REPO   saved repo JSON   default /workspace/hearth-kawa-mint/out/repo.json
 *   KAWA_VIEWER_HEARTH_TREES  staged trees dir  default /workspace/hearth-sync/kawa
 *                             with v3.0.2, v3.0.3, v3.0.4 sub-directories
 * Stream hearth.v304.live holds moves hearth.v3.0.2.seed, hearth.v3.0.3, hearth.v3.0.4.
 *
 * Checks:
 *   1. The record file is not modified (sha256 before and after).
 *   2. Line texts of every file join to the staged v3.0.4 tree, byte for byte.
 *   3. Attribution against the staged trees, all files, all active lines:
 *      a line attributed to move M has its text in tree(M)'s version of that file, and
 *      is attributed to a move no earlier than the first tree that contains its text.
 *   4. Named spot checks on files first present in v3.0.3 and v3.0.4.
 *   5. The removed lines of v3.0.3 are inactive on the stream and sit in the older tree.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { fileLines, lineInfo, loadRepo, moveLines, openStreamView, streamFiles, streamMoves, streamTree, toJson } from './api.mjs';
import { splitLines } from '../m3/mint.mjs';

const REPO = process.env.KAWA_VIEWER_HEARTH_REPO || '/workspace/hearth-kawa-mint/out/repo.json';
const TREES = process.env.KAWA_VIEWER_HEARTH_TREES || '/workspace/hearth-sync/kawa';
const STREAM = 'hearth.v304.live';
const MOVES = ['hearth.v3.0.2.seed', 'hearth.v3.0.3', 'hearth.v3.0.4'];
const VERSIONS = ['v3.0.2', 'v3.0.3', 'v3.0.4'];
const have = existsSync(REPO) && VERSIONS.every((v) => existsSync(join(TREES, v)));
const skip = have ? false : `no Hearth record at ${REPO} or trees under ${TREES}`;

const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

function walk(dir, base = dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, base, out);
    else out.push(full.slice(base.length + 1).split('\\').join('/'));
  }
  return out;
}

/** version index -> Map(path -> Set of line texts) and Map(path -> full text). */
function loadTrees() {
  return VERSIONS.map((v) => {
    const root = join(TREES, v);
    const full = new Map();
    const sets = new Map();
    for (const rel of walk(root)) {
      const text = readFileSync(join(root, rel), 'utf8');
      full.set(rel, text);
      sets.set(rel, new Set(splitLines(text)));
    }
    return { full, sets };
  });
}

test('hearth e2e: record unchanged, final texts equal the staged v3.0.4 tree', { skip }, () => {
  const before = sha(REPO);
  const repo = loadRepo(REPO);
  const ctx = openStreamView(repo, STREAM);
  const files = streamFiles(ctx);
  assert.deepEqual(files.moves_on, MOVES);
  assert.equal(files.exportable, true);
  assert.equal(files.snag_count, 0);
  assert.deepEqual(files.warnings, []);
  assert.equal(files.files.length, 30);
  const trees = loadTrees();
  const last = trees[2].full;
  for (const f of files.files) {
    assert.equal(f.kind, 'lines', f.path);
    const doc = fileLines(ctx, f.path);
    assert.ok(last.has(f.path), `${f.path} is in the staged v3.0.4 tree`);
    assert.equal(doc.lines.map((l) => l.text).join(''), last.get(f.path), `${f.path} text`);
    assert.equal(doc.line_count, doc.lines.length);
    assert.deepEqual(doc.lines.map((l) => l.index), doc.lines.map((_, i) => i + 1));
    for (const line of doc.lines) {
      assert.equal(line.status, 'active');
      assert.equal(line.attribution_consistent, true, line.id);
      assert.ok(MOVES.includes(line.move), `${line.id} move ${line.move}`);
    }
  }
  assert.equal(sha(REPO), before, 'the record file was not modified');
});

test('hearth e2e: attribution of every active line agrees with the staged trees', { skip }, () => {
  const ctx = openStreamView(loadRepo(REPO), STREAM);
  const trees = loadTrees();
  const stats = Object.fromEntries(MOVES.map((m) => [m, 0]));
  for (const f of streamFiles(ctx).files) {
    for (const line of fileLines(ctx, f.path).lines) {
      const k = MOVES.indexOf(line.move);
      stats[line.move] += 1;
      const own = trees[k].sets.get(f.path);
      assert.ok(own && own.has(line.text), `${f.path}: ${line.id} text is in tree ${VERSIONS[k]}`);
      const first = trees.findIndex((t) => t.sets.get(f.path)?.has(line.text));
      assert.ok(k >= first, `${f.path}: ${line.id} is attributed to ${line.move} but its text is first in ${VERSIONS[first]}`);
    }
  }
  // The history is not trivial: every move owns active lines in the final text.
  for (const m of MOVES) assert.ok(stats[m] > 0, `${m} owns active lines`);
});

test('hearth e2e: named spot checks', { skip }, () => {
  const ctx = openStreamView(loadRepo(REPO), STREAM);
  const all = (p) => fileLines(ctx, p).lines;
  // Files that first appear in v3.0.3 / v3.0.4: every line belongs to that move.
  assert.ok(all('tests/test_v303.py').every((l) => l.move === 'hearth.v3.0.3'));
  for (const p of ['tests/test_v304.py', 'hearth/grokcli.py']) {
    assert.ok(all(p).length > 0);
    assert.ok(all(p).every((l) => l.move === 'hearth.v3.0.4'), p);
  }
  assert.equal(all('tests/test_v303.py')[0].id, 'L:hearth.v3.0.3:0');
  // README.md line 1 is in every tree and was never touched: seed.
  const readme = all('README.md');
  assert.equal(readme[0].text, '# Hearth\n');
  assert.equal(readme[0].move, 'hearth.v3.0.2.seed');
  assert.equal(readme[0].id, 'L:hearth.v3.0.2.seed:0');
  // A README line that is new in v3.0.4 (text absent from the v3.0.3 and v3.0.2 README).
  const trees = loadTrees();
  const novel304 = readme.filter((l) => !trees[1].sets.get('README.md').has(l.text));
  assert.ok(novel304.length > 0, 'README.md gained lines in v3.0.4');
  assert.ok(novel304.every((l) => l.move === 'hearth.v3.0.4'));
  // A README line new in v3.0.3 (absent from v3.0.2, present in v3.0.3) is kept by v3.0.4 when still present.
  const novel303 = readme.filter((l) => !trees[0].sets.get('README.md').has(l.text) && trees[1].sets.get('README.md').has(l.text));
  for (const l of novel303) assert.equal(l.move, 'hearth.v3.0.3', l.id);
  // lineInfo agrees with fileLines.
  const probe = readme[readme.length - 1];
  assert.deepEqual(lineInfo(ctx, probe.id).line, probe);
});

test('hearth e2e: moves, footprints, removed lines', { skip }, () => {
  const repo = loadRepo(REPO);
  const ctx = openStreamView(repo, STREAM);
  const doc = streamMoves(ctx);
  assert.deepEqual(doc.moves.map((m) => m.id), MOVES);
  assert.ok(doc.moves_not_on_stream.length >= 1, 'as-built moves are in the repo but not on this stream');
  for (const m of doc.moves) {
    assert.equal(m.totals.lines_added, repo.scripts[m.id].lines.length, m.id);
    assert.equal(m.totals.lines_removed, repo.scripts[m.id].off.length, m.id);
    assert.equal(m.totals.lines_added_active + m.totals.lines_added_inactive, m.totals.lines_added);
  }
  const v303 = doc.moves[1];
  assert.deepEqual(v303.files.find((f) => f.path === 'tests/test_v303.py').node_created, true);
  const v304 = doc.moves[2];
  assert.deepEqual(
    v304.files.filter((f) => f.node_created && f.node_kind === 'file').map((f) => f.path).sort(),
    ['hearth/grokcli.py', 'tests/test_v304.py'],
  );

  // v3.0.3 removed lines: all inactive here, switched off, and present in the v3.0.2 tree.
  const trees = loadTrees();
  const mv = moveLines(ctx, 'hearth.v3.0.3');
  assert.equal(mv.removed.length, repo.scripts['hearth.v3.0.3'].off.length);
  for (const r of mv.removed) {
    assert.equal(r.known, true);
    assert.equal(r.status, 'inactive', r.id);
    assert.equal(r.inactive_reason, 'switched_off');
    assert.equal(r.move, 'hearth.v3.0.2.seed');
    assert.ok(trees[0].sets.get(r.path).has(r.text), `${r.id} text in v3.0.2 ${r.path}`);
  }
  // Added lines of v3.0.3 that are active equal what the file views report for that move.
  const activeViaFiles = streamFiles(ctx).files
    .flatMap((f) => fileLines(ctx, f.path).lines)
    .filter((l) => l.move === 'hearth.v3.0.3').length;
  assert.equal(mv.added.filter((l) => l.status === 'active').length, activeViaFiles);
  assert.equal(v303.totals.lines_added_active, activeViaFiles);
});

test('hearth e2e: other streams answer from the same record; output is deterministic', { skip }, () => {
  const repo = loadRepo(REPO);
  const first = toJson(streamMoves(openStreamView(repo, STREAM)));
  assert.equal(toJson(streamMoves(openStreamView(repo, STREAM))), first);
  // The as-built sibling stream shares the record; the live stream is unaffected by it.
  const asbuilt = openStreamView(repo, 'hearth.v304.asbuilt');
  assert.equal(streamFiles(asbuilt).files.length, 30);
  const sibling = streamFiles(openStreamView(repo, STREAM)).files.length;
  assert.equal(sibling, 30, 'the live stream still shows 30 files after the as-built check-ins');
});

test('hearth e2e: stream tree forks live and asbuilt off hearth after v3.0.3', { skip }, () => {
  const repo = loadRepo(REPO);
  const doc = streamTree(repo);
  assert.equal(doc.warnings.length, 0);
  assert.deepEqual(doc.forest, [{
    stream: 'hearth',
    children: [
      { stream: 'hearth.v304.asbuilt', children: [] },
      { stream: 'hearth.v304.live', children: [] },
    ],
  }]);
  const by = Object.fromEntries(doc.streams.map((s) => [s.stream, s]));
  assert.equal(by.hearth.parent, null);
  assert.equal(by.hearth.parent_inferred, false);
  assert.deepEqual(by.hearth.moves, ['hearth.v3.0.2.seed', 'hearth.v3.0.3']);
  for (const name of ['hearth.v304.live', 'hearth.v304.asbuilt']) {
    assert.equal(by[name].parent, 'hearth');
    assert.equal(by[name].parent_inferred, true);
    assert.equal(by[name].parent_ambiguous, false);
    assert.equal(by[name].match, 'exact');
    assert.equal(by[name].fork_point, 'hearth.v3.0.3');
    assert.deepEqual(by[name].shared_moves, ['hearth.v3.0.2.seed', 'hearth.v3.0.3']);
    assert.deepEqual(by[name].parent_diverged_moves, []);
  }
  assert.deepEqual(by['hearth.v304.live'].diverged_moves, ['hearth.v3.0.4']);
  assert.deepEqual(by['hearth.v304.asbuilt'].diverged_moves, ['hearth.v3.0.4.asbuilt', 'hearth.v3.0.4.streaming-json']);
  assert.equal(toJson(streamTree(openStreamView(repo, STREAM)).forest), toJson(doc.forest));
});
