/** Test gate for viewer/: index.mjs must import every *.test.mjs in this directory. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

test('gate: viewer/index.mjs imports every *.test.mjs in viewer/', () => {
  const files = readdirSync(here).filter((f) => f.endsWith('.test.mjs')).sort();
  assert.ok(files.includes('gate.test.mjs'));
  const index = readFileSync(join(here, 'index.mjs'), 'utf8');
  const imported = new Set([...index.matchAll(/^\s*import\s+['"]\.\/([^'"]+\.test\.mjs)['"]\s*;?\s*$/gm)].map((m) => m[1]));
  assert.deepEqual(files.filter((f) => !imported.has(f)), []);
  assert.deepEqual([...imported].filter((f) => !files.includes(f)), []);
});
