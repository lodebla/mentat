import { execFileSync } from 'node:child_process';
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
});
