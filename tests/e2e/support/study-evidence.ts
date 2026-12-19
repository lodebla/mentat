import { appendFileSync } from 'node:fs';
import type { Page, TestInfo } from '@playwright/test';

/** Diagnostics of the local test instance. No headers, query strings, bodies, credentials or message text. */
export function studyEvidence(page: Page, info: TestInfo) {
  const file = info.outputPath('events.jsonl');
  const record = (event: object) => appendFileSync(file, JSON.stringify({ at: Date.now(), ...event }) + '\n');
  const path = (url: string) => new URL(url).pathname.replace(/[a-f0-9-]{24,}/gi, ':id');
  page.on('console', (m) => { if (['error', 'warning'].includes(m.type())) record({ type: 'console', severity: m.type(), line: m.location().lineNumber }); });
  page.on('pageerror', (e) => record({ type: 'pageerror', name: e.name }));
  page.on('requestfailed', (r) => record({ type: 'failed', method: r.method(), path: path(r.url()), reason: r.failure()?.errorText }));
  page.on('response', (r) => { if (r.url().includes('/api/') || !r.ok()) record({ type: 'response', method: r.request().method(), path: path(r.url()), status: r.status() }); });
  return (name: string) => page.screenshot({ path: info.outputPath(`${name}.png`), animations: 'disabled' });
}
