import type { ProviderSimulationOutcome } from '@mentat/contract';

/**
 * I21: the provider's side of a QA simulation, in place of the provider call, so the invocation follows the very path of the real
 * outcome: a 429 with the provider's explicit «no quota left» signal (refused, not executed), a 500 (a provider fault), or a stream that
 * opens and never speaks until Mentat stops it (the silence ceiling). Nothing is sent to the provider.
 */
export function simulatedProviderFetch(outcome: ProviderSimulationOutcome): typeof fetch {
  return async (_input, init) => {
    const json = { 'content-type': 'application/json' };
    switch (outcome) {
      case 'quota_exhausted':
        return new Response(JSON.stringify({ error: { code: 'insufficient_quota', type: 'insufficient_quota', message: 'insufficient_quota: quota exhausted (simulated by Mentat QA)' } }), { status: 429, headers: json });
      case 'provider_failure':
        return new Response(JSON.stringify({ error: { code: 'server_error', type: 'server_error', message: 'Provider failure simulated by Mentat QA' } }), { status: 500, headers: json });
      case 'timeout': {
        const signal = init?.signal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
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
