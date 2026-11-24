import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { epochContentKey, epochFileName, type CorpusEpoch } from './history-corpus-schema';

const directory = fileURLToPath(new URL('../../../tests/fixtures/history-corpus', import.meta.url));
const existing = readdirSync(directory).filter((name) => name.endsWith('.json')).sort()
  .map((name) => ({ name, key: epochContentKey(JSON.parse(readFileSync(join(directory, name), 'utf8')) as CorpusEpoch) }));

describe('history corpus epoch files', () => {
  it('an epoch generated again keeps its file, whichever commit produces it (a ticket head, then its merge)', () => {
    for (const { name, key } of existing) expect(epochFileName(existing, key)).toEqual({ name, created: false });
  });

  it('a new epoch takes the number after the last file and a name from its content: commits that add no epoch take no number', () => {
    const epoch = { data: { a1: { value: 1 } }, events: [{ type: 'example', variant: 'full', data: 'a1' }] };
    const key = epochContentKey(epoch);
    expect(epochContentKey({ ...epoch, commit: 'ticket-head' } as Pick<CorpusEpoch, 'data' | 'events'>)).toBe(key);
    const last = Math.max(...existing.map(({ name }) => Number(name.slice(0, 3))));
    expect(epochFileName(existing, key)).toEqual({ name: `${String(last + 1).padStart(3, '0')}-${key.slice(0, 8)}.json`, created: true });
    expect(epochFileName([], key)).toEqual({ name: `001-${key.slice(0, 8)}.json`, created: true });
  });
});
