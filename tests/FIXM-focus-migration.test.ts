import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let cookie = '';
const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};
beforeAll(async () => { environment = await createTestEnvironment({ startWeb: true }); }, 90_000);
afterAll(async () => { await environment?.close(); }, 30_000);

it('upgrades snapshot events written before learning projections into valid public history', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixm@example.test', password: 'a-long-test-password', birthYear: 1990 });
  const created = await client.createProject({ commandId: newCommandId(), topic: 'Storico', goal: { expectedKnowledge: 'Dati', expectedCapabilities: 'Usarli' } });
  await client.setSearchExclusion(created.projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
  const before = await client.getProjectEventHistory(created.projectId);
  expect(before.events.some((event) => event.type === 'project_search_exclusion_changed')).toBe(true);

  // Bring the stored events back to their pre-R07 shape, as a database upgraded by 0015 still holds them.
  const { pool } = createDatabase(environment.databaseUrl);
  try {
    const legacy = await pool.query(
      `UPDATE project_events SET data = jsonb_set(data, '{focus}', (data->'focus') - 'availability' - 'access')
       WHERE project_id = $1 AND event_type = 'project_search_exclusion_changed'`,
      [created.projectId],
    );
    expect(legacy.rowCount).toBeGreaterThan(0);
    await expect(client.getProjectEventHistory(created.projectId)).rejects.toMatchObject({ status: 503 });
    await pool.query(`DELETE FROM mentat_schema_migrations WHERE name LIKE '%_FIXM_%'`);
  } finally {
    await pool.end();
  }

  execFileSync('pnpm', ['db:migrate'], { env: { ...process.env, DATABASE_URL: environment.databaseUrl }, stdio: 'ignore' });

  const after = await client.getProjectEventHistory(created.projectId);
  expect(after.events.map((event) => event.eventId)).toEqual(before.events.map((event) => event.eventId));
  expect(after.events.find((event) => event.type === 'project_search_exclusion_changed')).toMatchObject({ data: { excludeFromOtherProjectsSearch: true, focus: { projectId: created.projectId, availability: [], access: [] } } });
}, 120_000);
