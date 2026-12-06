import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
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

  // A-BRIDGE: imports pass their security settings and the bridge's secret through `GIT_CONFIG_COUNT`, read only from Git 2.31.
  it('requires Git 2.31 or later for repository imports', () => {
    const directory = mkdtempSync(join(tmpdir(), 'mentat-git-version-'));
    try {
      const withGit = (version: string) => {
        // Boundary substitute: the system `git` binary, answering `--version` as that release would.
        writeFileSync(join(directory, 'git'), `#!/bin/sh\necho "git version ${version}"\n`);
        chmodSync(join(directory, 'git'), 0o755);
        return capabilities({ PATH: `${directory}${delimiter}${process.env.PATH ?? ''}` });
      };
      expect(withGit('2.30.9')).toMatchObject({ gitRepositories: { available: false, reason: 'Git 2.31 o successivo è necessario per importare repository in sicurezza.' } });
      expect(withGit('2.31.0')).toMatchObject({ gitRepositories: { available: true, reason: null } });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
