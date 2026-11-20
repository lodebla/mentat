import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readLimits } from '../packages/instance/src/limits';

const shipped = JSON.parse(readFileSync(new URL('../config/limits.json', import.meta.url), 'utf8')) as Record<string, unknown>;

it('ships the history defaults of the ticket: 10 results, 20 entries, a 300-character excerpt', () => {
  expect(readLimits().history).toMatchObject({ searchDefault: 10, readDefault: 20, excerptCharacters: 300 });
});

it('lets an operator change the history limits, filling in the ones left out, and rejects invalid ones', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mentat-history-limits-'));
  const file = join(dir, 'limits.json');
  const write = (history: unknown) => writeFileSync(file, JSON.stringify({ ...shipped, history }));
  try {
    write({ searchDefault: 3, readDefault: 5 });
    expect(readLimits(file).history).toMatchObject({ searchDefault: 3, readDefault: 5, listSessionsDefault: 10, excerptCharacters: 300 });
    write({});
    expect(readLimits(file).history.readMax).toBe(100);
    for (const invalid of [{ searchDefault: 0 }, { readDefault: 1.5 }, { excerptCharacters: -1 }, { searchDefault: 80 }, { readDefault: 500 }, { listSessionsDefault: 100 }]) {
      write(invalid);
      expect(() => readLimits(file), JSON.stringify(invalid)).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
