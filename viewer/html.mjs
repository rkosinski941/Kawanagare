/**
 * Static read-only HTML page for one stream or every stream, rendered from the query API.
 *
 * One self-contained file: inline CSS, no script besides a JSON data block, no network, no
 * timestamps, so equal input gives equal bytes. Sections: stream tree (SVG plus a nested
 * list), file tree (nav), move list with per-file counts, one line table per file, and
 * per file a collapsed table of inactive lines. The data block holds file, move and tree
 * summaries (no line text) for bots.
 */
import { cmpCodeUnit } from '../m3/model.mjs';
import { fileLines, openStreamView, streamFiles, streamMoves, streamTree, toJson } from './api.mjs';

export const HTML_SCHEMA = 'kawa-viewer/html/v1';

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ESC[ch]);
}

/** Visible form of a line's text: no trailing newline, tabs kept, CR marked. */
function shown(text) {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const marked = body.replace(/\r$/, '\u240d');
  return text.endsWith('\n') ? esc(marked) : `${esc(marked)}<span class="nonl">\u23ce no newline</span>`;
}

const frag = (prefix, id) => `${prefix}:${encodeURIComponent(id)}`;
const anchorId = (prefix, id) => esc(frag(prefix, id));

const CSS = `
:root{color-scheme:light dark;font:14px/1.4 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
body{margin:0;display:grid;grid-template-columns:18rem 1fr;min-height:100vh}
nav{position:sticky;top:0;align-self:start;height:100vh;overflow:auto;padding:1rem;border-right:1px solid #8884;box-sizing:border-box}
main{padding:1rem 1.5rem;min-width:0}
h1{font-size:1.2rem;margin:.2rem 0}h2{font-size:1.05rem;margin:2rem 0 .5rem;border-bottom:1px solid #8886}
table{border-collapse:collapse;width:100%}td,th{padding:0 .5rem;text-align:left;vertical-align:top}
th{border-bottom:1px solid #8886;font-weight:600}
td.no{color:#888;text-align:right;user-select:none;width:3rem}
td.id{color:#888;white-space:nowrap}
td.txt{white-space:pre-wrap;overflow-wrap:anywhere;width:100%}
tr.inactive td.txt{text-decoration:line-through;opacity:.7}
.chip{display:inline-block;padding:0 .4rem;border-radius:.6rem;white-space:nowrap;color:#111;text-decoration:none}
.nonl{color:#a60;margin-left:.5rem;font-size:.85em}
ul.tree,ul.tree ul{list-style:none;margin:0;padding-left:1rem}ul.tree{padding-left:0}
.meta{color:#888}.warn{color:#b30}
section.file{content-visibility:auto;contain-intrinsic-size:auto 600px}
details>summary{cursor:pointer}
.num{text-align:right}
section.stream-wrap{margin-bottom:3rem}
svg.stream-tree{display:block;max-width:100%;height:auto;margin:.5rem 0 1rem}
ul.stream-tree,ul.stream-tree ul{list-style:none;margin:0;padding-left:1.1rem;border-left:1px solid #8886}
ul.stream-tree{padding-left:0;border-left:0}
ul.stream-tree li{margin:.35rem 0}
ul.stream-tree .fork{color:#888;margin-right:.4rem}
svg.stream-tree .label{font:12px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
svg.stream-tree .box{font:11px/1 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
svg.stream-tree a{color:#111;text-decoration:none}
`;

function chip(hueOf, move, extra = '', href) {
  const hue = hueOf(move);
  const style = hue === null ? 'background:#ccc' : `background:hsl(${hue} 65% 80%)`;
  if (href) return `<a class="chip" style="${style}" href="#${esc(href)}"${extra}>${esc(move)}</a>`;
  // A move that is not on the stream has no row to link to; show it grey and unlinked.
  if (hue === null) return `<span class="chip" style="background:#ccc"${extra}>${esc(move)}</span>`;
  return `<a class="chip" style="${style}" href="#${anchorId('move', move)}"${extra}>${esc(move)}</a>`;
}

function treeHtml(files, directories, filePrefix = 'file') {
  const root = { dirs: new Map(), files: [] };
  const ensure = (parts) => {
    let cur = root;
    for (const part of parts) {
      if (!cur.dirs.has(part)) cur.dirs.set(part, { dirs: new Map(), files: [] });
      cur = cur.dirs.get(part);
    }
    return cur;
  };
  for (const dir of directories) ensure(dir.split('/'));
  for (const file of files) {
    const parts = file.path.split('/');
    ensure(parts.slice(0, -1)).files.push({ name: parts[parts.length - 1], file });
  }
  const render = (dir) => {
    const dirs = [...dir.dirs.keys()].sort(cmpCodeUnit).map((name) => `<li>${esc(name)}/${render(dir.dirs.get(name))}</li>`);
    const fs = dir.files
      .slice()
      .sort((a, b) => cmpCodeUnit(a.name, b.name))
      .map(({ name, file }) => `<li><a href="#${anchorId(filePrefix, file.path)}">${esc(name)}</a> <span class="meta">${file.line_count}</span></li>`);
    return `<ul>${[...dirs, ...fs].join('')}</ul>`;
  };
  return `<ul class="tree">${render(root).slice(4, -5)}</ul>`;
}

function flattenForest(forest, depth = 0, rows = []) {
  for (const node of forest) {
    rows.push({ stream: node.stream, depth, children: node.children });
    flattenForest(node.children, depth + 1, rows);
  }
  return rows;
}

const BOX_H = 22;
const ROW = 52;
const PAD = 16;
const CHAR = 8;
const GAP = 14;

function boxWidth(id) {
  return Math.max(56, String(id).length * CHAR + 16);
}

/**
 * Deterministic SVG of the stream forest: each stream is a row, moves are boxes in
 * flow-log order (shared prefixes line up), and a vertical connector marks each fork.
 */
export function streamTreeSvg(tree, opts = {}) {
  const by = new Map(tree.streams.map((s) => [s.stream, s]));
  const rows = flattenForest(tree.forest);
  if (!rows.length) return '<svg class="stream-tree" width="200" height="32" xmlns="http://www.w3.org/2000/svg"></svg>';
  const rendered = new Set(opts.renderedStreams || []);
  const focused = tree.focused_stream;
  const allMoves = [...new Set(tree.streams.flatMap((s) => s.moves))].sort(cmpCodeUnit);
  const hueOf = (move) => (allMoves.indexOf(move) * 47) % 360;
  const maxName = Math.max(...rows.map((r) => r.stream.length + r.depth * 2), 8);
  const labelW = Math.max(140, maxName * CHAR + 28);
  const maxMoveW = Math.max(0, ...tree.streams.map((s) => {
    let x = 0;
    for (const id of s.moves) x += boxWidth(id) + GAP;
    return x;
  }));
  const width = PAD + labelW + maxMoveW + PAD;
  const height = PAD + rows.length * ROW + PAD;
  const yOf = (i) => PAD + i * ROW + ROW / 2;
  const startX = PAD + labelW;
  const moveX = (moves, index) => {
    let x = startX;
    for (let i = 0; i < index; i++) x += boxWidth(moves[i]) + GAP;
    return x;
  };

  const parts = [];
  parts.push(`<svg class="stream-tree" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="stream tree">`);

  // Fork connectors: a vertical line in the gap after the fork-point box, from the parent
  // row down to the last child that shares that parent and fork point.
  const indexOf = new Map(rows.map((r, i) => [r.stream, i]));
  const forks = new Map();
  for (const row of rows) {
    const node = by.get(row.stream);
    if (!node || !node.parent || !node.fork_point) continue;
    const parent = by.get(node.parent);
    if (!parent) continue;
    const pi = indexOf.get(node.parent);
    const ci = indexOf.get(row.stream);
    if (pi == null || ci == null) continue;
    const pMoves = parent.moves;
    const at = pMoves.indexOf(node.fork_point);
    if (at < 0 && !node.shared_moves.length) continue;
    const bx = at >= 0
      ? moveX(pMoves, at) + boxWidth(pMoves[at]) + GAP / 2
      : startX + node.shared_moves.map(boxWidth).reduce((a, w) => a + w + GAP, 0) - GAP / 2;
    const key = `${node.parent}\0${node.fork_point}\0${bx}`;
    const cur = forks.get(key);
    if (!cur) forks.set(key, { bx, y1: yOf(pi) + BOX_H / 2, y2: yOf(ci) });
    else cur.y2 = Math.max(cur.y2, yOf(ci));
  }
  for (const { bx, y1, y2 } of forks.values()) {
    parts.push(`<line x1="${bx}" y1="${y1}" x2="${bx}" y2="${y2}" stroke="#555" stroke-width="1.6"/>`);
    parts.push(`<circle cx="${bx}" cy="${y1}" r="3" fill="#555"/>`);
  }

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const node = by.get(row.stream);
    const y = yOf(i);
    const lx = PAD + row.depth * 16;
    const viewHref = rendered.has(row.stream) ? frag('stream', row.stream) : frag('tree-stream', row.stream);
    const focus = focused && focused === row.stream;
    if (focus) parts.push(`<rect x="0" y="${y - ROW / 2}" width="${width}" height="${ROW}" fill="#8881"/>`);
    parts.push(`<a href="#${esc(viewHref)}"><text class="label" x="${lx}" y="${y + 4}" ${focus ? 'font-weight="700"' : ''}>${esc(row.stream)}</text></a>`);
    const moves = node ? node.moves : [];
    for (let m = 0; m < moves.length; m++) {
      const id = moves[m];
      const x = moveX(moves, m);
      const w = boxWidth(id);
      const hue = hueOf(id);
      const shared = node.shared_moves.includes(id);
      const href = rendered.has(row.stream) ? (opts.multi ? frag('move', `${row.stream}:${id}`) : frag('move', id)) : viewHref;
      parts.push(`<a href="#${esc(href)}">`);
      parts.push(`<rect x="${x}" y="${y - BOX_H / 2}" width="${w}" height="${BOX_H}" rx="4" fill="hsl(${hue} 65% 80%)" stroke="${shared && node.parent ? '#888" stroke-dasharray="2 2' : '#8886'}"/>`);
      parts.push(`<text class="box" x="${x + w / 2}" y="${y + 4}" text-anchor="middle">${esc(id)}</text>`);
      parts.push('</a>');
      if (m < moves.length - 1) {
        const x2 = x + w;
        parts.push(`<line x1="${x2}" y1="${y}" x2="${x2 + GAP}" y2="${y}" stroke="#888" stroke-width="1.2"/>`);
      }
    }
  }
  parts.push('</svg>');
  return parts.join('');
}

function streamListHtml(tree, rendered) {
  const by = new Map(tree.streams.map((s) => [s.stream, s]));
  const walk = (nodes) => {
    if (!nodes.length) return '';
    const items = nodes.map((n) => {
      const rec = by.get(n.stream);
      const href = rendered.has(n.stream) ? frag('stream', n.stream) : frag('tree-stream', n.stream);
      const fork = rec && rec.fork_point ? `<span class="fork">fork after ${esc(rec.fork_point)}</span>` : '';
      const div = rec && rec.diverged_moves.length
        ? `<span class="meta">+${rec.diverged_moves.map(esc).join(' → ')}</span>`
        : '';
      const pulled = rec && rec.pulled_since_fork.length
        ? `<span class="meta">pulled ${rec.pulled_since_fork.map(esc).join(', ')}</span>`
        : '';
      const amb = rec && rec.parent_ambiguous ? '<span class="warn">parent ambiguous</span>' : '';
      return `<li id="${anchorId('tree-stream', n.stream)}">${fork}<a href="#${esc(href)}">${esc(n.stream)}</a> ${div} ${pulled} ${amb}${walk(n.children)}</li>`;
    });
    return `<ul class="stream-tree">${items.join('')}</ul>`;
  };
  return walk(tree.forest);
}

function streamTreeSection(tree, rendered) {
  const out = [];
  out.push('<section id="stream-tree">');
  out.push('<h2>streams</h2>');
  out.push(`<p class="meta">parent_rule=${esc(tree.parent_rule)} parent is inferred because a via:fork carry does not record its source stream</p>`);
  if (tree.warnings.length) {
    out.push('<ul class="warn">');
    for (const w of tree.warnings) {
      const extra = w.tied_streams ? ` tied=${esc(w.tied_streams.join(','))}` : '';
      out.push(`<li>${esc(w.code)} stream=${esc(w.stream)}${w.parent ? ` parent=${esc(w.parent)}` : ''}${extra}</li>`);
    }
    out.push('</ul>');
  }
  out.push(streamTreeSvg(tree, { renderedStreams: [...rendered], multi: rendered.size > 1 }));
  out.push(streamListHtml(tree, rendered));
  out.push('</section>');
  return out.join('\n');
}

function renderStreamBody(repo, stream, opts, out) {
  const inactive = opts.inactive ?? 'stream';
  const multi = !!opts.multi;
  const ctx = openStreamView(repo, stream);
  const filesDoc = streamFiles(ctx);
  const movesDoc = streamMoves(ctx);
  const positions = new Map(ctx.on.map((id, i) => [id, i]));
  const hueOf = (move) => (positions.has(move) ? (positions.get(move) * 47) % 360 : null);
  const moveHref = (id) => (multi ? frag('move', `${stream}:${id}`) : frag('move', id));
  const filePrefix = multi ? `file:${encodeURIComponent(stream)}` : 'file';
  const chipMove = (move) => chip(hueOf, move, '', positions.has(move) ? moveHref(move) : null);
  const fileDocs = filesDoc.files.map((file) => fileLines(ctx, file.path, { inactive }));

  out.push(`<section class="stream-wrap" id="${anchorId('stream', stream)}">`);
  if (multi) out.push(`<h2>${esc(stream)} <span class="meta">exportable=${filesDoc.exportable} snags=${filesDoc.snag_count} files=${filesDoc.files.length} moves_on=${filesDoc.moves_on.length}</span></h2>`);
  if (filesDoc.warnings.length) {
    out.push('<ul class="warn">');
    for (const w of filesDoc.warnings) out.push(`<li>${esc(w.code)} ${esc(w.record)} ${esc(w.id)} moves=${esc(w.moves.join(','))}</li>`);
    out.push('</ul>');
  }

  out.push(`<h2 id="${multi ? anchorId('moves', stream) : 'moves'}">moves</h2>`, '<table>');
  out.push('<tr><th>#</th><th>move</th><th>author</th><th>purpose</th><th class="num">files</th><th class="num">+lines</th><th class="num">+active</th><th class="num">+inactive</th><th class="num">-lines</th></tr>');
  for (const move of movesDoc.moves) {
    const mid = multi ? anchorId('move', `${stream}:${move.id}`) : anchorId('move', move.id);
    if (move.waiting) {
      out.push(`<tr id="${mid}"><td>${move.position}</td><td>${chipMove(move.id)}</td><td colspan="7" class="warn">waiting: no script</td></tr>`);
      continue;
    }
    const t = move.totals;
    out.push(
      `<tr id="${mid}"><td>${move.position}</td><td>${chipMove(move.id)}</td><td>${esc(move.author)}</td>` +
        `<td>${esc(move.purpose ?? '')}</td><td class="num">${t.files}</td><td class="num">${t.lines_added}</td>` +
        `<td class="num">${t.lines_added_active}</td><td class="num">${t.lines_added_inactive}</td><td class="num">${t.lines_removed}</td></tr>`,
    );
    out.push('<tr><td></td><td colspan="8">');
    out.push(`<details><summary>${esc(move.reason ?? 'files')}</summary><table>`);
    out.push('<tr><th>path</th><th class="num">+lines</th><th class="num">+active</th><th class="num">-lines</th><th>entries +/-</th></tr>');
    for (const row of move.files) {
      const label = row.path === null ? `(${row.node})` : row.path;
      const link = row.path_present ? `<a href="#${anchorId(filePrefix, row.path)}">${esc(label)}</a>` : esc(label);
      out.push(
        `<tr><td>${link}${row.node_created ? ' <span class="meta">new</span>' : ''}</td><td class="num">${row.lines_added}</td>` +
          `<td class="num">${row.lines_added_active}</td><td class="num">${row.lines_removed}</td><td>${row.entries_added}/${row.entries_removed}</td></tr>`,
      );
    }
    out.push('</table></details></td></tr>');
  }
  out.push('</table>');
  if (movesDoc.moves_not_on_stream.length) {
    out.push(`<p class="meta">moves not on this stream: ${movesDoc.moves_not_on_stream.map(esc).join(', ')}</p>`);
  }

  out.push('<h2>files</h2>');
  for (const doc of fileDocs) {
    out.push(`<section class="file" id="${anchorId(filePrefix, doc.path)}">`);
    out.push(`<h2>${esc(doc.path)} <span class="meta">node=${esc(doc.node)} lines=${doc.line_count} kind=${doc.kind}</span></h2>`);
    if (doc.kind === 'whole_content') {
      out.push('<p class="meta">whole-content file: no line records, no per-line attribution.</p>');
    } else {
      out.push('<table>');
      for (const line of doc.lines) {
        out.push(
          `<tr id="${anchorId('line', multi ? `${stream}:${line.id}` : line.id)}"><td class="no">${line.index}</td><td>${chipMove(line.move)}</td>` +
            `<td class="id">${esc(line.id)}</td><td class="txt">${shown(line.text)}</td></tr>`,
        );
      }
      out.push('</table>');
    }
    if (doc.inactive_lines.length) {
      out.push(`<details><summary>inactive lines (${doc.inactive_lines.length})</summary><table>`);
      out.push('<tr><th>reason</th><th>move</th><th>line id</th><th>switched off by</th><th>text</th></tr>');
      for (const line of doc.inactive_lines) {
        const offs = line.off_by.map((o) => `${esc(o.move)}${o.effective ? '' : o.on_stream ? ' (not effective)' : ' (not on stream)'}`).join(', ');
        out.push(
          `<tr class="inactive" id="${anchorId('line', multi ? `${stream}:${line.id}` : line.id)}"><td>${esc(line.inactive_reason)}</td><td>${chipMove(line.move)}</td>` +
            `<td class="id">${esc(line.id)}</td><td>${offs}</td><td class="txt">${shown(line.text)}</td></tr>`,
        );
      }
      out.push('</table></details>');
    }
    out.push('</section>');
  }
  out.push('</section>');
  return { filesDoc, movesDoc };
}

/**
 * Render the page. `stream` may be a name, or null/undefined to include every stream.
 * @param {object} repo replayed repo
 * @param {string|null} [stream]
 * @param {{inactive?: 'none'|'stream'|'all', title?: string}} [opts]
 * @returns {string} HTML text
 */
export function renderHtml(repo, stream, opts = {}) {
  const inactive = opts.inactive ?? 'stream';
  const names = stream ? [stream] : Object.keys(repo.streams).sort(cmpCodeUnit);
  const multi = names.length > 1;
  const treeCtx = openStreamView(repo, names[0]);
  const treeDoc = streamTree(treeCtx);
  // When rendering every stream, the page has no single focus.
  if (!stream) treeDoc.focused_stream = null;
  const rendered = new Set(names);
  const title = opts.title ?? (stream ? `KawaNagare stream ${stream}` : 'KawaNagare streams');

  const out = [];
  out.push('<!doctype html>', '<html lang="en">', '<head>', '<meta charset="utf-8">');
  out.push(`<title>${esc(title)}</title>`, '<meta name="generator" content="kawa-viewer">', `<style>${CSS}</style>`, '</head>', '<body>');

  // Nav: stream tree plus file trees.
  out.push('<nav>', '<div><a href="#stream-tree">streams</a></div>');
  if (!multi) out.push('<div><a href="#moves">moves</a></div>');
  for (const name of names) {
    const ctx = openStreamView(repo, name);
    const filesDoc = streamFiles(ctx);
    if (multi) out.push(`<h2><a href="#${anchorId('stream', name)}">${esc(name)}</a></h2>`);
    else out.push('<h2>files</h2>');
    out.push(treeHtml(filesDoc.files, filesDoc.directories, multi ? `file:${encodeURIComponent(name)}` : 'file'));
  }
  out.push('</nav>', '<main>');

  out.push(`<h1>${esc(title)}</h1>`);
  if (stream) {
    const head = streamFiles(openStreamView(repo, stream));
    out.push(
      `<p class="meta">stream=${esc(stream)} exportable=${head.exportable} snags=${head.snag_count} ` +
        `files=${head.files.length} moves_on=${head.moves_on.length} inactive=${esc(inactive)} schema=${HTML_SCHEMA}</p>`,
    );
  } else {
    out.push(`<p class="meta">streams=${names.length} inactive=${esc(inactive)} schema=${HTML_SCHEMA}</p>`);
  }

  out.push(streamTreeSection(treeDoc, rendered));

  const fileDocsByStream = {};
  const moveDocsByStream = {};
  for (const name of names) {
    const rec = renderStreamBody(repo, name, { inactive, multi }, out);
    fileDocsByStream[name] = rec.filesDoc;
    moveDocsByStream[name] = rec.movesDoc;
  }

  const data = {
    schema: HTML_SCHEMA,
    stream: stream ?? null,
    streams: names,
    inactive_mode: inactive,
    tree: treeDoc,
    files: stream ? fileDocsByStream[stream] : fileDocsByStream,
    moves: stream ? moveDocsByStream[stream] : moveDocsByStream,
  };
  out.push(`<script type="application/json" id="kawa-viewer-data">${toJson(data).replace(/</g, '\\u003c')}</script>`);
  out.push('</main>', '</body>', '</html>');
  return `${out.join('\n')}\n`;
}
