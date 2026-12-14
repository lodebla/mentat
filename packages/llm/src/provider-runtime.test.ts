import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, type AssistantMessageEvent, type Provider } from '@earendil-works/pi-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { invokePiAi } from './provider-runtime';

const LIMITS = { silenceTimeoutMs: 60_000, firstContentTimeoutMs: 90_000, totalTimeoutMs: 180_000 };
const FAKE_TIME = { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] satisfies ('setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval' | 'performance')[] };

/** A provider whose stream opens, then sends one event every `everyMs` of the test's fake clock and never ends. */
function endlessProvider(event: 'keep_alive' | 'empty_delta' | 'thinking', everyMs: number): { provider: Provider; aborted: () => boolean } {
  const fake = fauxProvider();
  let signal: AbortSignal | undefined;
  const streamSimple: Provider['streamSimple'] = (_model, _context, options) => {
    signal = options?.signal;
    const stream = createAssistantMessageEventStream();
    const partial = fauxAssistantMessage('');
    stream.push({ type: 'start', partial });
    const timer = setInterval(() => {
      const next: AssistantMessageEvent = event === 'thinking'
        ? { type: 'thinking_delta', contentIndex: 0, delta: ' ', partial }
        : event === 'empty_delta' ? { type: 'text_delta', contentIndex: 0, delta: '', partial } : { type: 'start', partial };
      stream.push(next);
    }, everyMs);
    signal?.addEventListener('abort', () => {
      clearInterval(timer);
      stream.push({ type: 'error', reason: 'aborted', error: { ...partial, stopReason: 'aborted', errorMessage: 'Request was aborted' } });
      stream.end();
    }, { once: true });
    return stream;
  };
  return { provider: { ...fake.provider, streamSimple }, aborted: () => signal?.aborted === true };
}

describe('invokePiAi', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('sends one UTF-8 text request through the pi-ai provider and returns the received message', async () => {
    const fake = fauxProvider();
    fake.setResponses([fauxAssistantMessage('ready')]);

    const response = await invokePiAi({
      provider: fake.provider,
      model: fake.getModel(),
      input: 'Controlla la verifica del modello.',
      ...LIMITS,
    });

    expect(fake.state.callCount).toBe(1);
    expect(response.message.content).toEqual([{ type: 'text', text: 'ready' }]);
    expect(response.message.usage).toMatchObject({ input: expect.any(Number), output: expect.any(Number) });
  });

  it('rejects malformed Unicode before sending a provider request', async () => {
    const fake = fauxProvider();

    await expect(invokePiAi({
      provider: fake.provider,
      model: fake.getModel(),
      input: '\ud800',
      ...LIMITS,
    })).rejects.toThrow('UTF-8');

    expect(fake.state.callCount).toBe(0);
  });

  it('stops an invocation after 60 seconds of silence', async () => {
    vi.useFakeTimers(FAKE_TIME);
    const fake = fauxProvider();
    fake.setResponses([() => new Promise(() => undefined)]);

    const invocation = invokePiAi({ provider: fake.provider, model: fake.getModel(), input: 'Silenzio controllato.', ...LIMITS });
    const outcome = expect(invocation).rejects.toMatchObject({ kind: 'silence', message: 'Provider exceeded the silence limit.' });
    await vi.advanceTimersByTimeAsync(60_000);
    await outcome;
    expect(fake.state.callCount).toBe(1);
  });

  it('stops a stream that only keeps itself alive when no content arrives within the first-content limit', async () => {
    vi.useFakeTimers(FAKE_TIME);
    const { provider, aborted } = endlessProvider('keep_alive', 10_000);

    const invocation = invokePiAi({ provider, model: fauxProvider().getModel(), input: 'Solo keep-alive.', ...LIMITS });
    const outcome = expect(invocation).rejects.toMatchObject({ kind: 'no_content', message: 'Provider sent no content within the first-content limit.', durationMs: 90_000 });
    await vi.advanceTimersByTimeAsync(90_000);
    await outcome;
    expect(aborted()).toBe(true);
  });

  it('does not take an empty delta for the first content', async () => {
    vi.useFakeTimers(FAKE_TIME);
    const { provider, aborted } = endlessProvider('empty_delta', 1_000);

    const invocation = invokePiAi({ provider, model: fauxProvider().getModel(), input: 'Delta vuoti.', ...LIMITS });
    const outcome = expect(invocation).rejects.toMatchObject({ kind: 'no_content', durationMs: 90_000, firstTokenMs: undefined });
    await vi.advanceTimersByTimeAsync(90_000);
    await outcome;
    expect(aborted()).toBe(true);
  });

  it('stops a stream that keeps sending content beyond the total duration limit', async () => {
    vi.useFakeTimers(FAKE_TIME);
    const { provider, aborted } = endlessProvider('thinking', 1_000);

    const invocation = invokePiAi({ provider, model: fauxProvider().getModel(), input: 'Contenuto senza fine.', ...LIMITS });
    const outcome = expect(invocation).rejects.toMatchObject({ kind: 'total_duration', message: 'Provider exceeded the total duration limit.', durationMs: 180_000, firstTokenMs: 1_000 });
    await vi.advanceTimersByTimeAsync(180_000);
    await outcome;
    expect(aborted()).toBe(true);
  });
});
