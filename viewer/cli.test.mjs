/** CLI tests: argument parsing in-process, exit codes and output through a child process. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseArgs } from './cli.mjs';
import { makeViewerRepo } from './fixture.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cli = join(here, 'cli.mjs');

function withRepoFile(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'kawa-viewer-'));
  try {
    const repo = makeViewerRepo();
    const file = join(dir, 'repo.json');
    writeFileSync(file, JSON.stringify({ scripts: repo.scripts, streams: repo.streams, repoEvents: repo.repoEvents, seq: repo.seq, policy: repo.policy }));
    return fn(dir, file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const node = (args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

test('parseArgs: required options, unknown options, unknown command', () => {
  assert.deepEqual(parseArgs(['files', '--repo', 'r', '--stream', 's']), { command: 'files', pretty: false, repo: 'r', stream: 's' });
  assert.equal(parseArgs(['lines', '--repo', 'r', '--stream', 's', '--path', 'p', '--inactive', 'all', '--pretty']).pretty, true);
  assert.throws(() => parseArgs([]), /command must be one of/);
  assert.throws(() => parseArgs(['nope']), /command must be one of/);
  assert.throws(() => parseArgs(['files', '--repo', 'r']), /needs --stream/);
  assert.throws(() => parseArgs(['files', '--repo', 'r', '--stream', 's', '--bogus', 'x']), /unknown option --bogus/);
  assert.throws(() => parseArgs(['files', '--repo']), /needs a value/);
});

test('cli: JSON commands exit 0 and print canonical JSON', () => {
  withRepoFile((dir, file) => {
    const streams = node(['streams', '--repo', file]);
    assert.equal(streams.status, 0);
    assert.deepEqual(JSON.parse(streams.stdout).streams.map((s) => s.stream), ['early', 'main', 'side']);
    const lines = node(['lines', '--repo', file, '--stream', 'main', '--path', 'a.txt']);
    assert.equal(lines.status, 0);
    assert.equal(lines.stdout.split('\n').length, 2, 'one JSON line plus the trailing newline');
    assert.deepEqual(JSON.parse(lines.stdout).lines.map((l) => [l.id, l.move]), [['L:seed:0', 'seed'], ['L:m2:0', 'm2'], ['L:m2:1', 'm2']]);
    assert.equal(node(['lines', '--repo', file, '--stream', 'main', '--path', 'a.txt']).stdout, lines.stdout);
    assert.ok(node(['moves', '--repo', file, '--stream', 'main', '--pretty']).stdout.includes('\n  '));
    assert.equal(JSON.parse(node(['move', '--repo', file, '--stream', 'main', '--move', 'm2']).stdout).counts.added, 2);
    assert.equal(JSON.parse(node(['line', '--repo', file, '--stream', 'main', '--line', 'L:m2:0']).stdout).line.move, 'm2');
    assert.equal(JSON.parse(node(['files', '--repo', file, '--stream', 'main']).stdout).files.length, 1);
    const tree = node(['tree', '--repo', file]);
    assert.equal(tree.status, 0, tree.stderr);
    const doc = JSON.parse(tree.stdout);
    assert.equal(doc.schema, 'kawa-viewer/tree/v1');
    assert.equal(doc.focused_stream, null);
    assert.deepEqual(doc.forest[0].stream, 'main');
    const focused = JSON.parse(node(['tree', '--repo', file, '--stream', 'side']).stdout);
    assert.equal(focused.focused_stream, 'side');
    assert.equal(focused.forest[0].children.find((c) => c.stream === 'side').stream, 'side');
  });
});

test('cli: html writes the page and prints a receipt; repo file unchanged', () => {
  withRepoFile((dir, file) => {
    const before = readFileSync(file, 'utf8');
    const out = join(dir, 'page.html');
    const res = node(['html', '--repo', file, '--stream', 'main', '--out', out, '--title', 'T']);
    assert.equal(res.status, 0, res.stderr);
    const html = readFileSync(out, 'utf8');
    const receipt = JSON.parse(res.stdout);
    assert.deepEqual([receipt.schema, receipt.stream, receipt.out, receipt.bytes], ['kawa-viewer/receipt/v1', 'main', out, Buffer.byteLength(html)]);
    assert.deepEqual(receipt.streams, ['main']);
    assert.match(html, /<title>T<\/title>/);
    assert.match(html, /id="stream-tree"/);
    assert.equal(readFileSync(file, 'utf8'), before);
    const allOut = join(dir, 'all.html');
    const all = node(['html', '--repo', file, '--out', allOut]);
    assert.equal(all.status, 0, all.stderr);
    const allReceipt = JSON.parse(all.stdout);
    assert.equal(allReceipt.stream, null);
    assert.deepEqual(allReceipt.streams, ['early', 'main', 'side']);
    const allHtml = readFileSync(allOut, 'utf8');
    assert.match(allHtml, /id="stream:early"/);
    assert.match(allHtml, /id="stream:main"/);
  });
});

test('cli: exit 1 with JSON error for query errors, exit 2 for usage errors', () => {
  withRepoFile((dir, file) => {
    const bad = node(['files', '--repo', file, '--stream', 'nope']);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, '');
    assert.deepEqual(JSON.parse(bad.stderr), { error: { code: 'unknown_stream', message: 'no stream nope' } });
    const missing = node(['files', '--repo', join(dir, 'absent.json'), '--stream', 'main']);
    assert.equal(missing.status, 1);
    assert.equal(JSON.parse(missing.stderr).error.code, 'repo_unreadable');
    const usage = node(['files', '--repo', file]);
    assert.equal(usage.status, 2);
    assert.equal(JSON.parse(usage.stderr).error.code, 'usage');
  });
});
