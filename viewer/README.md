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
node viewer/cli.mjs html    --repo <repo.json> --stream <name> --out <file.html> [--inactive none|stream|all] [--title <text>]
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

`warnings` entry: `{code: "duplicate_record_id", record: line|node|entry, id, moves[]}`. Two moves defined one id. The engine keeps the last record (`indexScripts`, last-wins) and raises no snag. The viewer reports the engine's choice and this warning. See ENGINE-GAPS below.

## HTML page (`viewer/html.mjs`, `cli.mjs html`)

Sections: header (stream, exportable, snag count, file and move counts), file tree (nav), move list (per move: author, purpose, file count, lines added, active, inactive, removed; collapsed per-file rows), one table per file (line number, move chip, line id, text; anchors `#line:<id>`, `#file:<path>`, `#move:<id>`), per file a collapsed table of inactive lines. `<script type="application/json" id="kawa-viewer-data">` holds the `streamFiles` and `streamMoves` documents (no line text). Same input, same bytes.

## Tests

| File | Covers |
|---|---|
| `api.test.mjs` | attribution, active/inactive and every `inactive_reason`, inactive modes, move footprints and line lists, line chains, hand-written ids, redaction, whole-content files, duplicate-id warning, errors, determinism, repo not mutated |
| `html.test.mjs` | page content, escaping of hostile text, ids and titles, internal links, determinism, data block |
| `cli.test.mjs` | argument parsing, exit codes, JSON output, html receipt, repo file unchanged |
| `hearth.e2e.test.mjs` | real record, read-only; skipped when the record or staged trees are absent. Env: `KAWA_VIEWER_HEARTH_REPO`, `KAWA_VIEWER_HEARTH_TREES` |
| `gate.test.mjs` | `index.mjs` imports every `*.test.mjs` |

## ENGINE-GAPS (flagged, not patched)

```
EG-V1  indexScripts last-wins on duplicate line, node and entry ids; no snag. The viewer warns (duplicate_record_id).
EG-V2  The engine exposes no per-line history order for inactive lines. The page lists inactive lines apart from the live text, not interleaved at their old positions.
EG-V3  The saved-repo file format has no engine writer or reader in m3/; replayRepo takes the parsed object. The viewer reads {scripts, streams, repoEvents, seq}.
```
