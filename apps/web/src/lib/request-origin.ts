import type { IncomingHttpHeaders } from 'node:http';
import { acceptedOrigins, originOf } from '../../../../packages/instance/src/instance-origin';

export interface CrossSiteRefusal {
  readonly status: 403 | 415;
  readonly error: 'cross_site_request' | 'unsupported_media_type';
  readonly message: string;
  /** For the server's log only, never in the response: what was received and what was expected. */
  readonly logDetail?: string;
}

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

const message = 'Requests that change data must come from this instance';

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The CSRF rule of every API request that changes state (login included, which no cookie protects). The `SameSite=Strict`
 * cookie alone leaves the login open to a cross-site form, which would sign the victim into the attacker's account.
 * - An `Origin` must be the instance's own (`acceptedOrigins`): the host the request reached, or `MENTAT_PUBLIC_URL` behind a proxy that
 *   rewrites it. The refusal names both addresses and the remedy: they are the requester's own Host and Origin, or the public address.
 * - A browser (it sends `Sec-Fetch-Site`) must send `Origin`, as every current browser does for these methods.
 * - Without `Origin` (CLI, SDK in Node, scripts) a body must be `application/json`: a form cannot send it, and a cross-site
 *   `fetch` with it needs a CORS preflight the instance never grants.
 */
export function crossSiteRefusal(method: string | undefined, path: string | undefined, headers: IncomingHttpHeaders, publicUrl: string | undefined): CrossSiteRefusal | null {
  if (!path?.startsWith('/api/') || safeMethods.has(method ?? 'GET')) return null;
  const origin = single(headers.origin);
  if (origin !== undefined) {
    const allowed = acceptedOrigins(single(headers.host), publicUrl);
    const requested = originOf(origin);
    if (requested === null || !allowed.includes(requested)) {
      const expected = allowed.join(' or ') || 'none (no Host header and no MENTAT_PUBLIC_URL)';
      const remedy = 'Behind a proxy that does not keep the Host header (with its port), set MENTAT_PUBLIC_URL to the address in the browser, or make the proxy forward the original Host.';
      return {
        status: 403, error: 'cross_site_request',
        message: `${message}: this request comes from ${requested ?? 'an Origin that is not an HTTP(S) address'}, but this instance's address is ${expected}. ${remedy}`,
        logDetail: `Origin ${JSON.stringify(origin)} is not this instance's; expected ${expected}. ${remedy}`,
      };
    }
  } else if (headers['sec-fetch-site'] !== undefined) {
    return { status: 403, error: 'cross_site_request', message: `${message}: a browser request without an Origin header is refused.`, logDetail: 'A browser request (Sec-Fetch-Site present) without an Origin header.' };
  }
  const hasBody = Number(single(headers['content-length']) ?? '0') > 0 || headers['transfer-encoding'] !== undefined;
  const contentType = single(headers['content-type'])?.split(';', 1)[0]?.trim().toLowerCase();
  if ((hasBody || contentType !== undefined) && contentType !== 'application/json') {
    return { status: 415, error: 'unsupported_media_type', message: 'Send the request body as application/json.' };
  }
  return null;
}
