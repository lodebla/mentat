import { fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';
import { invokePiAi } from './provider-runtime';

describe('invokePiAi', () => {
  it('sends one UTF-8 text request through the pi-ai provider and returns the received message', async () => {
    const fake = fauxProvider();
    fake.setResponses([fauxAssistantMessage('ready')]);

    const response = await invokePiAi({
      provider: fake.provider,
      model: fake.getModel(),
      input: 'Controlla la verifica del modello.',
      silenceTimeoutMs: 1_000,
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
      silenceTimeoutMs: 1_000,
    })).rejects.toThrow('UTF-8');

    expect(fake.state.callCount).toBe(0);
  });

  it('stops an invocation after 60 seconds of silence without imposing a total duration', async () => {
    const fake = fauxProvider();
    fake.setResponses([() => new Promise(() => undefined)]);

    await expect(invokePiAi({
      provider: fake.provider,
      model: fake.getModel(),
      input: 'Silenzio controllato.',
      silenceTimeoutMs: 10,
    })).rejects.toMatchObject({ kind: 'silence', durationMs: expect.any(Number) });

    expect(fake.state.callCount).toBe(1);
  });
});
