import { defineConfig } from '@playwright/test';
import { layoutAuditUse } from './tests/e2e/support/layout-audit-options';

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.spec.ts',
  outputDir: 'test-results',
  reporter: 'list',
  timeout: 90_000,
  // Worker jobs and the event stream are slower on a shared CI runner than one default 5 s wait.
  expect: { timeout: 15_000 },
  workers: 1,
  use: {
    baseURL: process.env.MENTAT_BASE_URL,
    // MENTAT_TEST_EVIDENCE=1 keeps the trace of a passing run too: the proof `.agents/skills/verify-mentat` asks for.
    trace: process.env.MENTAT_TEST_EVIDENCE === '1' ? 'on' : 'retain-on-failure',
    // Empty unless MENTAT_LAYOUT_AUDIT is set (docs/development.md, «Audit del layout»).
    ...layoutAuditUse,
  },
});
