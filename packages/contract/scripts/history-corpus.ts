// Regenerates the history corpus (tests/fixtures/history-corpus): for every merge of the integration branch that changed the contract,
// the project facts that contract allowed, built from the contract source of that merge, plus the current HEAD when its contract
// differs from the last of them (the epoch a ticket adds before its merge). Run from the repository root:
//
//   pnpm exec tsx packages/contract/scripts/history-corpus.ts [<integration branch, default integration/mvp>]
//
// Each fact type gets, per merge, the shapes its schema then admitted that the corpus does not hold yet: every optional field
// present ("full"), only the required ones ("lean"), and one shape per union branch ("branch-N"). Types sharing the same data schema
// share the shapes (each shape is stored once, under the type with the fewest examples), so every type ever defined has at least
// one example and every stored shape is distinct; the facts whose payload the reading path replaces with the current snapshot get one
// example each. The corpus test (tests/history-corpus.test.ts) replays them against the current reading path; a merge that changes
// the contract reruns this script on the integration branch (the existing epochs come out unchanged) and commits its new epoch file.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { FormatRegistry } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import '../src/formats';
import type { CorpusEpoch, CorpusEvent, CorpusJson as Json } from './history-corpus-schema';

type Schema = { readonly [key: string]: unknown };

/** The facts whose payload the reading path replaces with the current project snapshot: their stored data is never read. */
const SNAPSHOT_REPLACED_TYPES = ['project_creation_accepted', 'project_created', 'project_archived', 'project_creation_failed'];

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
    const candidates = format === 'uuid' ? [uuid] : [...STRING_CANDIDATES, uuid];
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
function factBranches(schema: Schema): { type: string; branch: Schema }[] {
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

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

async function main(): Promise<void> {
  const root = git('rev-parse', '--show-toplevel').trim();
  const branch = process.argv[2] ?? 'integration/mvp';
  const output = join(root, 'tests/fixtures/history-corpus');
  const scratch = join(root, 'packages/contract/node_modules/.history-corpus');
  const dataMigrations = new Set(readdirSync(join(root, 'packages/db/migrations'))
    .filter((name) => /UPDATE\s+project_events\b/.test(readFileSync(join(root, 'packages/db/migrations', name), 'utf8'))));
  const commits = git('log', '--first-parent', '--reverse', '--format=%H%x09%cs%x09%s', branch, '--', 'packages/contract/src')
    .trim().split('\n').map((line) => line.split('\t') as [string, string, string]);
  const head = git('log', '-1', '--format=%H%x09%cs%x09%s', 'HEAD').trim().split('\t') as [string, string, string];
  const last = commits[commits.length - 1]![0];
  if (head[0] !== last && git('diff', '--name-only', last, 'HEAD', '--', 'packages/contract/src').trim() !== '') commits.push(head);

  rmSync(output, { recursive: true, force: true });
  mkdirSync(output, { recursive: true });
  const seenShapes = new Set<string>();
  const examples = new Map<string, number>();
  let epochIndex = 0;
  for (const [commit, date, subject] of commits) {
    epochIndex += 1;
    const directory = join(scratch, commit);
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true });
    execFileSync('sh', ['-c', `git archive ${commit} packages/contract/src | tar -x -C ${JSON.stringify(directory)}`], { cwd: root });
    const contract = await import(pathToFileURL(join(directory, 'packages/contract/src/index.ts')).href) as { ProjectEventSchema: Schema };

    // Types sharing a data schema share its shapes; the facts whose payload is replaced on reading form their own group.
    const groups = new Map<string, { type: string; branch: Schema }[]>();
    for (const fact of factBranches(contract.ProjectEventSchema)) {
      const key = `${SNAPSHOT_REPLACED_TYPES.includes(fact.type) ? 'replaced' : 'stored'}:${JSON.stringify((fact.branch.properties as Record<string, Schema>).data)}`;
      groups.set(key, [...(groups.get(key) ?? []), fact]);
    }

    const data: Record<string, Json> = {};
    const events: CorpusEvent[] = [];
    const store = (owner: string, variant: string, event: Record<string, Json>) => {
      examples.set(owner, (examples.get(owner) ?? 0) + 1);
      const { sessionId, causedBy, refs, supportDeletionNote, data: payload } = event;
      const dataKey = hash(payload);
      data[dataKey] = payload!;
      events.push({
        type: owner,
        variant,
        ...(typeof sessionId === 'string' ? { sessionId } : {}),
        ...(typeof causedBy === 'string' ? { causedBy } : {}),
        ...(refs && typeof refs === 'object' && !Array.isArray(refs) ? { refs: refs as Record<string, string> } : {}),
        ...(supportDeletionNote ? { supportDeleted: true } : {}),
        data: dataKey,
      });
    };
    for (const facts of groups.values()) {
      const [first] = facts;
      // The payload of these facts is never read: one example per type is enough.
      if (SNAPSHOT_REPLACED_TYPES.includes(first!.type)) {
        for (const fact of facts) if (!examples.has(fact.type)) store(fact.type, 'lean', shapeOf(fact.type, fact.branch, 'lean', 0).event);
        continue;
      }
      const shapes: { variant: string; event: Record<string, Json> }[] = [];
      const full = shapeOf(first!.type, first!.branch, 'full', 0);
      shapes.push({ variant: 'full', event: full.event });
      for (let index = 1, arity = full.maxArity; index < arity; index += 1) {
        const next = shapeOf(first!.type, first!.branch, 'full', index);
        arity = Math.max(arity, next.maxArity);
        shapes.push({ variant: `branch-${index}`, event: next.event });
      }
      shapes.push({ variant: 'lean', event: shapeOf(first!.type, first!.branch, 'lean', 0).event });

      for (const shape of shapes) {
        const key = hash({ ...shape.event, type: null });
        if (seenShapes.has(key)) continue;
        seenShapes.add(key);
        const owner = [...facts].sort((left, right) => (examples.get(left.type) ?? 0) - (examples.get(right.type) ?? 0))[0]!;
        store(owner.type, shape.variant, { ...shape.event, type: owner.type });
      }
      // A type added to an unchanged shared schema still gets its example.
      for (const fact of facts) if (!examples.has(fact.type)) store(fact.type, 'full', { ...full.event, type: fact.type });
    }
    if (events.length === 0) continue;

    const migrations = git('ls-tree', '--name-only', commit, 'packages/db/migrations/').trim().split('\n')
      .map((path) => path.split('/').pop()!).filter((name) => dataMigrations.has(name));
    const epoch: CorpusEpoch = { commit, subject, date, dataMigrations: migrations, data, events };
    const name = `${String(epochIndex).padStart(3, '0')}-${commit.slice(0, 8)}.json`;
    const lines = (entries: string[]) => entries.map((entry) => `  ${entry}`).join(',\n');
    writeFileSync(join(output, name), [
      `{"commit":${JSON.stringify(commit)},"subject":${JSON.stringify(subject)},"date":${JSON.stringify(date)},"dataMigrations":${JSON.stringify(migrations)},`,
      ' "data":{',
      lines(Object.entries(epoch.data).map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`)),
      ' },',
      ' "events":[',
      lines(epoch.events.map((event) => JSON.stringify(event))),
      ' ]}',
      '',
    ].join('\n'));
    console.log(`${name} ${events.length} facts ${Object.keys(data).length} payloads`);
  }
  rmSync(scratch, { recursive: true, force: true });
  console.log([...examples].map(([type, count]) => `${type}=${count}`).join(' '));
}

await main();
