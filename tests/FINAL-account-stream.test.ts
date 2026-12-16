// FINAL (revisione, voce Spec 1): uno stream per pagina al posto di uno per progetto. `GET /api/events` porta i fatti di
// ogni progetto della pagina, lascia fuori quelli altrui, chiude solo il progetto che deve riallinearsi e riprende dai
// cursori dell'ultimo `id` ricevuto.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; cookie: string; client: MentatClient };

let environment: TestEnvironment;
const alice: Account = { email: 'alice-stream@example.test', password: 'alice-stream-password', cookie: '', client: new MentatClient() };
const bob: Account = { email: 'bob-stream@example.test', password: 'bob-stream-password', cookie: '', client: new MentatClient() };

function withCookie(account: Account): typeof fetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (account.cookie) headers.set('cookie', account.cookie);
    headers.set('origin', environment.baseUrl!);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) account.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  };
}

function connect(account: Account): void {
  account.client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: withCookie(account) });
}

async function createProject(account: Account, topic: string): Promise<string> {
  const { projectId } = await account.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Sapere', expectedCapabilities: 'Fare' } });
  await expect.poll(async () => (await account.client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
  return projectId;
}

/** A tab that keeps the account stream open; `text()` is everything received so far. */
async function openAccountStream(account: Account, query: string, lastEventId?: string): Promise<{ status: number; text(): string; close(): void }> {
  const controller = new AbortController();
  const response = await withCookie(account)(`${environment.baseUrl}/api/events?${query}`, {
    signal: controller.signal,
    headers: lastEventId === undefined ? {} : { 'last-event-id': lastEventId },
  });
  let transcript = '';
  if (response.status === 200) {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          transcript += decoder.decode(value, { stream: true });
        }
      } catch {
        // Aborted when the tab closes.
      }
    })();
  } else {
    transcript = await response.text();
  }
  return { status: response.status, text: () => transcript, close: () => controller.abort() };
}

function facts(transcript: string): { id: string | null; type: string; projectId: string; seq: number }[] {
  // Only complete frames (each ends with a blank line): the last piece may still be arriving.
  return transcript.split('\n\n').slice(0, -1).flatMap((frame) => {
    const lines = frame.split('\n');
    const type = lines.find((line) => line.startsWith('event: '))?.slice(7);
    const data = lines.find((line) => line.startsWith('data: '))?.slice(6);
    if (!type || !data || type === 'provisional' || type === 'project_resync') return [];
    const event = JSON.parse(data) as { projectId: string; seq: number };
    return [{ id: lines.find((line) => line.startsWith('id: '))?.slice(4) ?? null, type, projectId: event.projectId, seq: event.seq }];
  });
}

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  connect(alice);
  await alice.client.bootstrap({ code: await createBootstrapCode(environment), email: alice.email, password: alice.password, birthYear: 1990 });
  await alice.client.createAccount({ email: bob.email, password: bob.password, birthYear: 1991 });
  connect(bob);
  await bob.client.login({ identifier: bob.email, password: bob.password });
}, 120_000);

afterAll(async () => {
  await environment?.close();
});

describe('account stream', () => {
  it('carries the facts of every followed project and nothing of another account', async () => {
    const first = await createProject(alice, 'Primo progetto');
    const second = await createProject(alice, 'Secondo progetto');
    const foreign = await createProject(bob, 'Progetto di un altro');
    const stream = await openAccountStream(alice, `project=${first}:0&project=${second}:0&project=${foreign}:0&protocol=1`);
    try {
      expect(stream.status).toBe(200);
      await expect.poll(() => [...new Set(facts(stream.text()).map((fact) => fact.projectId))].sort(), { timeout: 60_000 }).toEqual([first, second].sort());
      const archive = await withCookie(alice)(`${environment.baseUrl}/api/projects/${second}/commands/archive`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId() }),
      });
      expect(archive.status).toBe(200);
      await expect.poll(() => facts(stream.text()).some((fact) => fact.projectId === second && fact.type === 'project_archived'), { timeout: 60_000 }).toBe(true);
      // The id of the latest fact carries the cursor of every followed project: the newest seq of each, which for the first is
      // its current one. Polled, since the live worker may still append a fact to either project.
      await expect.poll(async () => {
        const received = facts(stream.text());
        const newest = (projectId: string): number => Math.max(...received.filter((fact) => fact.projectId === projectId).map((fact) => fact.seq));
        const firstSeq = (await alice.client.getProject(first)).asOfSeq;
        const expected = newest(first) === firstSeq ? `${first}=${firstSeq};${second}=${newest(second)}` : `${first} stream cursor ${newest(first)} behind ${firstSeq}`;
        return [received.at(-1)?.id, expected];
      }, { timeout: 60_000 }).toSatisfy(([id, expected]) => id === expected);
      expect(stream.text()).not.toContain(foreign);
    } finally {
      stream.close();
    }
  }, 240_000);

  it('ends only the project whose cursor is unknown and resumes from the last event id', async () => {
    const steady = await createProject(alice, 'Progetto stabile');
    const lost = await createProject(alice, 'Progetto da riallineare');
    const stream = await openAccountStream(alice, `project=${lost}:999&project=${steady}:0&protocol=1`);
    try {
      await expect.poll(() => facts(stream.text()).some((fact) => fact.projectId === steady), { timeout: 60_000 }).toBe(true);
      expect(stream.text()).toContain(`event: project_resync\ndata: ${JSON.stringify({ projectId: lost, resync: { v: 1, reason: 'cursor_unknown' } })}`);
      expect(facts(stream.text()).some((fact) => fact.projectId === lost)).toBe(false);
    } finally {
      stream.close();
    }

    // A browser reconnecting by itself sends the last id: what it already holds is not repeated.
    const lostSeq = (await alice.client.getProject(lost)).asOfSeq;
    const steadySeq = (await alice.client.getProject(steady)).asOfSeq;
    const resumed = await openAccountStream(alice, `project=${lost}:0&project=${steady}:0&protocol=1`, `${lost}=${lostSeq};${steady}=${steadySeq}`);
    try {
      const archive = await withCookie(alice)(`${environment.baseUrl}/api/projects/${lost}/commands/archive`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId() }),
      });
      expect(archive.status).toBe(200);
      // The archive arrives; nothing at or before the cursors sent is repeated, and the lost project resumes right after its cursor.
      await expect.poll(() => facts(resumed.text()).some((fact) => fact.projectId === lost && fact.type === 'project_archived'), { timeout: 60_000 }).toBe(true);
      const received = facts(resumed.text());
      const cursors = new Map([[lost, lostSeq], [steady, steadySeq]]);
      for (const fact of received) expect(fact.seq, `${fact.projectId}:${fact.seq}`).toBeGreaterThan(cursors.get(fact.projectId)!);
      expect(new Set(received.map((fact) => `${fact.projectId}:${fact.seq}`)).size).toBe(received.length);
      expect(received.find((fact) => fact.projectId === lost)?.seq).toBe(lostSeq + 1);
    } finally {
      resumed.close();
    }

    // The archive was missed during a disconnect. Only the owner's previous cursor is told to resync.
    const offline = await openAccountStream(alice, `project=${lost}:0&project=${steady}:0`, `${lost}=${lostSeq};${steady}=0`);
    try {
      await expect.poll(() => facts(offline.text()).some((fact) => fact.projectId === steady)).toBe(true);
      expect(offline.text()).toContain(`event: project_resync\ndata: ${JSON.stringify({ projectId: lost, resync: { v: 1, reason: 'cursor_unknown' } })}`);
      expect(facts(offline.text()).some((fact) => fact.projectId === lost)).toBe(false);
    } finally {
      offline.close();
    }
  }, 240_000);

  it('refuses a malformed cursor and a stream without projects', async () => {
    expect((await openAccountStream(alice, 'project=nope&protocol=1')).status).toBe(400);
    expect((await openAccountStream(alice, 'protocol=1')).status).toBe(400);
    expect((await openAccountStream(alice, `project=${crypto.randomUUID()}:0`, 'not-a-cursor')).status).toBe(400);
  });
});
