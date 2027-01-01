import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';
import { MentatClient, observeCommands, observeProjectArchiveConflicts, type CommandExchange, type ProjectSubscriptionHandlers, type ProjectsSubscriptionHandlers } from './index';

class ControlledEventSource extends EventTarget {
  static instances: ControlledEventSource[] = [];

  readonly url: string;
  readonly withCredentials: boolean;
  closed = false;
  // 0 connecting (the browser retries by itself), 1 open, 2 closed (the browser gave up).
  readyState = 0;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;

  constructor(url: string | URL, options?: EventSourceInit) {
    super();
    this.url = String(url);
    this.withCredentials = options?.withCredentials ?? false;
    ControlledEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }

  emit(type: string, value: unknown): void {
    this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(value) }));
  }
}

const projectId = '123e4567-e89b-42d3-a456-426614174000';
const turnId = '123e4567-e89b-42d3-a456-426614174001';
const workId = '123e4567-e89b-42d3-a456-426614174003';
const projectFact = {
  v: 1,
  seq: 1,
  eventId: '123e4567-e89b-42d3-a456-426614174002',
  projectId,
  type: 'project_created',
  occurredAt: '2026-01-02T03:04:05.000Z',
  recordedAt: '2026-01-02T03:04:05.000Z',
  refs: { projectId },
  data: {
    projectId,
    topic: 'Streaming',
    goal: { expectedKnowledge: 'Provisional state', expectedCapabilities: 'Resume a turn' },
    status: 'ready',
    asOfSeq: 1,
    focus: { projectId, activationVersion: 0, activeSessionId: null, sessions: [], availability: [], access: [] },
    createdAt: '2026-01-02T03:04:05.000Z',
    updatedAt: '2026-01-02T03:04:05.000Z',
    repositorySource: null,
    repositoryImport: null,
  },
};

function handlers(): ProjectSubscriptionHandlers {
  return {
    onFact: vi.fn(),
    onProvisional: vi.fn(),
    onResync: vi.fn(),
    onClientOutdated: vi.fn(),
    onClosed: vi.fn(),
  };
}

describe('project subscription transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    ControlledEventSource.instances.length = 0;
  });

  it('routes confirmed facts, provisional updates, and controls to separate handlers', () => {
    vi.stubGlobal('EventSource', ControlledEventSource);
    const callbacks = handlers();
    new MentatClient().subscribeProject(projectId, 0, callbacks);
    const source = ControlledEventSource.instances.at(-1);
    if (!source) throw new Error('The project subscription did not create an event source.');

    source.emit('project_created', projectFact);
    source.emit('provisional', {
      v: 1,
      projectId,
      kind: 'tutor_delta',
      turnId,
      afterSeq: 1,
      position: 0,
      text: 'Partial reply',
    });
    source.emit('provisional', {
      v: 1,
      projectId,
      kind: 'work_delta',
      workId,
      afterSeq: 1,
      position: 0,
      text: 'Partial provider output',
    });
    source.emit('closed', { v: 1, reason: 'account_closing' });

    expect(callbacks.onFact).toHaveBeenCalledWith(projectFact);
    expect(callbacks.onProvisional).toHaveBeenCalledWith(expect.objectContaining({ kind: 'tutor_delta', turnId }));
    expect(callbacks.onProvisional).toHaveBeenCalledWith(expect.objectContaining({ kind: 'work_delta', workId, afterSeq: 1 }));
    expect(callbacks.onClosed).toHaveBeenCalledWith({ v: 1, reason: 'account_closing' });
    expect(callbacks.onResync).not.toHaveBeenCalled();
  });

  it('requests a resync for an unknown provisional kind and marks a newer version outdated', () => {
    vi.stubGlobal('EventSource', ControlledEventSource);
    const callbacks = handlers();
    new MentatClient().subscribeProject(projectId, 0, callbacks);
    const source = ControlledEventSource.instances.at(-1);
    if (!source) throw new Error('The project subscription did not create an event source.');

    source.emit('provisional', {
      v: 1,
      projectId,
      kind: 'future_tutor_update',
      turnId,
      afterSeq: 1,
      position: 0,
      text: '',
    });
    expect(callbacks.onResync).toHaveBeenCalledWith({ v: 1, reason: 'unknown_event_type' });
    expect(source.closed).toBe(true);

    ControlledEventSource.instances.length = 0;
    const newerCallbacks = handlers();
    new MentatClient().subscribeProject(projectId, 0, newerCallbacks);
    const newerSource = ControlledEventSource.instances.at(-1);
    if (!newerSource) throw new Error('The newer project subscription did not create an event source.');
    newerSource.emit('provisional', {
      v: 2,
      projectId,
      kind: 'future_tutor_update',
      turnId,
      afterSeq: 1,
      position: 0,
      text: '',
    });

    expect(newerCallbacks.onClientOutdated).toHaveBeenCalledWith({
      v: 1,
      reason: 'protocol_incompatible',
      requiredProtocol: 2,
    });
    expect(newerSource.closed).toBe(true);
  });

  // A deploy ends every stream with `closed: server_shutdown`, and a restart may answer the browser's retry with an HTTP error, after
  // which an EventSource never retries. The page kept sending messages that it never saw until a reload: the stream must come back alone.
  function followed(source: ControlledEventSource): string[] {
    return new URL(source.url, 'http://localhost').searchParams.getAll('project');
  }
  function projectsHandlers(): ProjectsSubscriptionHandlers & { onError: Mock } {
    return { onFact: vi.fn(), onProvisional: vi.fn(), onResync: vi.fn(), onClientOutdated: vi.fn(), onClosed: vi.fn(), onError: vi.fn() };
  }

  it('reopens the stream after a server shutdown, from the last fact each project received', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('EventSource', ControlledEventSource);
      const callbacks = projectsHandlers();
      const subscription = new MentatClient().subscribeProjects(callbacks);
      subscription.follow(projectId, 0);
      await Promise.resolve();
      const first = ControlledEventSource.instances.at(-1)!;
      first.emit('project_created', projectFact);
      first.emit('closed', { v: 1, reason: 'server_shutdown' });
      expect(first.closed).toBe(true);
      expect(callbacks.onClosed).not.toHaveBeenCalled();
      expect(callbacks.onError).toHaveBeenCalledWith([projectId], expect.anything());

      await vi.advanceTimersByTimeAsync(3_000);
      const reopened = ControlledEventSource.instances.at(-1)!;
      expect(reopened).not.toBe(first);
      expect(followed(reopened)).toEqual([`${projectId}:1`]);
      reopened.emit('project_created', { ...projectFact, seq: 2 });
      expect(callbacks.onFact).toHaveBeenLastCalledWith({ ...projectFact, seq: 2 });
      subscription.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reopens a stream the browser gave up on, waiting longer each time, and leaves the browser its own retries', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('EventSource', ControlledEventSource);
      const callbacks = projectsHandlers();
      const subscription = new MentatClient().subscribeProjects(callbacks);
      subscription.follow(projectId, 4);
      await Promise.resolve();
      const first = ControlledEventSource.instances.at(-1)!;

      // Still connecting: the browser retries by itself, no second stream.
      first.onerror?.(new Event('error'));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(ControlledEventSource.instances.at(-1)).toBe(first);

      // An HTTP error closed it for good: the subscription opens it again.
      first.readyState = 2;
      first.onerror?.(new Event('error'));
      await vi.advanceTimersByTimeAsync(3_000);
      const second = ControlledEventSource.instances.at(-1)!;
      expect(second).not.toBe(first);
      expect(followed(second)).toEqual([`${projectId}:4`]);

      // Refused again: the next attempt waits longer.
      second.readyState = 2;
      second.onerror?.(new Event('error'));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ControlledEventSource.instances.at(-1)).toBe(second);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(ControlledEventSource.instances.at(-1)).not.toBe(second);
      subscription.close();
      await vi.advanceTimersByTimeAsync(60_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

// I20: the tester's event log observes every command of the page with its receipt, by identifiers and codes only.
describe('command observation', () => {
  it('reports a command and its receipt without the body, and nothing once stopped', async () => {
    const commandId = '01900000-0000-7000-8000-000000000001';
    const sessionId = '123e4567-e89b-42d3-a456-426614174004';
    const exchanges: CommandExchange[] = [];
    const stop = observeCommands((exchange) => exchanges.push(exchange));
    const client = new MentatClient({ fetch: async () => new Response(JSON.stringify({ error: 'stale', message: 'Versione superata.' }), { status: 409 }) });
    await expect(client.sendTutorMessage(projectId, { commandId, sessionId, expectedActivationVersion: 1, text: 'testo riservato' })).rejects.toMatchObject({ status: 409 });
    expect(exchanges).toEqual([
      { phase: 'sent', command: 'send_tutor_message', commandId, projectId },
      { phase: 'received', command: 'send_tutor_message', commandId, projectId, status: 409, code: 'stale', workId: null, seq: null },
    ]);
    expect(JSON.stringify(exchanges)).not.toContain('riservato');
    stop();
    await client.sendTutorMessage(projectId, { commandId, sessionId, expectedActivationVersion: 1, text: 'altro' }).catch(() => undefined);
    expect(exchanges).toHaveLength(2);
  });
});

describe('project archive conflicts', () => {
  const command = { commandId: '01900000-0000-7000-8000-000000000001', excludeFromOtherProjectsSearch: true };
  const archived = { error: 'conflict', message: 'A project is archived.', conflictType: 'project_archived', factId: projectId };

  it('reports the affected project even without a stream, still rejects the command, and stops observing on cleanup', async () => {
    const client = new MentatClient({ fetch: async () => Response.json(archived, { status: 409 }) });
    const notify = vi.fn();
    const stop = observeProjectArchiveConflicts(notify);
    try {
      await expect(client.setSearchExclusion(projectId, command)).rejects.toMatchObject({ status: 409, details: archived });
      expect(notify.mock.calls).toEqual([[projectId]]);
    } finally { stop(); }
    await expect(client.setSearchExclusion(projectId, command)).rejects.toMatchObject({ status: 409 });
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it.each([
    [409, { ...archived, conflictType: 'exercise_answer_required' }],
    [409, { ...archived, factId: workId }],
    [409, { ...archived, message: null }],
    [404, archived],
  ] as const)('does not withdraw a project on an unrelated or invalid refusal (%i, %o)', async (status, payload) => {
    const client = new MentatClient({ fetch: async () => Response.json(payload, { status }) });
    const notify = vi.fn();
    const stop = observeProjectArchiveConflicts(notify);
    try {
      await expect(client.setSearchExclusion(projectId, command)).rejects.toMatchObject({ status });
      expect(notify).not.toHaveBeenCalled();
    } finally { stop(); }
  });
});
