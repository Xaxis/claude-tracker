import assert from 'node:assert/strict';
import fs from 'node:fs';

/** Keys and types; a list is what its members are, whichever and however many. */
const shape = (v) => (Array.isArray(v) ? [...new Set(v.map((x) => JSON.stringify(shape(x))))].sort()
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, shape(v[k])])) : v === null ? 'null' : typeof v);

/**
 * The exchanges a test kept, by name, held against the file other programs
 * build from: the same ones, each still of the shape there. UPDATE_FIXTURES=1
 * writes the file again.
 */
export function holds(file, kept) {
  if (process.env.UPDATE_FIXTURES) fs.writeFileSync(file, `${JSON.stringify(kept, null, 2)}\n`);
  const there = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(kept).sort(), Object.keys(there).sort());
  for (const k of Object.keys(kept)) assert.deepEqual(shape({ ...kept[k], path: '' }), shape({ ...there[k], path: '' }), `${k}: not the shape in the fixture. If that is meant, UPDATE_FIXTURES=1, and tell whoever reads it`);
}
