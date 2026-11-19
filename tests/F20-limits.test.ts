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
it('accepts a configured Tutor correction budget and rejects zero', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mentat-tutor-limits-'));
  const file = join(dir, 'limits.json');
  const limits = { modelSilenceMs: 1000, repositorySilenceMs: 2000, repositoryMaxFiles: 10, repositoryMaxTextBytes: 200, roadmapRestarts: 1, workerConcurrency: 4, workerInteractiveReserved: 1 };
  try {
    writeFileSync(file, JSON.stringify({ ...limits, tutorCorrections: 2 }));
    expect(readLimits(file).tutorCorrections).toBe(2);
    writeFileSync(file, JSON.stringify({ ...limits, tutorCorrections: 0 }));
    expect(() => readLimits(file)).toThrow();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('configures the Tutor partial-text checkpoint interval with a one-second default', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mentat-stream-limits-'));
  const file = join(dir, 'limits.json');
  const limits = { modelSilenceMs: 1000, repositorySilenceMs: 2000, repositoryMaxFiles: 10, repositoryMaxTextBytes: 200, roadmapRestarts: 1, workerConcurrency: 4, workerInteractiveReserved: 1 };
  try {
    writeFileSync(file, JSON.stringify(limits));
    expect(readLimits(file).tutorPartialSaveMs).toBe(1000);
    writeFileSync(file, JSON.stringify({ ...limits, tutorPartialSaveMs: 250 }));
    expect(readLimits(file).tutorPartialSaveMs).toBe(250);
    for (const invalid of [0, -1, 1.5, '1000']) {
      writeFileSync(file, JSON.stringify({ ...limits, tutorPartialSaveMs: invalid }));
      expect(() => readLimits(file)).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


it('loads installation limits independently of the working directory', () => {
  const cwd = process.cwd();
  const override = process.env.MENTAT_LIMITS_FILE;
  try {
    delete process.env.MENTAT_LIMITS_FILE;
    process.chdir(tmpdir());
    expect(readLimits().workerConcurrency).toBeGreaterThan(0);
  } finally {
    process.chdir(cwd);
    if (override !== undefined) process.env.MENTAT_LIMITS_FILE = override;
  }
});
it('accepts a configured compaction threshold of at least two entries and defaults it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mentat-compaction-limits-'));
  const file = join(dir, 'limits.json');
  const limits = { modelSilenceMs: 1000, repositorySilenceMs: 2000, repositoryMaxFiles: 10, repositoryMaxTextBytes: 200, roadmapRestarts: 1, workerConcurrency: 4, workerInteractiveReserved: 1 };
  try {
    writeFileSync(file, JSON.stringify(limits));
    expect(readLimits(file).compactionThresholdEntries).toBe(60);
    writeFileSync(file, JSON.stringify({ ...limits, compactionThresholdEntries: 6 }));
    expect(readLimits(file).compactionThresholdEntries).toBe(6);
    for (const invalid of [1, 0, 2.5, '6']) {
      writeFileSync(file, JSON.stringify({ ...limits, compactionThresholdEntries: invalid }));
      expect(() => readLimits(file)).toThrow();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
