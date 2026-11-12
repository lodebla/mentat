import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function capabilities(environment: Record<string, string | undefined>): unknown {
  const output = execFileSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/index.ts', 'capabilities', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, ...environment },
  });
  return JSON.parse(output);
}

describe('instance capabilities', () => {
  it('explains disabled optional features without disabling other features', () => {
    expect(capabilities({ MENTAT_SMTP_URL: '', MENTAT_REPOSITORY_ROOT: '' })).toMatchObject({
      email: { available: false, reason: expect.any(String) },
      localRepositories: { available: false, reason: expect.any(String) },
    });
  });

  it('reports missing Git without affecting SMTP', () => {
    expect(capabilities({ PATH: '/nonexistent', MENTAT_SMTP_URL: 'smtp://mail.example', MENTAT_SMTP_FROM: 'sender@example.test' })).toMatchObject({
      gitRepositories: { available: false, reason: expect.any(String) },
      email: { available: true, reason: null },
    });
  });

  it('reports build provenance and permits overriding the learn repository URL', () => {
    const directory = mkdtempSync(join(tmpdir(), 'mentat-build-'));
    try {
      const file = join(directory, 'build-info.json');
      writeFileSync(file, JSON.stringify({ repositoryUrl: 'https://example.test/fork', commit: '123abc', version: '1.2.3' }));
      const output = execFileSync(process.execPath, ['--import', 'tsx', 'apps/cli/src/index.ts', 'build-info'], {
        encoding: 'utf8',
        env: { ...process.env, MENTAT_BUILD_INFO_FILE: file, MENTAT_LEARN_REPOSITORY_URL: 'https://example.test/override' },
      });
      expect(JSON.parse(output)).toEqual({ repositoryUrl: 'https://example.test/override', commit: '123abc', version: '1.2.3' });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
