import { defineConfig } from 'vitest/config';
import { integrationShards } from './scripts/integration-shards.js';

// Two projects. `unit`: pure functions and package-level tests, no web build. `integration`: real web, worker and database per file,
// with one production build of the web app per run. `pnpm test` runs both; `--project unit` or `--project integration` selects one.
export default defineConfig({
  test: {
    ...(process.env.MENTAT_WEIGHTED_SHARDS === '1' ? integrationShards() : {}),
    testTimeout: 30_000,
    hookTimeout: 90_000,
    maxWorkers: 2,
    // The awaited facts are jobs of the worker: an `expect.poll` without its own timeout would give them one second.
    expect: { poll: { timeout: 60_000 } },
    projects: [
      {
        extends: true,
        test: { name: 'unit', include: ['packages/**/*.test.ts', 'apps/**/*.test.ts'], exclude: ['**/node_modules/**', '**/.next/**'] },
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['tests/**/*.test.ts'],
          exclude: ['**/node_modules/**', '**/tests/e2e/**'],
          globalSetup: ['./packages/testing/src/vitest-global-setup.ts'],
        },
      },
    ],
  },
});
