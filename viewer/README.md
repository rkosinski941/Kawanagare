# KawaNagare viewer

Read-only attribution viewer for the M3 reference engine. Zero dependencies. Node 20 or newer. No install.

```
schema: kawa-viewer/v1
engine_dependency: m3/ (public functions only; no engine change)
writes_to_repo: never
output: canonical JSON (m3/canon.mjs canonJson): sorted keys, no whitespace, no undefined, no floats
html: one self-contained file, no script besides a JSON data block, no network, no timestamps
```

## Run

```
node --test viewer/
node viewer/cli.mjs streams --repo <repo.json>
node viewer/cli.mjs files   --repo <repo.json> --stream <name>
node viewer/cli.mjs lines   --repo <repo.json> --stream <name> --path <file> [--inactive none|stream|all]
node viewer/cli.mjs moves   --repo <repo.json> --stream <name>
node viewer/cli.mjs move    --repo <repo.json> --stream <name> --move <id>
node viewer/cli.mjs line    --repo <repo.json> --stream <name> --line <id>
node viewer/cli.mjs tree    --repo <repo.json> [--stream <name>]
node viewer/cli.mjs html    --repo <repo.json> --out <file.html> [--stream <name>] [--inactive none|stream|all] [--title <text>]
```

`--pretty` indents JSON output. Exit codes: `0` ok, `1` query error (`{"error":{"code","message"}}` on stderr), `2` usage error.

`<repo.json>` is a saved repo: `{scripts, streams, repoEvents, seq, policy}`. `loadRepo` replays it with `replayRepo`.

## API (`viewer/api.mjs`)

Open a stream once, then query the context. A context is one `inspect` snapshot of one stream.

| Function | Returns (`schema`) | Content |
|---|---|---|
| `loadRepo(path)`, `repoFromSaved(saved)` | repo | replayed repo |
| `listStreams(repo)` | `kawa-viewer/streams/v1` | stream names, event counts and kinds |
| `openStreamView(repo, stream)` | ctx | throws `unknown_stream` |
| `streamFiles(ctx)` | `kawa-viewer/files/v1` | visible files: `path`, `node`, `kind` (`lines`, `whole_content`), `line_count`, `introduced_by` `[{move, lines}]`; `directories`, `moves_on`, `exportable`, `snag_count`, `warnings` |
| `fileLines(ctx, path, {inactive})` | `kawa-viewer/lines/v1` | `lines` in view order and `inactive_lines` (modes below) |
| `streamMoves(ctx)` | `kawa-viewer/moves/v1` | moves on the stream in flow-log order, each with `files` touched and `totals`; `moves_not_on_stream` |
| `moveLines(ctx, moveId)` | `kawa-viewer/move/v1` | `added` lines, `removed` lines, `nodes_created`, `entries_added`, `entries_removed` |
| `lineInfo(ctx, lineId)` | `kawa-viewer/line/v1` | one line, plus `replaces_chain` |
| `streamTree(ctx|repo)` | `kawa-viewer/tree/v1` | every stream, inferred parent, fork point, divergence; `forest` |
| `toJson(value)` | string | canonical JSON |

Line object fields:

```
id, move, n, id_move, attribution_consistent, node, path, index, text, redacted,
replaces, replaced_by[], after, before, status, inactive_reason, off_by[{move,on_stream,effective}]
```

- `move`: the move whose script holds the line record (engine `addedBy`). This is the attribution.
- `id_move`, `n`: parsed from a mint-v1 id `L:<move>:<n>`; `null` for hand-written ids. `attribution_consistent`: `id_move === move`, or `null` when the id is not mint-v1.
- `index`: 1-based position in the file on this stream; `null` for inactive lines.
- `text`: stored bytes including the trailing newline; the redaction marker when `redacted` is `true`.
- `status`: `active` = the id is in the exported line list of a visible file. Otherwise `inactive`, with `inactive_reason`:
  - `move_not_on_stream`: the maker move is not on this stream.
  - `resolution_dormant`: the maker is a resolution move that is not active here.
  - `switched_off`: an on-stream, effective move lists the line in `off`.
  - `file_not_visible`: the line record is live but its file has no visible entry.
  - `not_in_view`: live record, visible file, not exported (whole-content file).
- `off_by`: every move that lists the line in `off`, with `on_stream` and `effective` flags. A move that is not on the stream does not switch the line off.
- `path` for a node not visible on the stream comes from its latest entry (`path_present: false` on move footprints); `null` when no entry is known.

`fileLines` `inactive` modes: `none` (default) no inactive lines; `stream` lines whose maker is on the stream but are not active; `all` every recorded line of the node. `inactive_lines` order: `order_key` of the maker, then record sequence, then id.

Move footprint row (`streamMoves().moves[].files[]`): `node`, `node_kind`, `path`, `path_present`, `lines_added`, `lines_added_active`, `lines_removed`, `entries_added`, `entries_removed`, `node_created`. `totals.files` counts `node_kind: file`.

`warnings` entry: `{code: "duplicate_record_id", record: line|node|entry, id, moves[]}`. Two moves anywhere in the repo defined one id (repo-wide, so it also lists repeats whose makers are on different streams). The engine indexes one stream at a time, on-moves first, keeps the first record by `order_key` then move id, and raises snag kind 12 `duplicate_id` on a stream where two on-moves define one id (D-M1-25, proposed). The viewer uses the same per-stream index, so its attribution matches the engine view.

## Stream tree (`streamTree`)

`parent_rule`: `inferred_longest_prefix_v1`. A `via:fork` carry stores the carried moves and `parent: null` on the event; it does not name the source stream (EG-V4). The viewer infers the parent and sets `parent_inferred: true`.

Rule: the parent is the stream whose move list, at or before the fork event, has the longest prefix of the fork's carried moves. A stream that obtained exactly those moves only via a `via:fork` carry of the same list is a sibling, not a parent. If two or more streams tie, the tree sets `parent_ambiguous: true`, records `tied_streams` on `infer_basis` and in `warnings`, and then picks the UTF-16-earliest name. If no candidate has a nonzero prefix, `parent` is null and a `parent_unresolved` warning is recorded. Root streams (no `via:fork` carry) have `parent: null` and `parent_inferred: false`.

Per-stream fields:

```
stream, parent, parent_inferred, parent_ambiguous, fork_point, shared_moves, carried_moves,
match (exact|prefix|none), moves, diverged_moves, pulled_since_fork, parent_diverged_moves, infer_basis
```

- `fork_point`: last id in `shared_moves`, or null.
- `diverged_moves`: this stream's current moves that are not in `shared_moves`.
- `pulled_since_fork`: carried or shared moves no longer on this stream.
- `parent_diverged_moves`: the parent's current moves that are not in `shared_moves`.
- `forest`: roots in name order, each with `children` in name order.
- A context from `openStreamView` sets `focused_stream`; a repo leaves it null.

## HTML page (`viewer/html.mjs`, `cli.mjs html`)

`--stream` is optional. Omit it to render every stream in one file; include it to render one stream. The page always has a stream-tree section (`#stream-tree`): an SVG (rows = streams, boxes = moves in flow-log order, a connector at each fork point) and a nested list. Stream names link to `#stream:<name>` when that stream's view is in the file, otherwise to `#tree-stream:<name>` on the list row.

Other sections: header (stream, exportable, snag count, file and move counts), file tree (nav), move list (per move: author, purpose, file count, lines added, active, inactive, removed; collapsed per-file rows), one table per file (line number, move chip, line id, text; anchors `#line:<id>`, `#file:<path>`, `#move:<id>`; prefixed with the stream name when the file holds more than one stream), per file a collapsed table of inactive lines. `<script type="application/json" id="kawa-viewer-data">` holds the `streamFiles`, `streamMoves` and `streamTree` documents (no line text). Same input, same bytes.

## Tests

| File | Covers |
|---|---|
| `api.test.mjs` | attribution, active/inactive and every `inactive_reason`, inactive modes, move footprints and line lists, line chains, hand-written ids, redaction, whole-content files, duplicate-id warning, stream tree (multi-level forks, ambiguous parent, determinism), errors, repo not mutated |
| `html.test.mjs` | page content, escaping of hostile text, ids and titles, internal links, stream tree (fork labels, all-streams page, ambiguous warning), determinism, data block |
| `cli.test.mjs` | argument parsing, exit codes, JSON output, `tree` command, html receipt (one stream and all streams), repo file unchanged |
| `hearth.e2e.test.mjs` | real record, read-only; skipped when the record or staged trees are absent. Env: `KAWA_VIEWER_HEARTH_REPO`, `KAWA_VIEWER_HEARTH_TREES`. Includes the stream tree: hearth root, both v304 streams forked after v3.0.3, then diverging. |
| `gate.test.mjs` | `index.mjs` imports every `*.test.mjs` |

## ENGINE-GAPS (flagged, not patched)

```
EG-V1  closed by D-M1-25 (proposed): duplicate ids are snag kind 12 on the stream; the index is per stream and order-independent. The viewer still warns repo-wide (duplicate_record_id).
EG-V2  The engine exposes no per-line history order for inactive lines. The page lists inactive lines apart from the live text, not interleaved at their old positions.
EG-V3  The saved-repo file format has no engine writer or reader in m3/; replayRepo takes the parsed object. The viewer reads {scripts, streams, repoEvents, seq}.
EG-V4  forkStream writes a via:fork carry with the carried moves, but the event's parent field is the previous event on the new stream (null) and the source stream name is not stored. The viewer infers the parent (parent_rule inferred_longest_prefix_v1) and sets parent_inferred. Not patched in the engine.
```
