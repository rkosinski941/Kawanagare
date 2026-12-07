/**
 * Engine gaps found by the bot arena and edit fuzzer at main 471b14f (G1-G5), and the rules that
 * close them: D-M1-25 (snag kind 12 `duplicate_id`, per-stream index, canonical index order),
 * D-M1-26 (unknown switch-off follows the D-M1-24 kind 4 rule), D-M1-27 (anchor cycle inside one
 * move is refused). All three are proposed.
 *
 * Ids: AR-<finding hash> is the repro of one minimized arena finding, rebuilt here from synthetic
 * records (no arena code, no recorded data). DUP-*, OFF-*, CYC-* are the edges of each rule.
 *
 * | id          | arena finding                                          | gap |
 * |-------------|--------------------------------------------------------|-----|
 * | AR-f3d964df | duplicate_id_snag:entry:other_move                     | G1  |
 * | AR-95bef2bc | duplicate_id_snag:line:other_move                      | G2  |
 * | AR-1d5ed696 | stream_isolation:snagsfiles (line id reused, new file) | G3  |
 * | AR-c2c42947 | stream_isolation:snagsfiles (plus a colliding name)    | G3  |
 * | AR-88ab9ac4 | replay_deterministic:reversed_key_order (entry id)     | G4  |
 * | AR-f5613fc1 | replay_deterministic:reversed_key_order (line id)      | G4  |
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  carry, checkin, createRepo, exportStream, forkStream, inspect, landEvent, pull, replayRepo, restore, saveScript, snagKey,
} from './engine.mjs';
import { START, END } from './weave.mjs';
import { withIntent } from './fixture.mjs';
import { indexScripts } from './model.mjs';
import { mintScript } from './mint.mjs';

const A = 'n:a';
const B = 'n:b';
const A_TEXT = 'alpha 0\nalpha 1\n';
const B_TEXT = 'bravo 0\nbravo 1\nbravo 2\n';

/** Seed on `base` (files a.txt and b.txt), then forks `agent-0` and `agent-3` from it. */
function arenaRepo() {
  const repo = createRepo();
  const a = mintScript(A, [], A_TEXT, 'seed');
  const b = mintScript(B, [], B_TEXT, 'seed');
  // mint numbers lines per call; give b's lines their own ids so the seed has no repeat.
  const bLines = b.lines.map((line, n) => ({ ...line, id: `L:seed:${10 + n}`, after: n ? `L:seed:${9 + n}` : START }));
  const res = checkin(repo, 'base', withIntent({
    id: 'seed',
    orderKey: '1',
    nodes: [{ id: 'p:root', kind: 'pool', root: true }, { id: A, kind: 'file' }, { id: B, kind: 'file' }],
    entries: [
      { id: 'E:a.txt', pool: 'p:root', node: A, name: 'a.txt' },
      { id: 'E:b.txt', pool: 'p:root', node: B, name: 'b.txt' },
    ],
    lines: [...a.lines, ...bLines],
  }));
  assert.equal(res.ok, true, res.message);
  forkStream(repo, 'base', 'agent-0');
  forkStream(repo, 'base', 'agent-3');
  return repo;
}

/** What a stream shows: path -> bytes, snag keys, exportable. */
function shows(repo, stream) {
  const view = inspect(repo, stream);
  const files = {};
  for (const file of view.files) files[file.path] = file.bytes;
  return { files, snags: view.snags.map(snagKey).sort(), exportable: view.exportable };
}

const kind12 = (view) => view.snags.filter((snag) => snag.kind === 12);

/** The move a fuzzer made: a new file whose entry or first line reuses a seed id. */
function fuzzMove(id, orderKey, { entryId = `E:${id}`, lineId = null, name = `fz-${id}.txt`, node = `n:${id}` } = {}) {
  const m = mintScript(node, [], `fuzz ${id} entry\n`, id);
  const lines = m.lines.map((line) => (lineId ? { ...line, id: lineId } : line));
  return withIntent({
    id,
    orderKey,
    nodes: [{ id: node, kind: 'file' }],
    entries: [{ id: entryId, pool: 'p:root', node, name }],
    lines,
  });
}

// ---------------------------------------------------------------- G1, G2: kind 12 duplicate_id

test('AR-f3d964df a move that reuses another move\'s entry id raises kind 12; the earlier file stays (G1)', () => {
  const repo = arenaRepo();
  const res = checkin(repo, 'agent-3', fuzzMove('r3.a3', '33', { entryId: 'E:b.txt' }));
  assert.equal(res.ok, true, res.message);
  const view = inspect(repo, 'agent-3');
  const dup = kind12(view);
  assert.equal(dup.length, 1);
  assert.equal(dup[0].code, 'duplicate_id');
  assert.equal(dup[0].spot, 'entry:E:b.txt');
  assert.equal(dup[0].record, 'entry');
  assert.deepEqual(dup[0].moves, ['r3.a3', 'seed']);
  assert.deepEqual(dup[0].sides, [{ move: 'seed', count: 1 }, { move: 'r3.a3', count: 1 }]);
  assert.equal(dup[0].kept, 'seed');
  assert.equal(dup[0].path, 'b.txt');
  assert.deepEqual(res.snags.map(snagKey), view.snags.map(snagKey), 'check-in reports the snag');
  const paths = view.files.map((file) => file.path).sort();
  assert.deepEqual(paths, ['a.txt', 'b.txt'], 'b.txt no longer vanishes; the repeated entry is not shown');
  assert.equal(view.files.find((file) => file.path === 'b.txt').bytes, B_TEXT);
  assert.equal(exportStream(repo, 'agent-3').ok, false, 'a snag holds export');
});

test('AR-95bef2bc a move that reuses another move\'s line id raises kind 12; the earlier text stays put (G2)', () => {
  const repo = arenaRepo();
  const res = checkin(repo, 'agent-3', fuzzMove('r3.a3', '33', { lineId: 'L:seed:11' }));
  assert.equal(res.ok, true, res.message);
  const view = inspect(repo, 'agent-3');
  const dup = kind12(view);
  assert.equal(dup.length, 1);
  assert.equal(dup[0].spot, 'line:L:seed:11');
  assert.equal(dup[0].record, 'line');
  assert.deepEqual(dup[0].moves, ['r3.a3', 'seed']);
  assert.equal(dup[0].kept, 'seed');
  assert.equal(dup[0].node, B);
  assert.equal(dup[0].path, 'b.txt');
  assert.equal(view.files.find((file) => file.path === 'b.txt').bytes, B_TEXT, 'the seed line does not move to the new file');
  assert.equal(view.files.find((file) => file.path === 'fz-r3.a3.txt').bytes, '');
  assert.equal(view.exportable, false);
});

test('DUP-1 the kept record is the first by order_key, then move id, whatever the check-in order', () => {
  const repo = arenaRepo();
  assert.equal(checkin(repo, 'agent-3', fuzzMove('late', '50', { lineId: 'L:shared:0', node: 'n:late' })).ok, true);
  assert.equal(checkin(repo, 'agent-3', fuzzMove('early', '40', { lineId: 'L:shared:0', node: 'n:early' })).ok, true);
  const view = inspect(repo, 'agent-3');
  const dup = kind12(view);
  assert.equal(dup.length, 1);
  assert.equal(dup[0].kept, 'early');
  assert.deepEqual(dup[0].sides.map((side) => side.move), ['early', 'late']);
  assert.equal(view.files.find((file) => file.path === 'fz-early.txt').bytes, 'fuzz early entry\n');
  assert.equal(view.files.find((file) => file.path === 'fz-late.txt').bytes, '');
});

test('DUP-2 pulling the repeating move clears kind 12 and restores the view; restoring it brings the snag back tagged 11', () => {
  const repo = arenaRepo();
  const before = shows(repo, 'agent-3');
  assert.equal(checkin(repo, 'agent-3', fuzzMove('r3.a3', '33', { entryId: 'E:b.txt' })).ok, true);
  assert.equal(kind12(inspect(repo, 'agent-3')).length, 1);
  assert.equal(pull(repo, 'agent-3', 'r3.a3').ok, true);
  assert.deepEqual(shows(repo, 'agent-3'), before);
  assert.equal(restore(repo, 'agent-3', 'r3.a3').ok, true);
  const dup = kind12(inspect(repo, 'agent-3'));
  assert.equal(dup.length, 1);
  assert.equal(dup[0].tag11, true);
  assert.equal(dup[0].exposedByKind, 'restore');
});

test('DUP-3 a repeat whose other maker is on another stream raises nothing here until a carry brings both together', () => {
  const repo = arenaRepo();
  assert.equal(checkin(repo, 'agent-0', fuzzMove('r1.a0', '10', { lineId: 'L:x:0', node: 'n:x0' })).ok, true);
  assert.equal(checkin(repo, 'agent-3', fuzzMove('r1.a3', '13', { lineId: 'L:x:0', node: 'n:x3' })).ok, true);
  assert.equal(kind12(inspect(repo, 'agent-0')).length, 0, 'agent-0 holds one maker only');
  assert.equal(kind12(inspect(repo, 'agent-3')).length, 0, 'agent-3 holds one maker only');
  assert.equal(inspect(repo, 'agent-3').files.find((file) => file.path === 'fz-r1.a3.txt').bytes, 'fuzz r1.a3 entry\n',
    'each stream shows its own record, not the other stream\'s');
  const res = carry(repo, 'agent-3', 'r1.a0');
  assert.equal(res.ok, true, res.message);
  const dup = kind12(inspect(repo, 'agent-3'));
  assert.equal(dup.length, 1);
  assert.deepEqual(dup[0].moves, ['r1.a0', 'r1.a3']);
  assert.equal(dup[0].kept, 'r1.a0');
  assert.equal(dup[0].tag11, true, 'the carry exposed it');
  assert.equal(dup[0].exposedByKind, 'carry');
});

test('DUP-4 one id twice inside one move is refused at check-in: lines, entries, attributes, nodes', () => {
  const cases = [
    ['line', { lines: [
      { id: 'L:d:0', node: A, bytes: 'x\n', after: 'L:seed:1', before: END },
      { id: 'L:d:0', node: A, bytes: 'y\n', after: 'L:seed:1', before: END },
    ] }, 'L:d:0'],
    ['entry', { nodes: [{ id: 'n:d1', kind: 'file' }, { id: 'n:d2', kind: 'file' }], entries: [
      { id: 'E:d', pool: 'p:root', node: 'n:d1', name: 'd1.txt' },
      { id: 'E:d', pool: 'p:root', node: 'n:d2', name: 'd2.txt' },
    ] }, 'E:d'],
    ['attribute', { attributes: [
      { id: 'At:d', node: A, key: 'mode', value: '644' },
      { id: 'At:d', node: B, key: 'mode', value: '755' },
    ] }, 'At:d'],
    ['node', { nodes: [{ id: 'n:d', kind: 'file' }, { id: 'n:d', kind: 'pool' }], entries: [
      { id: 'E:d', pool: 'p:root', node: 'n:d', name: 'd.txt' },
    ] }, 'n:d'],
  ];
  for (const [record, body, id] of cases) {
    const repo = arenaRepo();
    const res = checkin(repo, 'agent-3', withIntent({ id: 'dup', orderKey: '30', ...body }, { targets: [{ node: A }] }));
    assert.equal(res.ok, false, record);
    assert.equal(res.refused, true, record);
    assert.deepEqual(res.reasons, [{ code: 'duplicate_id', record, id }], record);
    assert.equal(repo.scripts.dup, undefined, `${record}: nothing recorded`);
  }
});

test('DUP-5 a repeat inside one move that arrives without check-in (saved script) is still kind 12 with one side', () => {
  const repo = arenaRepo();
  saveScript(repo, withIntent({
    id: 'synced',
    orderKey: '30',
    lines: [
      { id: 'L:s:0', node: A, bytes: 'x\n', after: 'L:seed:1', before: END },
      { id: 'L:s:0', node: A, bytes: 'y\n', after: 'L:seed:1', before: END },
    ],
  }));
  landEvent(repo, 'agent-3', { kind: 'checkin', move: 'synced', site: 'lap' });
  const dup = kind12(inspect(repo, 'agent-3'));
  assert.equal(dup.length, 1);
  assert.deepEqual(dup[0].moves, ['synced']);
  assert.deepEqual(dup[0].sides, [{ move: 'synced', count: 2 }]);
  assert.equal(dup[0].kept, 'synced');
});

// ---------------------------------------------------------------- G3: stream isolation

for (const [id, label, extra] of [
  ['AR-1d5ed696', 'a reused seed line id in a new file', {}],
  ['AR-c2c42947', 'a reused seed line id in a new file whose name collides with b.txt (arena: NFD; here: case)', { name: 'B.TXT' }],
]) {
  test(`${id} a move on one stream does not change what other streams show: ${label} (G3)`, () => {
    const repo = arenaRepo();
    const others = ['base', 'agent-0'];
    const before = Object.fromEntries(others.map((name) => [name, shows(repo, name)]));
    const res = checkin(repo, 'agent-3', fuzzMove('r4.a3', '43', { lineId: 'L:seed:11', ...extra }));
    assert.equal(res.ok, true, res.message);
    for (const name of others) assert.deepEqual(shows(repo, name), before[name], `${name} is unchanged`);
    for (const name of others) {
      assert.equal(inspect(repo, name).snags.some((snag) => snag.kind === 4), false, `${name}: no kind 4 from a move it does not hold`);
    }
    const view = inspect(repo, 'agent-3');
    assert.deepEqual(kind12(view).map((snag) => snag.spot), ['line:L:seed:11']);
    if (extra.name) assert.ok(view.snags.some((snag) => snag.kind === 7 && snag.code === 'duplicate_name'));
  });
}

test('ISO-1 the per-stream index: records of on-moves win; others fill only ids no on-move defines', () => {
  const repo = arenaRepo();
  assert.equal(checkin(repo, 'agent-3', fuzzMove('r4.a3', '43', { lineId: 'L:seed:11' })).ok, true);
  const onBase = indexScripts(repo.scripts, ['seed']);
  assert.equal(onBase.lines['L:seed:11'].addedBy, 'seed');
  assert.deepEqual(onBase.duplicates, [], 'r4.a3 is not on base, so base has no repeat');
  assert.equal(onBase.nodes['n:r4.a3'].addedBy, 'r4.a3', 'an id only an off-move defines is still known (kind 4 needs it)');
  const onAgent = indexScripts(repo.scripts, ['seed', 'r4.a3']);
  assert.deepEqual(onAgent.duplicates, [{ record: 'line', id: 'L:seed:11', makers: ['seed', 'r4.a3'] }]);
});

test('ISO-2 each stream finds its own root pool: a second seed on another stream does not take over (G3)', () => {
  const repo = createRepo();
  const seed = (stream, id, orderKey, root, name) => {
    const m = mintScript(`n:${id}`, [], `${id}\n`, id);
    const res = checkin(repo, stream, withIntent({
      id,
      orderKey,
      nodes: [{ id: root, kind: 'pool', root: true }, { id: `n:${id}`, kind: 'file' }],
      entries: [{ id: `E:${id}`, pool: root, node: `n:${id}`, name }],
      lines: m.lines,
    }));
    assert.equal(res.ok, true, res.message);
  };
  seed('x', 'seed.x', '5', 'p:root.x', 'x.txt');
  const before = shows(repo, 'x');
  seed('y', 'seed.y', '1', 'p:root.y', 'y.txt');
  assert.deepEqual(shows(repo, 'x'), before);
  assert.deepEqual(Object.keys(shows(repo, 'x').files), ['x.txt']);
  assert.deepEqual(Object.keys(shows(repo, 'y').files), ['y.txt']);
});

// ---------------------------------------------------------------- G4: replay key order

function reversedKeys(obj) {
  const out = {};
  for (const key of Object.keys(obj).reverse()) out[key] = obj[key];
  return out;
}

for (const [id, label, move] of [
  ['AR-88ab9ac4', 'entry id reused', () => fuzzMove('r3.a3', '33', { entryId: 'E:b.txt' })],
  ['AR-f5613fc1', 'line id reused', () => fuzzMove('r4.a3', '43', { lineId: 'L:seed:11' })],
]) {
  test(`${id} replayRepo of the saved record gives the same views in any key order: ${label} (G4)`, () => {
    const repo = arenaRepo();
    assert.equal(checkin(repo, 'agent-3', move()).ok, true);
    // A second, later repeat of the same id on agent-0, so two duplicates of one id exist repo-wide.
    const second = move();
    second.id = 'r5.a0';
    second.orderKey = '50';
    second.nodes = [{ id: 'n:r5.a0', kind: 'file' }];
    second.entries = second.entries.map((entry) => ({ ...entry, id: entry.id === 'E:b.txt' ? 'E:b.txt' : 'E:r5.a0', node: 'n:r5.a0', name: 'fz-r5.a0.txt' }));
    second.lines = second.lines.map((line) => ({ ...line, node: 'n:r5.a0' }));
    assert.equal(checkin(repo, 'agent-0', second).ok, true);
    const saved = JSON.parse(JSON.stringify({ scripts: repo.scripts, streams: repo.streams, repoEvents: repo.repoEvents, seq: repo.seq }));
    const asSaved = replayRepo(JSON.parse(JSON.stringify(saved)));
    const flipped = replayRepo({
      scripts: reversedKeys(JSON.parse(JSON.stringify(saved.scripts))),
      streams: reversedKeys(JSON.parse(JSON.stringify(saved.streams))),
      repoEvents: saved.repoEvents.slice(),
      seq: saved.seq,
    });
    for (const name of Object.keys(repo.streams)) {
      const live = shows(repo, name);
      assert.deepEqual(shows(asSaved, name), live, `${name}: replay`);
      assert.deepEqual(shows(flipped, name), live, `${name}: replay with reversed key order`);
      assert.deepEqual(inspect(flipped, name).snags, inspect(repo, name).snags, `${name}: snag reports equal`);
    }
    assert.deepEqual(shows(repo, 'base'), shows(arenaRepo(), 'base'), 'base never holds a repeat');
  });
}

test('ORD-1 indexScripts does not depend on the key order of scripts', () => {
  const repo = arenaRepo();
  assert.equal(checkin(repo, 'agent-3', fuzzMove('r3.a3', '33', { lineId: 'L:seed:11', entryId: 'E:b.txt' })).ok, true);
  const plain = indexScripts(repo.scripts);
  const flipped = indexScripts(reversedKeys(repo.scripts));
  assert.deepEqual(flipped, plain);
  assert.deepEqual(Object.keys(flipped.lines), Object.keys(plain.lines));
});

// ---------------------------------------------------------------- G5: unknown switch-off, anchor cycles

function offMove(id, orderKey, off) {
  return withIntent({ id, orderKey, off }, { targets: [{ node: A }] });
}

test('OFF-1 a switch-off of a hand-written id that is in no script is kind 4 with need null (D-M1-26)', () => {
  const repo = arenaRepo();
  const res = checkin(repo, 'agent-3', offMove('o1', '30', ['NOPE']));
  assert.equal(res.ok, true, res.message);
  const k4 = inspect(repo, 'agent-3').snags.filter((snag) => snag.kind === 4);
  assert.equal(k4.length, 1);
  assert.equal(k4[0].spot, 'NOPE');
  assert.equal(k4[0].need, null);
  assert.deepEqual(k4[0].moves, ['o1']);
  assert.deepEqual(k4[0].lines, ['NOPE']);
});

test('OFF-2 a switch-off of a mint-v1 id whose named move is waiting is a waiting notice, not kind 4 (D-M1-26)', () => {
  const repo = arenaRepo();
  landEvent(repo, 'agent-3', { kind: 'checkin', move: 'move.117', site: 'desk' });
  assert.equal(checkin(repo, 'agent-3', offMove('o2', '30', ['L:move.117:0'])).ok, true);
  const view = inspect(repo, 'agent-3');
  assert.equal(view.snags.some((snag) => snag.kind === 4), false);
  assert.ok(view.notices.some((notice) => notice.kind === 'waiting' && notice.move === 'move.117'));
  assert.equal(view.exportable, false);
});

test('OFF-3 a switch-off of a mint-v1 id whose named move is not waiting is kind 4 (D-M1-26)', () => {
  const repo = arenaRepo();
  assert.equal(checkin(repo, 'agent-3', offMove('o3', '30', ['L:nope.r1:1'])).ok, true);
  const k4 = inspect(repo, 'agent-3').snags.filter((snag) => snag.kind === 4);
  assert.deepEqual(k4.map((snag) => [snag.spot, snag.need]), [['L:nope.r1:1', null]]);
});

test('OFF-4 control: a switch-off of a known line whose maker is off keeps the existing kind 4 with need set', () => {
  const repo = arenaRepo();
  assert.equal(checkin(repo, 'agent-0', fuzzMove('r1.a0', '10')).ok, true);
  assert.equal(checkin(repo, 'agent-3', offMove('o4', '30', ['L:r1.a0:0'])).ok, true);
  const k4 = inspect(repo, 'agent-3').snags.filter((snag) => snag.kind === 4);
  assert.deepEqual(k4.map((snag) => [snag.spot, snag.need]), [['L:r1.a0:0', 'r1.a0']]);
});

test('CYC-1 a line anchored on itself is refused at check-in: anchor_cycle (D-M1-27)', () => {
  for (const side of ['after', 'before', 'replaces']) {
    const repo = arenaRepo();
    const line = { id: 'L:c:0', node: A, bytes: 'x\n', after: 'L:seed:0', before: 'L:seed:1' };
    line[side] = 'L:c:0';
    const res = checkin(repo, 'agent-3', withIntent({ id: 'c', orderKey: '30', lines: [line] }));
    assert.equal(res.ok, false, side);
    assert.deepEqual(res.reasons, [{ code: 'anchor_cycle', line: 'L:c:0' }], side);
    assert.equal(repo.scripts.c, undefined, side);
  }
});

test('CYC-2 two lines of one move that order themselves in a loop are refused, each named once (D-M1-27)', () => {
  const repo = arenaRepo();
  const res = checkin(repo, 'agent-3', withIntent({
    id: 'c2',
    orderKey: '30',
    lines: [
      { id: 'L:c2:0', node: A, bytes: 'x\n', after: 'L:c2:1', before: END },
      { id: 'L:c2:1', node: A, bytes: 'y\n', after: 'L:c2:0', before: END },
    ],
  }));
  assert.equal(res.ok, false);
  assert.deepEqual(res.reasons, [{ code: 'anchor_cycle', line: 'L:c2:0' }, { code: 'anchor_cycle', line: 'L:c2:1' }]);
});

test('CYC-3 control: an after/before chain inside one move that agrees with itself is not a cycle', () => {
  const repo = arenaRepo();
  const res = checkin(repo, 'agent-3', withIntent({
    id: 'c3',
    orderKey: '30',
    lines: [
      { id: 'L:c3:0', node: A, bytes: 'x\n', after: 'L:seed:1', before: 'L:c3:1' },
      { id: 'L:c3:1', node: A, bytes: 'y\n', after: 'L:c3:0', before: END },
    ],
  }));
  assert.equal(res.ok, true, res.message);
  assert.equal(inspect(repo, 'agent-3').files.find((file) => file.path === 'a.txt').bytes, `${A_TEXT}x\ny\n`);
});
