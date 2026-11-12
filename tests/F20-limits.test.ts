import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readLimits } from '../packages/instance/src/limits';

it('loads reversible operator limits and rejects invalid values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mentat-limits-'));
  const file = join(dir, 'limits.json');
  try {
    writeFileSync(file, JSON.stringify({ modelSilenceMs: 1000, repositorySilenceMs: 2000, repositoryMaxFiles: 10, repositoryMaxTextBytes: 200, roadmapRestarts: 1, workerConcurrency: 4, workerInteractiveReserved: 1 }));
    expect(readLimits(file)).toMatchObject({ modelSilenceMs: 1000, repositoryMaxFiles: 10 });
    writeFileSync(file, '{}');
    expect(() => readLimits(file)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
