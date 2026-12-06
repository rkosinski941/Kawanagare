#!/usr/bin/env node
/**
 * KawaNagare viewer CLI. Read-only: it never writes to the repo file.
 *
 * Usage:
 *   node viewer/cli.mjs streams --repo <repo.json>
 *   node viewer/cli.mjs files   --repo <repo.json> --stream <name>
 *   node viewer/cli.mjs lines   --repo <repo.json> --stream <name> --path <file> [--inactive none|stream|all]
 *   node viewer/cli.mjs moves   --repo <repo.json> --stream <name>
 *   node viewer/cli.mjs move    --repo <repo.json> --stream <name> --move <id>
 *   node viewer/cli.mjs line    --repo <repo.json> --stream <name> --line <id>
 *   node viewer/cli.mjs tree    --repo <repo.json> [--stream <name>]
 *   node viewer/cli.mjs html    --repo <repo.json> --out <file.html> [--stream <name>] [--inactive none|stream|all] [--title <text>]
 *
 * JSON commands print canonical JSON (sorted keys, one line) to stdout; add --pretty for
 * indented output. `html` writes the file and prints a canonical JSON receipt.
 * Exit codes: 0 ok, 1 query error (JSON `{"error":{code,message}}` on stderr), 2 usage error.
 */
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  ViewerError,
  fileLines,
  lineInfo,
  listStreams,
  loadRepo,
  moveLines,
  openStreamView,
  streamFiles,
  streamMoves,
  streamTree,
  toJson,
} from './api.mjs';
import { renderHtml } from './html.mjs';

const COMMANDS = {
  streams: { needs: ['repo'], opts: [] },
  files: { needs: ['repo', 'stream'], opts: [] },
  lines: { needs: ['repo', 'stream', 'path'], opts: ['inactive'] },
  moves: { needs: ['repo', 'stream'], opts: [] },
  move: { needs: ['repo', 'stream', 'move'], opts: [] },
  line: { needs: ['repo', 'stream', 'line'], opts: [] },
  tree: { needs: ['repo'], opts: ['stream'] },
  html: { needs: ['repo', 'out'], opts: ['stream', 'inactive', 'title'] },
};

class UsageError extends Error {}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || !COMMANDS[command]) throw new UsageError(`command must be one of: ${Object.keys(COMMANDS).join(', ')}`);
  const spec = COMMANDS[command];
  const allowed = new Set([...spec.needs, ...spec.opts, 'pretty']);
  const args = { command, pretty: false };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (!flag.startsWith('--')) throw new UsageError(`unexpected argument ${flag}`);
    const name = flag.slice(2);
    if (!allowed.has(name)) throw new UsageError(`unknown option --${name} for ${command}`);
    if (name === 'pretty') {
      args.pretty = true;
      continue;
    }
    const value = rest[++i];
    if (value === undefined) throw new UsageError(`--${name} needs a value`);
    args[name] = value;
  }
  for (const name of spec.needs) if (args[name] === undefined) throw new UsageError(`${command} needs --${name}`);
  return args;
}

export function run(args) {
  const repo = loadRepo(args.repo);
  if (args.command === 'streams') return listStreams(repo);
  if (args.command === 'tree') {
    if (args.stream) return streamTree(openStreamView(repo, args.stream));
    return streamTree(repo);
  }
  if (args.command === 'html') {
    const html = renderHtml(repo, args.stream ?? null, { inactive: args.inactive, title: args.title });
    writeFileSync(args.out, html);
    const names = args.stream ? [args.stream] : Object.keys(repo.streams).sort();
    return { schema: 'kawa-viewer/receipt/v1', stream: args.stream ?? null, streams: names, out: args.out, bytes: Buffer.byteLength(html) };
  }
  const ctx = openStreamView(repo, args.stream);
  if (args.command === 'files') return streamFiles(ctx);
  if (args.command === 'lines') return fileLines(ctx, args.path, { inactive: args.inactive });
  if (args.command === 'moves') return streamMoves(ctx);
  if (args.command === 'move') return moveLines(ctx, args.move);
  return lineInfo(ctx, args.line);
}

function render(doc, pretty) {
  const text = toJson(doc);
  return pretty ? JSON.stringify(JSON.parse(text), null, 2) : text;
}

export function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    process.stderr.write(`${toJson({ error: { code: 'usage', message: err.message } })}\n`);
    return 2;
  }
  try {
    process.stdout.write(`${render(run(args), args.pretty)}\n`);
    return 0;
  } catch (err) {
    if (!(err instanceof ViewerError)) throw err;
    process.stderr.write(`${toJson({ error: { code: err.code, message: err.message } })}\n`);
    return 1;
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}
