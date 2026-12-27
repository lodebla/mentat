import type { Page, Request } from '@playwright/test';
import type { DatabaseConnection } from '../../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../../packages/sdk/src/index';
import { administerExercise, seedStudyPass, tutorTurnDone } from '../../../packages/testing/src/exercises';
import { admit } from '../../fixtures/adaptive';
import { expect } from './audited-test';

export async function studyProject(page: Page) {
  const url = page.url();
  const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
  const client = new MentatClient({ baseUrl: new URL(url).origin, fetch: (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('cookie', cookie);
    return fetch(input, { ...init, headers });
  } });
  const { projectId } = (await client.listProjects())[0]!;
  return { client, projectId, url };
}

export async function holdProjectRead(page: Page, projectId: string) {
  const release = Promise.withResolvers<void>();
  let requested = false;
  await page.route(`**/api/projects/${projectId}`, async (route) => {
    if (route.request().method() === 'GET') {
      requested = true;
      await release.promise;
    }
    await route.continue();
  });
  return { requested: () => requested, release: release.resolve };
}

export function carriesText(request: Request, texts: readonly string[]) {
  const url = new URL(request.url());
  const parts = [url.href, ...url.searchParams.values(), request.postData() ?? ''];
  return texts.some((text) => {
    const encoded = encodeURIComponent(text);
    return parts.some((part) => part.includes(text) || part.includes(encoded));
  });
}

export async function seedPassBeforeClock(projectId: string, targetId: string, level: 1 | 2) {
  const at = new Date('2026-01-02T03:00:00.000Z');
  expect(await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId, level, at })).not.toBeNull();
}

export async function passArea(pool: DatabaseConnection['pool'], client: MentatClient, projectId: string, targetId: string) {
  await admit(pool, projectId, targetId, 'recall');
  await seedPassBeforeClock(projectId, targetId, 1);
  const { refs } = await administerExercise(client, projectId, { commandId: newCommandId(), targetId });
  const exerciseId = refs.exerciseId!;
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
    answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 'formula', value: 'lato per lato' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
  await tutorTurnDone(client, projectId);
  expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ item: { level: 2 }, evidence: { outcome: 'pass' } });
  return exerciseId;
}
