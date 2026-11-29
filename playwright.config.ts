import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '**/*.spec.ts',
  outputDir: 'test-results',
  reporter: 'list',
  timeout: 45_000,
  workers: 1,
  use: {
    baseURL: process.env.MENTAT_BASE_URL,
    trace: 'retain-on-failure',
  },
});
