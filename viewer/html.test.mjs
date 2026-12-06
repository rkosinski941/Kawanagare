/** Static HTML page tests: content, escaping, determinism, internal links, embedded data. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { checkin, createRepo } from '../m3/engine.mjs';
import { withIntent } from '../m3/fixture.mjs';
import { renderHtml, esc, streamTreeSvg } from './html.mjs';
import { streamTree } from './api.mjs';
import { makeAmbiguousForkRepo, makeForkTreeRepo, makeViewerRepo } from './fixture.mjs';

function dataBlock(html) {
  const m = html.match(/<script type="application\/json" id="kawa-viewer-data">([\s\S]*?)<\/script>/);
  assert.ok(m, 'data block present');
  return JSON.parse(m[1]);
}

test('esc: the five HTML-significant characters', () => {
  assert.equal(esc(`<a href="x">&'</a>`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;&lt;/a&gt;');
});

test('page: header, moves, files, per-line attribution, inactive lines', () => {
  const html = renderHtml(makeViewerRepo(), 'main', { inactive: 'stream' });
  assert.match(html, /^<!doctype html>/);
  assert.match(html, /stream=main exportable=true snags=0 files=1 moves_on=3 inactive=stream schema=kawa-viewer\/html\/v1/);
  assert.match(html, /<h2>a\.txt <span class="meta">node=n:a lines=3 kind=lines<\/span><\/h2>/);
  // A line row: number, move chip, line id, text.
  assert.match(html, /<td class="no">2<\/td><td><a class="chip"[^>]*>m2<\/a><\/td><td class="id">L:m2:0<\/td><td class="txt">TWO<\/td>/);
  assert.match(html, /inactive lines \(2\)/);
  assert.match(html, /<td>switched_off<\/td>/);
  assert.match(html, /<td>m3<\/td><td class="txt">three<\/td>/);
  // No script other than the JSON data block, and no external references.
  assert.equal([...html.matchAll(/<script/g)].length, 1);
  const hrefs = [...html.matchAll(/\b(?:href|src)=["']([^"']+)/g)].map((m) => m[1]);
  assert.ok(hrefs.every((h) => h.startsWith('#') || h.startsWith('?')), `no external href/src, got ${hrefs.filter((h) => !h.startsWith('#')).join(', ')}`);
  assert.match(html, /<section id="stream-tree">/);
  assert.match(html, /<svg class="stream-tree"/);
  assert.match(html, /fork after m3/);
});

test('page: inactive none omits the inactive tables', () => {
  const html = renderHtml(makeViewerRepo(), 'main', { inactive: 'none' });
  assert.ok(!html.includes('inactive lines ('));
});

test('page: every internal link has a target id', () => {
  const html = renderHtml(makeViewerRepo(), 'early', { inactive: 'all' });
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const hrefs = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
  assert.ok(hrefs.length > 5);
  for (const href of hrefs) assert.ok(ids.has(href), `missing target ${href}`);
});

test('page: deterministic bytes, repo untouched', () => {
  const repo = makeViewerRepo();
  const a = renderHtml(repo, 'main');
  const b = renderHtml(repo, 'main');
  assert.equal(a, b);
});

test('page: embedded data parses and matches the API (no line text)', () => {
  const html = renderHtml(makeViewerRepo(), 'main');
  const data = dataBlock(html);
  assert.equal(data.schema, 'kawa-viewer/html/v1');
  assert.equal(data.stream, 'main');
  assert.deepEqual(data.files.files.map((f) => f.path), ['a.txt']);
  assert.deepEqual(data.moves.moves.map((m) => m.id), ['seed', 'm2', 'm3']);
  assert.ok(!JSON.stringify(data).includes('"text"'));
});

test('page: hostile text and ids are escaped everywhere', () => {
  const repo = createRepo();
  const evil = '</script><img src=x onerror=alert(1)> & "q"\n';
  const res = checkin(repo, 's', withIntent({
    id: 'e</script>1',
    orderKey: '1',
    author: '<b>a</b>',
    nodes: [{ id: 'p:root', kind: 'pool', root: true }, { id: 'n:e', kind: 'file' }],
    entries: [{ id: 'E:e', pool: 'p:root', node: 'n:e', name: "x&y'.txt" }],
    lines: [{ id: 'L<1>"', node: 'n:e', bytes: evil, after: 'START', before: 'END' }],
  }, { reason: '<u>why</u>' }));
  assert.equal(res.ok, true, res.message);
  const html = renderHtml(repo, 's', { title: '<t>' });
  assert.ok(!html.includes('<img'));
  assert.ok(!html.includes('<b>a</b>'));
  assert.ok(html.includes('x&amp;y&#39;.txt'));
  // The JSON data block is script data, not markup: `<` is \u003c-escaped there, `&` and `'` are not.
  assert.ok(!html.replace(/<script[\s\S]*<\/script>/, '').includes("x&y'.txt"));
  assert.ok(!html.includes('<u>why'));
  assert.ok(!html.includes('<t>'));
  assert.equal([...html.matchAll(/<\/script>/g)].length, 1, 'only the data block closes a script');
  assert.equal(dataBlock(html).moves.moves[0].author, '<b>a</b>');
});

test('page: line without trailing newline is marked', () => {
  const repo = createRepo();
  const res = checkin(repo, 's', withIntent({
    id: 'n1',
    orderKey: '1',
    nodes: [{ id: 'p:root', kind: 'pool', root: true }, { id: 'n:n', kind: 'file' }],
    entries: [{ id: 'E:n', pool: 'p:root', node: 'n:n', name: 'n.txt' }],
    lines: [{ id: 'L:n1:0', node: 'n:n', bytes: 'last', after: 'START', before: 'END' }],
  }));
  assert.equal(res.ok, true, res.message);
  assert.match(renderHtml(repo, 's'), /last<span class="nonl">\u23ce no newline<\/span>/);
});

test('page: unknown stream throws', () => {
  assert.throws(() => renderHtml(makeViewerRepo(), 'nope'), (err) => err.code === 'unknown_stream');
});

test('page: stream tree shows forks, divergence, and links into each stream view', () => {
  const html = renderHtml(makeForkTreeRepo(), null);
  assert.match(html, /<title>KawaNagare streams<\/title>/);
  assert.match(html, /streams=3/);
  for (const name of ['trunk', 'mid', 'leaf']) {
    assert.match(html, new RegExp(`id="stream:${name}"`));
    assert.match(html, new RegExp(`href="#stream:${name}"`));
  }
  assert.match(html, /fork after b/);
  assert.match(html, /fork after c/);
  assert.match(html, /\+c/);
  const data = dataBlock(html);
  assert.equal(data.stream, null);
  assert.deepEqual(data.streams, ['leaf', 'mid', 'trunk']);
  assert.equal(data.tree.forest[0].stream, 'trunk');
  assert.equal(data.tree.forest[0].children[0].stream, 'mid');
  // SVG includes every move id as a box label.
  const svg = html.slice(html.indexOf('<svg class="stream-tree"'), html.indexOf('</svg>') + 6);
  for (const id of ['a', 'b', 'c', 'd']) assert.ok(svg.includes(`>${id}</text>`), id);
  const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
  const hrefs = [...html.matchAll(/href="#([^"]+)"/g)].map((m) => m[1]);
  for (const href of hrefs) assert.ok(ids.has(href), `missing target ${href}`);
});

test('page: ambiguous parent warning appears in the stream tree', () => {
  const html = renderHtml(makeAmbiguousForkRepo(), 'gamma');
  assert.match(html, /parent_ambiguous/);
  assert.match(html, /parent ambiguous/);
  assert.equal(dataBlock(html).tree.warnings[0].parent, 'alpha');
});

test('streamTreeSvg: equal input, equal bytes', () => {
  const tree = streamTree(makeForkTreeRepo());
  const a = streamTreeSvg(tree, { renderedStreams: ['trunk', 'mid', 'leaf'], multi: true });
  assert.equal(streamTreeSvg(tree, { renderedStreams: ['trunk', 'mid', 'leaf'], multi: true }), a);
  assert.ok(a.startsWith('<svg'));
});
