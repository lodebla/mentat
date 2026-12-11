import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildMemoryPolicy } from '../../db/src/memory-policies';
import { rolePromptRevisions } from '../../llm/src/prompt-revisions';
import { readTestMode, testModeStartupLine, testModeStatus } from './test-mode';

const root = resolve(import.meta.dirname, '../../..');
const PRODUCT_SWITCHES = ['PROMPT_REVISIONS', 'RULE_REVISION', 'REVIEWER_PROMPT_VERSION', 'MEMORY_POLICY', 'TELEMETRY_INFORMATION_VERSION', 'ARTIFACT_CHECKER', 'TARGETS_COVERED'];

function productSources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name.startsWith('.next') ? [] : productSources(path);
    return /\.(ts|tsx|mts)$/.test(entry.name) && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

describe('B-TESTMODE: the test-mode switches', () => {
  it('are read only by packages/instance/src/test-mode.ts (the test harness that sets them aside)', () => {
    const access = new RegExp(`(\\.|\\[['"])MENTAT_TEST_(${PRODUCT_SWITCHES.join('|')})\\b`);
    const readers = [...productSources(join(root, 'apps')), ...productSources(join(root, 'packages'))]
      .map((path) => relative(root, path))
      .filter((path) => !path.startsWith('packages/testing/') && access.test(readFileSync(join(root, path), 'utf8')));
    expect(readers).toEqual(['packages/instance/src/test-mode.ts']);
    // The five places of review B7 no longer read the environment themselves, MENTAT_TEST_MODE included.
    for (const path of ['packages/llm/src/prompt-revisions.ts', 'packages/llm/src/reviewer-tool.ts', 'packages/db/src/memory-policies.ts',
      'packages/instance/src/telemetry.ts', 'packages/instance/src/capabilities.ts']) {
      expect(readFileSync(join(root, path), 'utf8'), path).not.toMatch(/(\.|\[['"])MENTAT_TEST_\w+/);
    }
  });

  it('are read from the environment of each call, so a test may change it between cases', () => {
    const saved = { mode: process.env.MENTAT_TEST_MODE, checker: process.env.MENTAT_TEST_ARTIFACT_CHECKER };
    try {
      process.env.MENTAT_TEST_MODE = '1';
      process.env.MENTAT_TEST_ARTIFACT_CHECKER = 'unavailable';
      expect(readTestMode()).toMatchObject({ enabled: true, artifactCheckerUnavailable: true, switches: ['MENTAT_TEST_ARTIFACT_CHECKER'] });
      delete process.env.MENTAT_TEST_ARTIFACT_CHECKER;
      expect(readTestMode()).toMatchObject({ enabled: true, artifactCheckerUnavailable: false, switches: [] });
    } finally {
      if (saved.mode === undefined) delete process.env.MENTAT_TEST_MODE; else process.env.MENTAT_TEST_MODE = saved.mode;
      if (saved.checker === undefined) delete process.env.MENTAT_TEST_ARTIFACT_CHECKER; else process.env.MENTAT_TEST_ARTIFACT_CHECKER = saved.checker;
    }
    // Without MENTAT_TEST_MODE=1 a switch has no effect and is not active.
    const ignored = readTestMode({ MENTAT_TEST_REVIEWER_PROMPT_VERSION: 'reviewer-x', MENTAT_TEST_MEMORY_POLICY: '{"libraryVersion":"9.9.9"}' });
    expect(ignored).toMatchObject({ enabled: false, switches: [], reviewerPromptVersion: undefined, memoryPolicy: undefined });
  });

  it('count every target as covered only in test mode, named among the switches (TAUGHT)', () => {
    expect(readTestMode({ MENTAT_TEST_TARGETS_COVERED: 'all' })).toMatchObject({ enabled: false, targetsCovered: false, switches: [] });
    expect(readTestMode({ MENTAT_TEST_MODE: '1', MENTAT_TEST_TARGETS_COVERED: 'all' })).toMatchObject({ targetsCovered: true, switches: ['MENTAT_TEST_TARGETS_COVERED'] });
    expect(readTestMode({ MENTAT_TEST_MODE: '1', MENTAT_TEST_TARGETS_COVERED: 'recorded' })).toMatchObject({ targetsCovered: false, switches: [] });
  });

  it('are named at start without their values, and make a production instance degraded', () => {
    const environment = { MENTAT_TEST_MODE: '1', MENTAT_TEST_RULE_REVISION: 'rules-secret-value', MENTAT_TEST_PROMPT_REVISIONS: '{"solver":"solver-secret-value"}' };
    const line = testModeStartupLine(readTestMode(environment))!;
    expect(line).toMatch(/modalità di test attiva/i);
    expect(line).toContain('MENTAT_TEST_PROMPT_REVISIONS');
    expect(line).toContain('MENTAT_TEST_RULE_REVISION');
    expect(line).not.toMatch(/secret-value/);
    expect(testModeStartupLine(readTestMode({}))).toBeNull();
    expect(testModeStatus(environment)).toEqual({ reason: 'modalità di test attiva', switches: ['MENTAT_TEST_PROMPT_REVISIONS', 'MENTAT_TEST_RULE_REVISION'] });
    expect(testModeStatus({ ...environment, MENTAT_INSTANCE_KIND: 'test' })).toBeNull();
    expect(testModeStatus({ MENTAT_TEST_RULE_REVISION: 'rules-x' })).toBeNull();
  });

  it('a malformed JSON override is named at start and in the status, and fails only its consumer', () => {
    const environment = { MENTAT_TEST_MODE: '1', MENTAT_TEST_PROMPT_REVISIONS: '{"solver": valore-malformato-41' };
    const line = testModeStartupLine(readTestMode(environment))!;
    expect(line).toContain('MENTAT_TEST_PROMPT_REVISIONS');
    expect(line).not.toContain('valore-malformato-41');
    expect(testModeStatus(environment)).toEqual({ reason: 'modalità di test attiva', switches: ['MENTAT_TEST_PROMPT_REVISIONS'] });
    // Its consumer fails as it did before B-TESTMODE.
    expect(() => rolePromptRevisions(environment as unknown as NodeJS.ProcessEnv)).toThrow(SyntaxError);
  });

  it('a whitespace-only JSON override is passed on as it is: active, and refused by its consumer', async () => {
    const environment = { MENTAT_TEST_MODE: '1', MENTAT_TEST_MEMORY_POLICY: '   ' };
    expect(readTestMode(environment)).toMatchObject({ memoryPolicy: '   ', switches: ['MENTAT_TEST_MEMORY_POLICY'] });
    await expect(buildMemoryPolicy(environment as unknown as NodeJS.ProcessEnv)).rejects.toThrow(SyntaxError);
    // Unset and empty mean absent.
    expect(readTestMode({ MENTAT_TEST_MODE: '1', MENTAT_TEST_MEMORY_POLICY: '' })).toMatchObject({ memoryPolicy: undefined, switches: [] });
  });
});
