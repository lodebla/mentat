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
// the contract reruns this script on the integration branch and commits its new epoch file. An epoch is known by its content, not by
// the commit that produced it: the file of an existing epoch is never rewritten or renamed (a ticket's head, then its merge, produce the
// same epoch), and a new epoch takes the number after the last file, so a commit that adds no epoch takes no number.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  epochContentKey, epochFileName, factBranches, hash, rewritesStoredFacts, shapesOf, SNAPSHOT_REPLACED_TYPES,
  type CorpusEpoch, type CorpusEvent, type CorpusJson as Json, type CorpusSchema as Schema,
} from './history-corpus-schema';

function git(...args: string[]): string {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

async function main(): Promise<void> {
  const root = git('rev-parse', '--show-toplevel').trim();
  const branch = process.argv[2] ?? 'integration/mvp';
  const output = join(root, 'tests/fixtures/history-corpus');
  const scratch = join(root, 'packages/contract/node_modules/.history-corpus');
  const dataMigrations = new Set(readdirSync(join(root, 'packages/db/migrations'))
    .filter((name) => rewritesStoredFacts(readFileSync(join(root, 'packages/db/migrations', name), 'utf8'))));
  const commits = git('log', '--first-parent', '--reverse', '--format=%H%x09%cs%x09%s', branch, '--', 'packages/contract/src')
    .trim().split('\n').map((line) => line.split('\t') as [string, string, string]);
  const head = git('log', '-1', '--format=%H%x09%cs%x09%s', 'HEAD').trim().split('\t') as [string, string, string];
  const last = commits[commits.length - 1]![0];
  if (head[0] !== last && git('diff', '--name-only', last, 'HEAD', '--', 'packages/contract/src').trim() !== '') commits.push(head);

  mkdirSync(output, { recursive: true });
  const existing = readdirSync(output).filter((name) => name.endsWith('.json')).sort()
    .map((name) => ({ name, key: epochContentKey(JSON.parse(readFileSync(join(output, name), 'utf8')) as CorpusEpoch) }));
  const seenShapes = new Set<string>();
  const examples = new Map<string, number>();
  for (const [commit, date, subject] of commits) {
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
        for (const fact of facts) if (!examples.has(fact.type)) store(fact.type, 'lean', shapesOf(fact.type, fact.branch).at(-1)!.event);
        continue;
      }
      const shapes = shapesOf(first!.type, first!.branch);

      for (const shape of shapes) {
        const key = hash({ ...shape.event, type: null });
        if (seenShapes.has(key)) continue;
        seenShapes.add(key);
        const owner = [...facts].sort((left, right) => (examples.get(left.type) ?? 0) - (examples.get(right.type) ?? 0))[0]!;
        store(owner.type, shape.variant, { ...shape.event, type: owner.type });
      }
      // A type added to an unchanged shared schema still gets its example.
      for (const fact of facts) if (!examples.has(fact.type)) store(fact.type, 'full', { ...shapes[0]!.event, type: fact.type });
    }
    if (events.length === 0) continue;

    const migrations = git('ls-tree', '--name-only', commit, 'packages/db/migrations/').trim().split('\n')
      .map((path) => path.split('/').pop()!).filter((name) => dataMigrations.has(name));
    const epoch: CorpusEpoch = { commit, subject, date, dataMigrations: migrations, data, events };
    const { name, created } = epochFileName(existing, epochContentKey(epoch));
    if (!created) continue;
    existing.push({ name, key: epochContentKey(epoch) });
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
