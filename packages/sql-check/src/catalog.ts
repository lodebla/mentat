import pg, { type Client } from 'pg';

/**
 * What the checker knows about Postgres types and the JS values `pg` makes of them.
 *
 * Results: the JS category of a column is not a hand-written map. It comes from the text parser that the installed `pg` really uses for
 * the type (`pg.types.getTypeParser`), applied to a sample literal. A type without a parser arrives as a string; a type with a parser but
 * no sample here is reported as unsupported, never guessed. The repository installs no custom parser (no `setTypeParser`, no `types` in
 * query configs: the checker marks a config with `types` unchecked).
 *
 * Parameters: `pg` serializes values with `prepareValue` (`pg/lib/utils.js`): null/undefined → NULL, Buffer → bytes, Date → timestamp
 * text, array → Postgres array literal, other object → JSON, anything else → `String(value)`. A rule lists the JS categories accepted for
 * a Postgres type; a value outside it is either a runtime incompatibility (its serialization is never valid input for the type) or project
 * policy (it may parse, but the code should not rely on it).
 */

export type JsCategory = 'string' | 'number' | 'boolean' | 'bigint' | 'Date' | 'Buffer' | 'array' | 'object';

export interface PgType {
  readonly oid: number;
  readonly name: string;
  /** `typtype`: b base, d domain, e enum, c composite, r range, p pseudo. */
  readonly kind: string;
  /** `typcategory`: A array, B boolean, D date/time, E enum, N numeric, S string, T timespan, U user-defined… */
  readonly category: string;
  readonly base: number;
  /** `typelem` of an array type. */
  readonly element: number;
}

export interface Catalog {
  readonly types: ReadonlyMap<number, PgType>;
  /** `${table oid}:${attnum}` → whether the column admits NULL. */
  readonly nullable: ReadonlyMap<string, boolean>;
}

export async function readCatalog(client: Client): Promise<Catalog> {
  const types = await client.query<{ oid: number; name: string; kind: string; category: string; base: number; element: number }>(
    `SELECT oid::int AS oid, typname::text AS name, typtype::text AS kind, typcategory::text AS category, typbasetype::int AS base,
            typelem::int AS element
     FROM pg_type`,
  );
  const columns = await client.query<{ relid: number; attnum: number; not_null: boolean }>(
    `SELECT a.attrelid::int AS relid, a.attnum::int AS attnum, a.attnotnull AS not_null
     FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
     WHERE c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped`,
  );
  return {
    types: new Map(types.rows.map((row) => [row.oid, row])),
    nullable: new Map(columns.rows.map((row) => [`${row.relid}:${row.attnum}`, !row.not_null])),
  };
}

/** A domain stands for its base type, both on the wire and in the parsers. */
function baseOf(catalog: Catalog, oid: number): number {
  for (let current = oid, hops = 0; hops < 10; hops++) {
    const type = catalog.types.get(current);
    if (!type || type.kind !== 'd') return current;
    current = type.base;
  }
  return oid;
}

export function typeName(catalog: Catalog, oid: number): string {
  return catalog.types.get(oid)?.name ?? `oid ${oid}`;
}

/** Sample text values for the scalar types the installed `pg` parses; the parser's output on them is the category. */
const PARSER_SAMPLES: Readonly<Record<number, string>> = {
  16: 't', 17: '\\x00', 20: '1', 21: '1', 23: '1', 26: '1', 700: '1.5', 701: '1.5',
  600: '(1,2)', 718: '<(1,2),3>', 1082: '2026-01-02', 1114: '2026-01-02 03:04:05', 1184: '2026-01-02 03:04:05+00', 1186: '1 day',
};

const JSON_TYPES: Readonly<Record<string, true>> = { json: true, jsonb: true };
const noParse = pg.types.getTypeParser(pg.types.builtins.TEXT, 'text');

function categoryOf(value: unknown): JsCategory | undefined {
  if (Buffer.isBuffer(value)) return 'Buffer';
  if (value instanceof Date) return 'Date';
  if (Array.isArray(value)) return 'array';
  switch (typeof value) {
    case 'string': return 'string';
    case 'number': return 'number';
    case 'boolean': return 'boolean';
    case 'bigint': return 'bigint';
    case 'object': return value === null ? undefined : 'object';
    default: return undefined;
  }
}

export type ResultKind =
  /** `element`: for an array, what its parser makes of each element. */
  | { readonly kind: 'value'; readonly category: JsCategory; readonly element?: ResultKind }
  /** json/jsonb: `JSON.parse` can give any JS value, so the declared type is not compared. */
  | { readonly kind: 'json' }
  | { readonly kind: 'unsupported'; readonly reason: string };

/** What a column of type `oid` becomes in JS, by the parser of the installed `pg`. */
export function resultKind(catalog: Catalog, oid: number): ResultKind {
  const base = baseOf(catalog, oid);
  const type = catalog.types.get(base);
  if (JSON_TYPES[type?.name ?? '']) return { kind: 'json' };
  const parser = pg.types.getTypeParser(base, 'text');
  if (parser === noParse) return { kind: 'value', category: 'string' };
  if (type?.category === 'A' && type.element) return arrayKind(catalog, base, type.element, parser);
  const sample = PARSER_SAMPLES[base];
  if (sample === undefined) return { kind: 'unsupported', reason: `pg parses ${typeName(catalog, base)} with a parser the checker has no sample for` };
  const category = categoryOf(parser(sample));
  return category ? { kind: 'value', category } : { kind: 'unsupported', reason: `pg parses ${typeName(catalog, base)} into an unclassified value` };
}

/** An array parsed by `pg`: its element category from the array parser applied to a one-element array of the element's sample. */
function arrayKind(catalog: Catalog, oid: number, elementOid: number, parser: (text: string) => unknown): ResultKind {
  const elementBase = baseOf(catalog, elementOid);
  if (JSON_TYPES[catalog.types.get(elementBase)?.name ?? '']) return { kind: 'value', category: 'array', element: { kind: 'json' } };
  const sample = PARSER_SAMPLES[elementBase] ?? (pg.types.getTypeParser(elementBase, 'text') === noParse ? 'a' : undefined);
  const unsupported = (reason: string): ResultKind => ({ kind: 'value', category: 'array', element: { kind: 'unsupported', reason } });
  if (sample === undefined) return unsupported(`pg parses the elements of ${typeName(catalog, oid)} with a parser the checker has no sample for`);
  let parsed: unknown;
  try {
    parsed = parser(`{"${sample.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"}`);
  } catch {
    return unsupported(`pg could not parse a sample of ${typeName(catalog, oid)}`);
  }
  const category = Array.isArray(parsed) && parsed.length === 1 ? categoryOf(parsed[0]) : undefined;
  if (!Array.isArray(parsed)) return { kind: 'unsupported', reason: `pg parses ${typeName(catalog, oid)} into a non-array value` };
  return category ? { kind: 'value', category: 'array', element: { kind: 'value', category } } : unsupported(`pg parses the elements of ${typeName(catalog, oid)} into unclassified values`);
}

export type ParamRule =
  | { readonly kind: 'rule'; readonly accepts: ReadonlySet<JsCategory>; readonly runtimeInvalid: ReadonlySet<JsCategory> }
  /** Every JS value serializes to valid input (text and the like): nothing to compare. */
  | { readonly kind: 'any' }
  | { readonly kind: 'unsupported'; readonly reason: string };

const rule = (accepts: JsCategory[], runtimeInvalid: JsCategory[]): ParamRule => ({ kind: 'rule', accepts: new Set(accepts), runtimeInvalid: new Set(runtimeInvalid) });
const NOT_A_SCALAR: JsCategory[] = ['Date', 'array', 'object', 'Buffer'];
const SMALL_NUMBERS = rule(['number', 'bigint'], ['boolean', ...NOT_A_SCALAR]);
const LARGE_NUMBERS = rule(['number', 'bigint', 'string'], ['boolean', ...NOT_A_SCALAR]);
const BOOLEAN = rule(['boolean'], NOT_A_SCALAR);
const DATE_TIME = rule(['Date', 'string'], ['number', 'bigint', 'boolean', 'array', 'object', 'Buffer']);
const INTERVAL = rule(['string', 'number', 'object'], ['boolean', 'Date', 'array', 'Buffer']);
const UUID = rule(['string'], ['number', 'bigint', 'boolean', 'Date', 'array', 'object', 'Buffer']);
// A JS array becomes a Postgres array literal (`{1,2}`), a Date unquoted timestamp text, a Buffer `\x…`: none of them JSON.
const JSON_VALUE = rule(['string', 'number', 'bigint', 'boolean', 'object'], ['array', 'Date', 'Buffer']);
const BYTES = rule(['Buffer', 'string'], ['Date', 'array', 'object']);
const ENUM = rule(['string'], ['Date', 'array', 'object', 'Buffer']);
const ARRAY = rule(['array', 'string'], ['number', 'bigint', 'boolean', 'Date', 'object', 'Buffer']);

/** The JS categories a parameter of type `oid` may receive. */
export function paramRule(catalog: Catalog, oid: number): ParamRule {
  const base = baseOf(catalog, oid);
  const type = catalog.types.get(base);
  if (!type) return { kind: 'unsupported', reason: `unknown type oid ${oid}` };
  switch (base) {
    case 21: case 23: case 26: case 700: case 701: return SMALL_NUMBERS;
    case 20: case 1700: return LARGE_NUMBERS;
    case 16: return BOOLEAN;
    case 1186: return INTERVAL;
    case 2950: return UUID;
    case 114: case 3802: return JSON_VALUE;
    case 17: return BYTES;
  }
  switch (type.category) {
    case 'D': return DATE_TIME;
    case 'E': return ENUM;
    case 'A': return ARRAY;
    case 'S': return { kind: 'any' };
  }
  return { kind: 'unsupported', reason: `no parameter rule for ${type.name}` };
}
