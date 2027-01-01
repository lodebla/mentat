// The history corpus (tests/fixtures/history-corpus): its file format, and the shapes a contract admits for each fact type, shared by
// the generator (history-corpus.ts, over the contract of every epoch) and the corpus test (over the current contract).
import { createHash } from 'node:crypto';
import { FormatRegistry, type TSchema } from '@sinclair/typebox';
import { Value, ValueErrorType } from '@sinclair/typebox/value';
import { ProjectEventSchema } from '../src/index';

export type CorpusJson = null | boolean | number | string | CorpusJson[] | { [key: string]: CorpusJson };

export interface CorpusEvent {
  readonly type: string;
  /** `full` (every optional field), `lean` (only the required ones) or `branch-N` (the N-th branch of every union). */
  readonly variant: string;
  readonly sessionId?: string;
  readonly causedBy?: string;
  readonly refs?: Record<string, string>;
  readonly supportDeleted?: boolean;
  /** Key of the payload in the epoch's `data`. */
  readonly data: string;
}

export interface CorpusEpoch {
  /** The merge of the integration branch whose contract allowed these facts. */
  readonly commit: string;
  readonly subject: string;
  readonly date: string;
  /** Migrations rewriting stored facts that existed at this merge: later ones ran over the facts this epoch wrote. */
  readonly dataMigrations: readonly string[];
  readonly data: Record<string, CorpusJson>;
  readonly events: readonly CorpusEvent[];
}

/** What an epoch is: its facts and payloads, never the commit that produced them (a ticket's head first, then its merge). */
export function epochContentKey(epoch: Pick<CorpusEpoch, 'data' | 'events'>): string {
  return hash({ data: epoch.data, events: epoch.events });
}

/**
 * The file of a generated epoch: an existing file with the same content keeps its name; a new epoch takes the number after the last
 * file and the start of its content key, so a commit that adds no epoch takes no number and a regeneration renames nothing.
 */
export function epochFileName(existing: readonly { readonly name: string; readonly key: string }[], key: string): { name: string; created: boolean } {
  const kept = existing.find((entry) => entry.key === key);
  if (kept) return { name: kept.name, created: false };
  const last = Math.max(0, ...existing.map(({ name }) => Number.parseInt(name.slice(0, 3), 10)).filter(Number.isFinite));
  return { name: `${String(last + 1).padStart(3, '0')}-${key.slice(0, 8)}.json`, created: true };
}

/** The errors of `value` against `schema`; a failed union reports the errors of its closest branch instead of «Expected union value». */
function explain(schema: TSchema, value: unknown, at: string): string[] {
  return [...Value.Errors(schema, value)].flatMap((error) => {
    const branches: TSchema[] | undefined = error.schema.anyOf;
    if (!branches || error.type !== ValueErrorType.Union) return [`${at}${error.path || '/'}: ${error.message}`];
    return branches.map((branch) => explain(branch, error.value, `${at}${error.path}`))
      .reduce((closest, errors) => (errors.length < closest.length ? errors : closest));
  });
}

/**
 * Why a stored fact fails the current schema of its type (diagnostics only). The fact is checked as stored, before the reading
 * path's normalizations: errors on fields those normalizations supply (`kind` of a session, `mode` of a review, removed selection
 * fields) are not the cause.
 */
export function currentSchemaErrors(event: { readonly type: string }): string[] {
  const branch = ProjectEventSchema.anyOf.find((candidate) => candidate.properties.type.const === event.type);
  if (!branch) return [`${event.type} is not a type of the current contract`];
  return explain(branch, event, '').slice(0, 6);
}

export type CorpusSchema = { readonly [key: string]: unknown };
type Schema = CorpusSchema;
type Json = CorpusJson;

/** The facts whose payload the reading path replaces with the current project snapshot: their stored data is never read. */
export const SNAPSHOT_REPLACED_TYPES = ['project_creation_accepted', 'project_created', 'project_archived', 'project_creation_failed'];

const STRING_CANDIDATES = [
  'corpus', 'learner', 'src/corpus.ts', '2026-01-02T03:04:05.000Z', '2026-01-02', 'https://example.test/corpus',
  'corpus@example.test', 'a'.repeat(40), 'a'.repeat(64), 'Y29ycHVz', '08:30', '1',
];

class ShapeGenerator {
  private uuids = 0;
  maxArity = 1;

  constructor(private readonly mode: 'full' | 'lean', private readonly branch: number) {}

  private uuid(): string {
    this.uuids += 1;
    return `0190f3a2-7b1c-7d4e-8f00-${this.uuids.toString(16).padStart(12, '0')}`;
  }

  private string(schema: Schema, path: string): string {
    const format = schema.format as string | undefined;
    const pattern = schema.pattern === undefined ? undefined : new RegExp(schema.pattern as string);
    const minLength = (schema.minLength as number | undefined) ?? 0;
    const maxLength = schema.maxLength as number | undefined;
    const fits = (value: string) => value.length >= minLength && (maxLength === undefined || value.length <= maxLength)
      && (pattern === undefined || pattern.test(value)) && (format === undefined || FormatRegistry.Get(format)?.(value) === true);
    const uuid = this.uuid();
    const candidates = format === 'uuid' ? [uuid] : [...STRING_CANDIDATES, uuid, 'tool_corpus__corpus'];
    for (const candidate of candidates) {
      const padded = candidate.length < minLength ? candidate + 'x'.repeat(minLength - candidate.length) : candidate;
      const sized = maxLength === undefined ? padded : padded.slice(0, maxLength);
      if (fits(sized)) return sized;
    }
    throw new Error(`No corpus string fits ${path}: ${JSON.stringify(schema)}`);
  }

  value(schema: Schema, path: string): Json {
    if ('const' in schema) return schema.const as Json;
    if (Array.isArray(schema.anyOf)) {
      const branches = schema.anyOf as Schema[];
      this.maxArity = Math.max(this.maxArity, branches.length);
      const index = this.mode === 'lean' ? 0 : Math.min(this.branch, branches.length - 1);
      return this.value(branches[index]!, `${path}|${index}`);
    }
    if (Array.isArray(schema.allOf)) {
      return Object.assign({}, ...(schema.allOf as Schema[]).map((part, index) => this.value(part, `${path}&${index}`) as object)) as Json;
    }
    if (Array.isArray(schema.enum)) return schema.enum[0] as Json;
    switch (schema.type) {
      case 'object': return this.object(schema, path);
      case 'array': {
        if (Array.isArray(schema.items)) return (schema.items as Schema[]).map((item, index) => this.value(item, `${path}[${index}]`));
        const minItems = (schema.minItems as number | undefined) ?? 0;
        const maxItems = (schema.maxItems as number | undefined) ?? Number.POSITIVE_INFINITY;
        const count = Math.min(maxItems, this.mode === 'full' ? Math.max(1, minItems) : minItems);
        return Array.from({ length: count }, (_, index) => this.value(schema.items as Schema, `${path}[${index}]`));
      }
      case 'string': return this.string(schema, path);
      case 'integer':
      case 'number': {
        const minimum = schema.minimum as number | undefined;
        const exclusiveMinimum = schema.exclusiveMinimum as number | undefined;
        const base = minimum ?? (exclusiveMinimum === undefined ? 1 : exclusiveMinimum + 1);
        const maximum = schema.maximum as number | undefined;
        return maximum !== undefined && maximum < base ? maximum : base;
      }
      case 'boolean': return this.mode === 'full';
      case 'null': return null;
      case undefined: return {};
      default: throw new Error(`Unsupported schema type at ${path}: ${String(schema.type)}`);
    }
  }

  private object(schema: Schema, path: string): Json {
    const required = new Set((schema.required as string[] | undefined) ?? []);
    const result: Record<string, Json> = {};
    for (const [key, property] of Object.entries((schema.properties as Record<string, Schema> | undefined) ?? {})) {
      if (required.has(key) || this.mode === 'full') result[key] = this.value(property, `${path}.${key}`);
    }
    const patterns = Object.entries((schema.patternProperties as Record<string, Schema> | undefined) ?? {});
    const [keyPattern, valueSchema] = patterns[0] ?? [];
    if (keyPattern !== undefined && valueSchema !== undefined && (this.mode === 'full' || ((schema.minProperties as number | undefined) ?? 0) > 0)) {
      const key = this.string({ type: 'string', minLength: 1, pattern: keyPattern }, `${path}{key}`);
      result[key] = this.value(valueSchema, `${path}.${key}`);
    }
    return result;
  }
}

/** The fact types of a historical `ProjectEventSchema`, with the branch that defines each. */
export function factBranches(schema: Schema): { type: string; branch: Schema }[] {
  const branches = Array.isArray(schema.anyOf) ? schema.anyOf as Schema[] : [schema];
  return branches.flatMap((branch) => {
    const typeSchema = (branch.properties as Record<string, Schema>).type!;
    const types = 'const' in typeSchema ? [typeSchema.const as string] : (typeSchema.anyOf as Schema[]).map((entry) => entry.const as string);
    return types.map((type) => ({ type, branch }));
  });
}

function shapeOf(type: string, branch: Schema, mode: 'full' | 'lean', index: number): { event: Record<string, Json>; maxArity: number } {
  const generator = new ShapeGenerator(mode, index);
  const properties = { ...(branch.properties as Record<string, Schema>), type: { const: type } };
  const event = generator.value({ ...branch, properties }, type) as Record<string, Json>;
  if (!Value.Check(branch as never, event)) {
    const errors = [...Value.Errors(branch as never, event)].slice(0, 3).map((error) => `${error.path}: ${error.message}`);
    throw new Error(`The ${mode}/${index} shape of ${type} does not satisfy its own schema: ${errors.join('; ')}`);
  }
  return { event, maxArity: generator.maxArity };
}

/**
 * The shapes `branch` admits for `type`: every optional field present (`full`), the N-th branch of every union (`branch-N`), only the
 * required fields (`lean`, last). Deterministic: the same schema always gives the same shapes.
 */
export function shapesOf(type: string, branch: Schema): { variant: string; event: Record<string, Json> }[] {
  const full = shapeOf(type, branch, 'full', 0);
  const shapes = [{ variant: 'full', event: full.event }];
  for (let index = 1, arity = full.maxArity; index < arity; index += 1) {
    const next = shapeOf(type, branch, 'full', index);
    arity = Math.max(arity, next.maxArity);
    shapes.push({ variant: `branch-${index}`, event: next.event });
  }
  shapes.push({ variant: 'lean', event: shapeOf(type, branch, 'lean', 0).event });
  return shapes;
}

/** The key of a stored payload in an epoch's `data`. */
export function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

const withoutComments = (sql: string) => sql.replace(/--[^\n]*/g, '');

/** Whether a migration rewrites stored facts: the epochs record these, and the corpus test replays them where they ran. */
export function rewritesStoredFacts(sql: string): boolean {
  return /UPDATE\s+project_events\b/i.test(withoutComments(sql));
}

/**
 * The statements of a fact-rewriting migration, each a plain `UPDATE project_events …`. A rewrite the corpus test cannot replay on its
 * own (inside `WITH …`, a `$$` body or any other statement) throws, rather than being skipped.
 */
export function storedFactRewrites(name: string, sql: string): string[] {
  const plain = withoutComments(sql);
  const fail = (statement: string) => {
    throw new Error(`Migration ${name} rewrites stored facts in a statement the corpus test cannot replay (only plain «UPDATE project_events …;» statements): ${statement.trim().slice(0, 200)}`);
  };
  const body = plain.split('$$').find((segment, index) => index % 2 === 1 && rewritesStoredFacts(segment));
  if (body !== undefined) fail(body);
  const statements = plain.split(/;\s*(?:\n|$)/).map((statement) => statement.trim()).filter((statement) => rewritesStoredFacts(statement));
  const unsupported = statements.find((statement) => !/^UPDATE\s+project_events\b/i.test(statement));
  if (unsupported !== undefined) fail(unsupported);
  return statements;
}
