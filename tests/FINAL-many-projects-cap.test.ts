// FINAL (revisione, P3 molti progetti): l'URL di `/api/events` e `Last-Event-ID` portano un cursore per progetto. Con più progetti
// del tetto la pagina ne segue al più `maxFollowedProjects` (i più recenti), così URL e intestazione restano sotto i 4 KB; il server
// rifiuta un flusso oltre il tetto. Degrado dichiarato: i progetti esclusi si aggiornano al ricaricamento della pagina.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MentatClient, maxFollowedProjects, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// Enough projects past the cap for several of the earliest to leave the stream.
const projectCount = maxFollowedProjects + 10;
let environment: TestEnvironment;
let cookie = '';
let client: MentatClient;
const projectIds: string[] = [];

const withCookie: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  headers.set('origin', environment.baseUrl!);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

/** The EventSource of a page, reduced to what the test reads: the URL each opening asks for. */
const opened: string[] = [];
class RecordingEventSource {
  onerror: ((event: Event) => void) | null = null;
  constructor(readonly url: string) { opened.push(url); }
  addEventListener(): void {}
  close(): void {}
}

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: false });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: withCookie });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'many-projects@example.test', password: 'a-many-projects-password', birthYear: 1990 });
  for (let index = 0; index < projectCount; index += 1) {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: `Progetto ${index}`, goal: { expectedKnowledge: 'Sapere', expectedCapabilities: 'Fare' } });
    projectIds.push(projectId);
  }
}, 180_000);

afterAll(async () => {
  await environment?.close();
});

async function openStream(url: string, lastEventId?: string): Promise<number> {
  const controller = new AbortController();
  try {
    const response = await withCookie(url, { signal: controller.signal, headers: { accept: 'text/event-stream', ...(lastEventId ? { 'last-event-id': lastEventId } : {}) } });
    return response.status;
  } finally {
    controller.abort();
  }
}

it('follows at most the newest projects on one stream whose URL and Last-Event-ID stay small, with more projects than the cap', async () => {
  const globals = globalThis as unknown as { EventSource?: unknown };
  const previous = globals.EventSource;
  globals.EventSource = RecordingEventSource;
  let url: string;
  try {
    const subscription = client.subscribeProjects({
      onFact: () => undefined, onProvisional: () => undefined, onResync: () => undefined, onClientOutdated: () => undefined, onClosed: () => undefined,
    });
    // Oldest first, as the dashboard does: the projects followed earliest leave the stream once it is full.
    for (const projectId of projectIds) subscription.follow(projectId, 0);
    await Promise.resolve();
    subscription.close();
    url = opened.at(-1)!;
  } finally {
    globals.EventSource = previous;
  }
  const followed = new URL(url).searchParams.getAll('project').map((entry) => entry.split(':')[0]);
  expect(maxFollowedProjects).toBe(50);
  expect(followed).toEqual(projectIds.slice(-maxFollowedProjects));
  expect(url.length).toBeLessThan(4096);

  // The server opens that stream, and accepts the Last-Event-ID the browser would send back for it.
  const lastEventId = followed.map((projectId) => `${projectId}=1`).join(';');
  expect(lastEventId.length).toBeLessThan(4096);
  expect(await openStream(url)).toBe(200);
  expect(await openStream(url, lastEventId)).toBe(200);

  // One project more than the cap is refused, not silently cut.
  const over = new URL(url);
  over.searchParams.append('project', `${projectIds[0]}:0`);
  expect(await openStream(over.toString())).toBe(400);
}, 120_000);
