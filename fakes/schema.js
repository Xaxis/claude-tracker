/**
 * Whether some data is as a JSON Schema says: the places it isn't, each in a
 * line, none when it fits. Only the keywords Overlook's machine-state.schema.json
 * uses; one it doesn't know is an error, so none is passed over.
 */
const NOTES = ['$schema', '$comment', 'description', 'default'];
const kind = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

export function misfits(schema, v, at = '$') {
  const out = [], no = (why) => { out.push(`${at}: ${why}`); };
  for (const [k, want] of Object.entries(schema)) {
    if (NOTES.includes(k)) continue;
    switch (k) {
      case 'type': if (![want].flat().some((t) => t === kind(v) || (t === 'integer' && Number.isInteger(v)))) return [`${at}: ${kind(v)}, not ${want}`]; break;
      case 'enum': if (!want.includes(v)) no(`${v}, not one of ${want}`); break;
      case 'anyOf': if (want.every((s) => misfits(s, v, at).length)) no(want.map((s) => misfits(s, v, at)[0]).join('; or ')); break;
      case 'minLength': if ([...v].length < want) no('too short'); break;
      case 'maxLength': if (v.length > want) no('too long'); break;
      case 'minimum': if (v < want) no(`${v} under ${want}`); break;
      case 'maximum': if (v > want) no(`${v} over ${want}`); break;
      case 'maxItems': if (v.length > want) no(`${v.length} items`); break;
      case 'items': v.forEach((x, i) => out.push(...misfits(want, x, `${at}[${i}]`))); break;
      case 'required': for (const name of want) if (!Object.hasOwn(v, name)) no(`no ${name}`); break;
      case 'properties': for (const [name, s] of Object.entries(want)) if (Object.hasOwn(v, name)) out.push(...misfits(s, v[name], `${at}.${name}`)); break;
      default: throw new Error(`${at}: ${k} is not a keyword this knows`);
    }
  }
  return out;
}
/** What is in the data and not in the schema: it would be dropped there, so it has no reason to leave. */
export function extras(schema, v, at = '$') {
  const s = schema.anyOf?.find((x) => x.type === kind(v)) ?? schema;
  if (Array.isArray(v)) return v.flatMap((x, i) => extras(s.items ?? {}, x, `${at}[${i}]`));
  if (v === null || typeof v !== 'object') return [];
  return Object.entries(v).flatMap(([k, x]) => (s.properties?.[k] ? extras(s.properties[k], x, `${at}.${k}`) : [`${at}.${k}`]));
}
