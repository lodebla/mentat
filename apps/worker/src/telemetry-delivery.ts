/** `refused`: the collector answered without a 2xx and holds nothing of it; `uncertain`: no answer (timeout, network), it may hold it. */
export type DeliveryOutcome = 'delivered' | 'refused' | 'uncertain';

/**
 * One request to the collector of the declared destination, bounded in time, never following a redirect. Whatever the collector answers
 * is never read, so nothing received changes the product; a 2xx is never taken as more than an acceptance.
 */
export async function postTelemetry(endpoint: string, body: unknown, timeoutMs: number): Promise<DeliveryOutcome> {
  const controller = new AbortController();
  const timeout = setTimeout(() => { controller.abort(); }, timeoutMs);
  timeout.unref();
  try {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    await response.body?.cancel();
    return response.ok ? 'delivered' : 'refused';
  } catch {
    return 'uncertain';
  } finally {
    clearTimeout(timeout);
  }
}

/** The endpoint `path` at the origin of a declared destination, which must be a credential-free HTTP(S) URL. */
export function telemetryEndpoint(destination: string, path: string): string {
  const url = new URL(destination);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('Telemetry requires a credential-free HTTP(S) destination.');
  }
  return new URL(path, url.origin).href;
}
