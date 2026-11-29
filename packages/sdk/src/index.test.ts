import { afterEach, describe, expect, it, vi } from 'vitest';
import { MentatClient, observeCommands, type CommandExchange, type ProjectSubscriptionHandlers } from './index';

class ControlledEventSource extends EventTarget {
  static instances: ControlledEventSource[] = [];

  readonly url: string;
  readonly withCredentials: boolean;
  closed = false;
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
