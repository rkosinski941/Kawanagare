/**
 * KawaNagare viewer: attribution query API (read-only).
 *
 * Built only on public m3 pieces: `replayRepo`, `inspect` (engine.mjs), the visibility
 * rule and resolution set (model.mjs), `parseMintLineId` (weave.mjs), `canonJson`
 * (canon.mjs). It never writes to a repo. Every function returns plain JSON data with
 * no `undefined`, so `toJson` (canonical JSON) is byte-stable for equal input.
 *
 * Open one stream with `openStreamView(repo, stream)`, then query the returned context.
 * One context is one `inspect` of one stream; it is a snapshot, not live.
 *
 * Line status on a stream:
 *   active    the line id is in the exported line list of a visible file.
 *   inactive  anything else; `inactive_reason` is one of INACTIVE_REASONS.
 *
 * Attribution: `move` is the move whose script holds the line record (the engine's
 * `addedBy`). For a mint-v1 id `L:<move>:<n>`, `id_move` is the move named in the id;
 * `attribution_consistent` is false when the two differ. The reported `warnings`
 * include `duplicate_record_id` when two moves define the same line, node or entry id
 * (the engine keeps the last record and raises no snag).
 */
import { readFileSync } from 'node:fs';
import { inspect, replayRepo } from '../m3/engine.mjs';
import {
  activeResolutions,
  cmpCodeUnit,
  cmpLine,
  effectsLive,
  entryVisible,
  indexScripts,
  lineVisible,
  orderKeyOf,
} from '../m3/model.mjs';
import { parseMintLineId } from '../m3/weave.mjs';
import { canonJson } from '../m3/canon.mjs';

export const SCHEMA = Object.freeze({
  streams: 'kawa-viewer/streams/v1',
  files: 'kawa-viewer/files/v1',
  lines: 'kawa-viewer/lines/v1',
  moves: 'kawa-viewer/moves/v1',
  move: 'kawa-viewer/move/v1',
  line: 'kawa-viewer/line/v1',
});

export const INACTIVE_REASONS = Object.freeze([
  'move_not_on_stream',
  'resolution_dormant',
  'switched_off',
  'file_not_visible',
  'not_in_view',
]);

export const INACTIVE_MODES = Object.freeze(['none', 'stream', 'all']);

export class ViewerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ViewerError';
    this.code = code;
  }
}

/** Canonical JSON text (sorted keys, no whitespace). Throws CanonError on unsupported values. */
export function toJson(value) {
  return canonJson(value);
}

/** Load a saved repo (`{scripts, streams, repoEvents, seq, ...}` as JSON text on disk). */
export function loadRepo(filePath) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new ViewerError('repo_unreadable', `cannot read ${filePath}: ${err.code || err.message}`);
  }
  let saved;
  try {
    saved = JSON.parse(text);
  } catch {
    throw new ViewerError('repo_invalid', `${filePath} is not JSON`);
  }
  return repoFromSaved(saved);
}

export function repoFromSaved(saved) {
  if (!saved || typeof saved !== 'object' || !saved.scripts || !saved.streams) {
    throw new ViewerError('repo_invalid', 'saved repo needs scripts and streams');
  }
  return replayRepo({
    scripts: saved.scripts,
    streams: saved.streams,
    repoEvents: saved.repoEvents || [],
    seq: saved.seq || 0,
  });
}

/** Streams in the repo, UTF-16 name order. Does not compute views. */
export function listStreams(repo) {
  const streams = Object.keys(repo.streams)
    .sort(cmpCodeUnit)
    .map((name) => {
      const events = repo.streams[name].events.filter((ev) => !ev.rejected);
      return { stream: name, event_count: events.length, event_kinds: events.map((ev) => ev.kind) };
    });
  return { schema: SCHEMA.streams, streams };
}

function sortedUnique(list) {
  return [...new Set(list)].sort(cmpCodeUnit);
}

/** Records defined by more than one move, per kind. */
function findDuplicates(scripts) {
  const seen = { line: new Map(), node: new Map(), entry: new Map() };
  const note = (kind, id, moveId) => {
    const map = seen[kind];
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(moveId);
  };
  for (const sc of Object.values(scripts)) {
    if (!sc || sc.signature === 'bad') continue;
    for (const item of sc.lines) note('line', item.id, sc.id);
    for (const item of sc.nodes) note('node', item.id, sc.id);
    for (const item of sc.entries) note('entry', item.id, sc.id);
  }
  const out = [];
  for (const kind of ['line', 'node', 'entry']) {
    for (const [id, moves] of seen[kind]) {
      const distinct = sortedUnique(moves);
      if (distinct.length > 1) out.push({ code: 'duplicate_record_id', record: kind, id, moves: distinct });
    }
  }
  out.sort((a, b) => cmpCodeUnit(a.record, b.record) || cmpCodeUnit(a.id, b.id));
  return out;
}

/**
 * Open a stream for querying. Throws `unknown_stream` for a name the repo does not have.
 */
export function openStreamView(repo, stream) {
  if (!repo.streams[stream]) throw new ViewerError('unknown_stream', `no stream ${stream}`);
  const view = inspect(repo, stream);
  const scripts = repo.scripts;
  const idx = indexScripts(scripts);
  const on = view.moves.slice();
  const onSet = new Set(on);
  const active = activeResolutions(idx, scripts, on);

  const activeLineIds = new Set();
  const fileByNode = new Map();
  const fileByPath = new Map();
  for (const file of view.files) {
    fileByNode.set(file.node, file);
    fileByPath.set(file.path, file);
    for (const id of file.lineIds) activeLineIds.add(id);
  }

  const linesByNode = new Map();
  const replacers = new Map();
  for (const line of Object.values(idx.lines)) {
    if (!linesByNode.has(line.node)) linesByNode.set(line.node, []);
    linesByNode.get(line.node).push(line);
    if (line.replaces) {
      if (!replacers.has(line.replaces)) replacers.set(line.replaces, []);
      replacers.get(line.replaces).push(line.id);
    }
  }
  for (const list of replacers.values()) list.sort(cmpCodeUnit);

  const entriesByNode = new Map();
  for (const entry of Object.values(idx.entries)) {
    if (!entriesByNode.has(entry.node)) entriesByNode.set(entry.node, []);
    entriesByNode.get(entry.node).push(entry);
  }
  for (const list of entriesByNode.values()) list.sort((a, b) => cmpCodeUnit(a.id, b.id));

  const redactions = new Map();
  for (const item of repo.redactions) redactions.set(item.lineId, item.marker);

  const ctx = {
    repo,
    stream,
    view,
    scripts,
    idx,
    on,
    onSet,
    active,
    activeLineIds,
    fileByNode,
    fileByPath,
    linesByNode,
    replacers,
    entriesByNode,
    redactions,
    warnings: findDuplicates(scripts),
    pathCache: new Map(),
  };
  return ctx;
}

/** Path of a node: the visible entry if any, else the latest-sorted entry; null if unknown. */
function pathOfNode(ctx, node, guard = new Set()) {
  if (ctx.pathCache.has(node)) return ctx.pathCache.get(node);
  let result = null;
  const file = ctx.fileByNode.get(node);
  if (file) result = file.path;
  else if (node === ctx.view.root) result = '';
  else if (!guard.has(node)) {
    guard.add(node);
    const entries = ctx.entriesByNode.get(node) || [];
    const visible = entries.filter((e) => entryVisible(e, ctx.onSet, ctx.active, ctx.idx, ctx.scripts));
    const pick = visible.length ? visible[visible.length - 1] : entries[entries.length - 1];
    if (pick) {
      const parent = pathOfNode(ctx, pick.pool, guard);
      if (parent !== null) result = parent === '' ? pick.name : `${parent}/${pick.name}`;
    }
  }
  ctx.pathCache.set(node, result);
  return result;
}

function pathOfEntry(ctx, entry) {
  const parent = pathOfNode(ctx, entry.pool);
  if (parent === null) return null;
  return parent === '' ? entry.name : `${parent}/${entry.name}`;
}

function offBy(ctx, lineId) {
  return (ctx.idx.lineOffBy[lineId] || [])
    .slice()
    .sort(cmpCodeUnit)
    .map((move) => ({
      move,
      on_stream: ctx.onSet.has(move),
      effective: ctx.onSet.has(move) && effectsLive(ctx.scripts[move], ctx.active),
    }));
}

function statusOf(ctx, line) {
  if (ctx.activeLineIds.has(line.id)) return { status: 'active', reason: null };
  if (!ctx.onSet.has(line.addedBy)) return { status: 'inactive', reason: 'move_not_on_stream' };
  const maker = ctx.scripts[line.addedBy];
  if (maker && maker.resolves && !ctx.active.has(maker.id)) return { status: 'inactive', reason: 'resolution_dormant' };
  if (!lineVisible(line, ctx.onSet, ctx.active, ctx.idx, ctx.scripts)) return { status: 'inactive', reason: 'switched_off' };
  if (!ctx.fileByNode.has(line.node)) return { status: 'inactive', reason: 'file_not_visible' };
  return { status: 'inactive', reason: 'not_in_view' };
}

function lineObject(ctx, line, index) {
  const st = statusOf(ctx, line);
  const parsed = parseMintLineId(line.id);
  const redacted = ctx.redactions.has(line.id);
  return {
    id: line.id,
    move: line.addedBy,
    n: parsed ? parsed.n : null,
    id_move: parsed ? parsed.move : null,
    attribution_consistent: parsed ? parsed.move === line.addedBy : null,
    node: line.node,
    path: pathOfNode(ctx, line.node),
    index: index == null ? null : index,
    text: redacted ? ctx.redactions.get(line.id) : line.bytes,
    redacted,
    replaces: line.replaces || null,
    replaced_by: (ctx.replacers.get(line.id) || []).slice(),
    after: line.after,
    before: line.before,
    status: st.status,
    inactive_reason: st.reason,
    off_by: offBy(ctx, line.id),
  };
}

function checkMode(mode) {
  if (!INACTIVE_MODES.includes(mode)) throw new ViewerError('bad_option', `inactive must be one of ${INACTIVE_MODES.join(', ')}`);
  return mode;
}

/** Files visible on the stream, each with its line count and introducing moves. */
export function streamFiles(ctx) {
  const files = ctx.view.files
    .slice()
    .sort((a, b) => cmpCodeUnit(a.path, b.path))
    .map((file) => {
      const wholeContent = file.lineIds.length === 0 && file.bytes !== '';
      const counts = new Map();
      for (const id of file.lineIds) {
        const rec = ctx.idx.lines[id];
        const move = rec ? rec.addedBy : null;
        counts.set(move, (counts.get(move) || 0) + 1);
      }
      const introducedBy = [...counts.entries()]
        .map(([move, lines]) => ({ move, lines }))
        .sort((a, b) => cmpCodeUnit(a.move, b.move));
      return {
        path: file.path,
        node: file.node,
        kind: wholeContent ? 'whole_content' : 'lines',
        line_count: file.lineIds.length,
        byte_length: file.bytes.length,
        introduced_by: introducedBy,
      };
    });
  return {
    schema: SCHEMA.files,
    stream: ctx.stream,
    moves_on: ctx.on.slice(),
    exportable: ctx.view.exportable,
    snag_count: ctx.view.snags.length,
    directories: ctx.view.directories.map((d) => d.path).filter((p) => p !== '').sort(cmpCodeUnit),
    files,
    warnings: ctx.warnings,
  };
}

/**
 * Lines of one file on the stream, in view order, each with its line id, introducing move
 * and status. `opts.inactive`: "none" (default), "stream" (also lines whose move is on the
 * stream but that are switched off or dormant), "all" (every recorded line of the node).
 */
export function fileLines(ctx, filePath, opts = {}) {
  const mode = checkMode(opts.inactive ?? 'none');
  const file = ctx.fileByPath.get(filePath);
  if (!file) throw new ViewerError('unknown_path', `no visible file ${filePath} on stream ${ctx.stream}`);
  const wholeContent = file.lineIds.length === 0 && file.bytes !== '';
  const lines = file.lineIds.map((id, i) => {
    const rec = ctx.idx.lines[id];
    if (!rec) throw new ViewerError('record_missing', `line ${id} has no record`);
    return lineObject(ctx, rec, i + 1);
  });
  let inactive = [];
  if (mode !== 'none') {
    inactive = (ctx.linesByNode.get(file.node) || [])
      .filter((rec) => !ctx.activeLineIds.has(rec.id))
      .filter((rec) => mode === 'all' || ctx.onSet.has(rec.addedBy))
      .sort((a, b) => cmpLine(ctx.scripts, a, b))
      .map((rec) => lineObject(ctx, rec, null));
  }
  return {
    schema: SCHEMA.lines,
    stream: ctx.stream,
    path: file.path,
    node: file.node,
    kind: wholeContent ? 'whole_content' : 'lines',
    inactive_mode: mode,
    line_count: lines.length,
    lines,
    inactive_lines: inactive,
    warnings: ctx.warnings.filter((w) => w.record !== 'line' || lines.some((l) => l.id === w.id) || inactive.some((l) => l.id === w.id)),
  };
}

function scriptFootprint(ctx, sc) {
  const perNode = new Map();
  const touch = (node) => {
    if (!perNode.has(node)) {
      perNode.set(node, { node, lines_added: 0, lines_added_active: 0, lines_removed: 0, entries_added: 0, entries_removed: 0, node_created: false });
    }
    return perNode.get(node);
  };
  for (const n of sc.nodes) touch(n.id).node_created = true;
  for (const line of sc.lines) {
    const row = touch(line.node);
    row.lines_added += 1;
    if (ctx.activeLineIds.has(line.id)) row.lines_added_active += 1;
  }
  for (const id of sc.off) {
    const rec = ctx.idx.lines[id];
    if (rec) touch(rec.node).lines_removed += 1;
  }
  for (const entry of sc.entries) touch(entry.node).entries_added += 1;
  for (const id of sc.entryOff) {
    const rec = ctx.idx.entries[id];
    if (rec) touch(rec.node).entries_removed += 1;
  }
  return [...perNode.values()]
    .map((row) => ({
      ...row,
      node_kind: ctx.idx.nodes[row.node] ? ctx.idx.nodes[row.node].kind : null,
      path: pathOfNode(ctx, row.node),
      path_present: ctx.fileByNode.has(row.node),
    }))
    .sort((a, b) => cmpCodeUnit(a.path ?? `~${a.node}`, b.path ?? `~${b.node}`) || cmpCodeUnit(a.node, b.node));
}

/** Moves on the stream in flow-log order, with the files and line counts each touched. */
export function streamMoves(ctx) {
  const moves = ctx.on.map((id, position) => {
    const sc = ctx.scripts[id];
    if (!sc) return { id, position, waiting: true, files: [], totals: null };
    const files = scriptFootprint(ctx, sc);
    const sum = (key) => files.reduce((acc, row) => acc + row[key], 0);
    return {
      id,
      position,
      waiting: false,
      author: sc.author,
      site: sc.site,
      order_key: orderKeyOf(ctx.scripts, id),
      signature: sc.signature,
      resolves: !!sc.resolves,
      resolution_active: sc.resolves ? ctx.active.has(id) : null,
      purpose: sc.intent && typeof sc.intent === 'object' ? sc.intent.purpose ?? null : null,
      reason: sc.intent && typeof sc.intent === 'object' ? sc.intent.reason ?? null : null,
      files,
      totals: {
        files: files.filter((row) => row.node_kind === 'file').length,
        lines_added: sum('lines_added'),
        lines_added_active: sum('lines_added_active'),
        lines_added_inactive: sum('lines_added') - sum('lines_added_active'),
        lines_removed: sum('lines_removed'),
        entries_added: sum('entries_added'),
        entries_removed: sum('entries_removed'),
        nodes_created: files.filter((row) => row.node_created).length,
      },
    };
  });
  const offStream = Object.keys(ctx.scripts).filter((id) => !ctx.onSet.has(id)).sort(cmpCodeUnit);
  return {
    schema: SCHEMA.moves,
    stream: ctx.stream,
    exportable: ctx.view.exportable,
    moves,
    moves_not_on_stream: offStream,
    warnings: ctx.warnings,
  };
}

/** Lines one move added and removed (line records, entries, nodes), with status on the stream. */
export function moveLines(ctx, moveId) {
  const sc = ctx.scripts[moveId];
  if (!sc) throw new ViewerError('unknown_move', `no move ${moveId} in this repo`);
  const added = sc.lines.map((line) => {
    const rec = ctx.idx.lines[line.id];
    // When another move redefines this id, report this move's own record and say so.
    const own = rec && rec.addedBy === moveId ? rec : { ...line, addedBy: moveId };
    const obj = lineObject(ctx, own, null);
    if (rec && rec.addedBy !== moveId) obj.superseded_by_move = rec.addedBy;
    return obj;
  });
  const removed = sc.off.map((id) => {
    const rec = ctx.idx.lines[id];
    if (!rec) {
      return { id, known: false, move: null, node: null, path: null, text: null, status: null, inactive_reason: null };
    }
    const obj = lineObject(ctx, rec, null);
    return {
      id,
      known: true,
      move: obj.move,
      n: obj.n,
      node: obj.node,
      path: obj.path,
      text: obj.text,
      redacted: obj.redacted,
      status: obj.status,
      inactive_reason: obj.inactive_reason,
    };
  });
  const entryRow = (e) => ({ id: e.id, pool: e.pool, node: e.node, name: e.name, path: pathOfEntry(ctx, e) });
  return {
    schema: SCHEMA.move,
    stream: ctx.stream,
    move: moveId,
    on_stream: ctx.onSet.has(moveId),
    author: sc.author,
    order_key: orderKeyOf(ctx.scripts, moveId),
    added,
    removed,
    nodes_created: sc.nodes.map((n) => ({ id: n.id, kind: n.kind, path: pathOfNode(ctx, n.id) })),
    entries_added: sc.entries.map(entryRow),
    entries_removed: sc.entryOff.map((id) => {
      const e = ctx.idx.entries[id];
      return e ? { ...entryRow(e), known: true } : { id, pool: null, node: null, name: null, path: null, known: false };
    }),
    counts: { added: added.length, removed: removed.length },
    warnings: ctx.warnings.filter((w) => w.moves.includes(moveId)),
  };
}

/** One line by id: attribution, status, and its replacement chain upward. */
export function lineInfo(ctx, lineId) {
  const rec = ctx.idx.lines[lineId];
  if (!rec) throw new ViewerError('unknown_line', `no line ${lineId} in this repo`);
  let index = null;
  const file = ctx.fileByNode.get(rec.node);
  if (file) {
    const at = file.lineIds.indexOf(lineId);
    if (at >= 0) index = at + 1;
  }
  const chain = [];
  const seen = new Set([lineId]);
  let ref = rec.replaces;
  while (ref && !seen.has(ref)) {
    seen.add(ref);
    const up = ctx.idx.lines[ref];
    chain.push({ id: ref, move: up ? up.addedBy : null, known: !!up });
    ref = up ? up.replaces : null;
  }
  return {
    schema: SCHEMA.line,
    stream: ctx.stream,
    line: lineObject(ctx, rec, index),
    replaces_chain: chain,
    warnings: ctx.warnings.filter((w) => w.record === 'line' && w.id === lineId),
  };
}
