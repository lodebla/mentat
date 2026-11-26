import type { ProviderSimulationOutcome } from '@mentat/contract';

/**
 * I21: the provider's side of a QA simulation, in place of the provider call, so the invocation follows the very path of the real
 * outcome: a 429 with the provider's explicit «no quota left» signal (refused, not executed), a 500 (a provider fault), or a stream that
 * starts a reply and then never speaks again until Mentat stops it (the silence ceiling, an interrupted reply). On a chat-completions
 * stream the start is `interruptedCall`, the beginning of a tool call (its arguments a JSON prefix); without it the stream is silent
 * from the first byte. Nothing is sent to the provider.
 */
export function simulatedProviderFetch(outcome: ProviderSimulationOutcome, interruptedCall?: { readonly name: string; readonly partialArguments: string }): typeof fetch {
  return async (input, init) => {
    const json = { 'content-type': 'application/json' };
    switch (outcome) {
      case 'quota_exhausted':
        return new Response(JSON.stringify({ error: { code: 'insufficient_quota', type: 'insufficient_quota', message: 'insufficient_quota: quota exhausted (simulated by Mentat QA)' } }), { status: 429, headers: json });
      case 'provider_failure':
        return new Response(JSON.stringify({ error: { code: 'server_error', type: 'server_error', message: 'Provider failure simulated by Mentat QA' } }), { status: 500, headers: json });
      case 'timeout': {
        const signal = init?.signal;
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const start = interruptedCall && url.endsWith('/chat/completions')
          ? `data: ${JSON.stringify({ id: 'mentat-qa-simulation', object: 'chat.completion.chunk', created: 0, model: 'simulated', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'mentat-qa-simulation', type: 'function', function: { name: interruptedCall.name, arguments: interruptedCall.partialArguments } }] }, finish_reason: null }] })}\n\n`
          : null;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            if (start) controller.enqueue(new TextEncoder().encode(start));
            const stop = () => controller.error(signal?.reason ?? new Error('aborted'));
            if (signal?.aborted) stop();
            else signal?.addEventListener('abort', stop, { once: true });
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
      }
    }
  };
}
