/**
 * Text from elsewhere - a transcript, another machine - made safe to print. A
 * terminal takes an escape sequence in it as an order: to retitle the window,
 * write the clipboard, or hide what stands before it.
 */
// eslint-disable-next-line no-control-regex
const SEQUENCES = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x9d\x90\x98\x9e\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|\x1b[ -/]*[0-~]/g;

/** Kept as lines: only new lines and tabs are left of what a terminal acts on. */
// eslint-disable-next-line no-control-regex
export const lines = (s) => s.replace(SEQUENCES, '').replace(/[\0-\x08\x0b-\x1f\x7f-\x9f]/g, '');
/** A name, or anything else shown in a line. */
export const line = (s) => lines(s).replace(/[\n\t]+/g, ' ');

/** Every text in some data, made so; what is neither text, list nor plain object is left as it is. */
export function tidy(v, how = line) {
  if (typeof v === 'string') return how(v);
  if (Array.isArray(v)) return v.map((x) => tidy(x, how));
  if (v && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v))) return Object.fromEntries(Object.entries(v).map(([k, x]) => [how(k), tidy(x, how)]));
  return v;
}

/** What this tool prints: its own colours, and no other order. */
// eslint-disable-next-line no-control-regex
export const printed = (s) => s.split(/(\x1b\[[0-9;]*m)/).map((x, i) => (i % 2 ? x : lines(x))).join('');
