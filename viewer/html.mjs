/**
 * Static read-only HTML page for one stream, rendered from the query API (api.mjs).
 *
 * One self-contained file: inline CSS, no script, no network, no timestamps, so equal
 * input gives equal bytes. Sections: header, file tree (nav), move list with per-file
 * counts, one line table per file (line number, introducing move, line id, text), and
 * per file a collapsed table of inactive lines. A `<script type="application/json"
 * id="kawa-viewer-data">` block holds the file and move summaries (no line text) for bots.
 */
import { cmpCodeUnit } from '../m3/model.mjs';
import { fileLines, openStreamView, streamFiles, streamMoves, toJson } from './api.mjs';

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
`;

function chip(hueOf, move, extra = '') {
  const hue = hueOf(move);
  // A move that is not on the stream has no row to link to; show it grey and unlinked.
  if (hue === null) return `<span class="chip" style="background:#ccc"${extra}>${esc(move)}</span>`;
  return `<a class="chip" style="background:hsl(${hue} 65% 80%)" href="#${anchorId('move', move)}"${extra}>${esc(move)}</a>`;
}

function treeHtml(files, directories) {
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
      .map(({ name, file }) => `<li><a href="#${anchorId('file', file.path)}">${esc(name)}</a> <span class="meta">${file.line_count}</span></li>`);
    return `<ul>${[...dirs, ...fs].join('')}</ul>`;
  };
  return `<ul class="tree">${render(root).slice(4, -5)}</ul>`;
}

/**
 * Render the page for `stream`.
 * @param {object} repo replayed repo
 * @param {string} stream stream name
 * @param {{inactive?: 'none'|'stream'|'all', title?: string}} [opts]
 * @returns {string} HTML text
 */
export function renderHtml(repo, stream, opts = {}) {
  const inactive = opts.inactive ?? 'stream';
  const ctx = openStreamView(repo, stream);
  const filesDoc = streamFiles(ctx);
  const movesDoc = streamMoves(ctx);
  const positions = new Map(ctx.on.map((id, i) => [id, i]));
  const hueOf = (move) => (positions.has(move) ? (positions.get(move) * 47) % 360 : null);
  const title = opts.title ?? `KawaNagare stream ${stream}`;

  const fileDocs = filesDoc.files.map((file) => fileLines(ctx, file.path, { inactive }));

  const out = [];
  out.push('<!doctype html>', '<html lang="en">', '<head>', '<meta charset="utf-8">');
  out.push(`<title>${esc(title)}</title>`, '<meta name="generator" content="kawa-viewer">', `<style>${CSS}</style>`, '</head>', '<body>');

  out.push('<nav>', '<div><a href="#moves">moves</a></div>', '<h2>files</h2>', treeHtml(filesDoc.files, filesDoc.directories), '</nav>', '<main>');

  out.push(`<h1>${esc(title)}</h1>`);
  out.push(
    `<p class="meta">stream=${esc(stream)} exportable=${filesDoc.exportable} snags=${filesDoc.snag_count} ` +
      `files=${filesDoc.files.length} moves_on=${filesDoc.moves_on.length} inactive=${esc(inactive)} schema=${HTML_SCHEMA}</p>`,
  );
  if (filesDoc.warnings.length) {
    out.push('<ul class="warn">');
    for (const w of filesDoc.warnings) out.push(`<li>${esc(w.code)} ${esc(w.record)} ${esc(w.id)} moves=${esc(w.moves.join(','))}</li>`);
    out.push('</ul>');
  }

  // Move list.
  out.push('<h2 id="moves">moves</h2>', '<table>');
  out.push('<tr><th>#</th><th>move</th><th>author</th><th>purpose</th><th class="num">files</th><th class="num">+lines</th><th class="num">+active</th><th class="num">+inactive</th><th class="num">-lines</th></tr>');
  for (const move of movesDoc.moves) {
    if (move.waiting) {
      out.push(`<tr id="${anchorId('move', move.id)}"><td>${move.position}</td><td>${chip(hueOf, move.id)}</td><td colspan="7" class="warn">waiting: no script</td></tr>`);
      continue;
    }
    const t = move.totals;
    out.push(
      `<tr id="${anchorId('move', move.id)}"><td>${move.position}</td><td>${chip(hueOf, move.id)}</td><td>${esc(move.author)}</td>` +
        `<td>${esc(move.purpose ?? '')}</td><td class="num">${t.files}</td><td class="num">${t.lines_added}</td>` +
        `<td class="num">${t.lines_added_active}</td><td class="num">${t.lines_added_inactive}</td><td class="num">${t.lines_removed}</td></tr>`,
    );
    out.push('<tr><td></td><td colspan="8">');
    out.push(`<details><summary>${esc(move.reason ?? 'files')}</summary><table>`);
    out.push('<tr><th>path</th><th class="num">+lines</th><th class="num">+active</th><th class="num">-lines</th><th>entries +/-</th></tr>');
    for (const row of move.files) {
      const label = row.path === null ? `(${row.node})` : row.path;
      const link = row.path_present ? `<a href="#${anchorId('file', row.path)}">${esc(label)}</a>` : esc(label);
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

  // Files.
  out.push('<h2>files</h2>');
  for (const doc of fileDocs) {
    out.push(`<section class="file" id="${anchorId('file', doc.path)}">`);
    out.push(`<h2>${esc(doc.path)} <span class="meta">node=${esc(doc.node)} lines=${doc.line_count} kind=${doc.kind}</span></h2>`);
    if (doc.kind === 'whole_content') {
      out.push('<p class="meta">whole-content file: no line records, no per-line attribution.</p>');
    } else {
      out.push('<table>');
      for (const line of doc.lines) {
        out.push(
          `<tr id="${anchorId('line', line.id)}"><td class="no">${line.index}</td><td>${chip(hueOf, line.move)}</td>` +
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
          `<tr class="inactive" id="${anchorId('line', line.id)}"><td>${esc(line.inactive_reason)}</td><td>${chip(hueOf, line.move)}</td>` +
            `<td class="id">${esc(line.id)}</td><td>${offs}</td><td class="txt">${shown(line.text)}</td></tr>`,
        );
      }
      out.push('</table></details>');
    }
    out.push('</section>');
  }

  // Machine-readable summary (no line text).
  const data = {
    schema: HTML_SCHEMA,
    stream,
    inactive_mode: inactive,
    files: filesDoc,
    moves: movesDoc,
  };
  out.push(`<script type="application/json" id="kawa-viewer-data">${toJson(data).replace(/</g, '\\u003c')}</script>`);
  out.push('</main>', '</body>', '</html>');
  return `${out.join('\n')}\n`;
}
