import type { IncomingHttpHeaders } from 'node:http';

export interface CrossSiteRefusal {
  readonly status: 403 | 415;
  readonly error: 'cross_site_request' | 'unsupported_media_type';
  readonly message: string;
  /** For the server's log only, never in the response: what was received and what was expected. */
  readonly logDetail?: string;
}

const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

function originOf(text: string | undefined): string | null {
  if (!text) return null;
  try {
    const url = new URL(text);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
  } catch {
    return null;
  }
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * The CSRF rule of every API request that changes state (login included, which no cookie protects). The `SameSite=Strict`
 * cookie alone leaves the login open to a cross-site form, which would sign the victim into the attacker's account.
 * - An `Origin` must be the instance's own: the host the request reached, or `MENTAT_PUBLIC_URL` behind a proxy that rewrites it.
 * - A browser (it sends `Sec-Fetch-Site`) must send `Origin`, as every current browser does for these methods.
 * - Without `Origin` (CLI, SDK in Node, scripts) a body must be `application/json`: a form cannot send it, and a cross-site
 *   `fetch` with it needs a CORS preflight the instance never grants.
 */
export function crossSiteRefusal(method: string | undefined, path: string | undefined, headers: IncomingHttpHeaders, publicUrl: string | undefined): CrossSiteRefusal | null {
  if (!path?.startsWith('/api/') || safeMethods.has(method ?? 'GET')) return null;
  const message = 'Requests that change data must come from this instance.';
  const origin = single(headers.origin);
  if (origin !== undefined) {
    const host = single(headers.host);
    const allowed = new Set([originOf(publicUrl), host ? originOf(`http://${host}`) : null, host ? originOf(`https://${host}`) : null]);
    const requested = originOf(origin);
    if (requested === null || !allowed.has(requested)) {
      const expected = [...allowed].filter((entry): entry is string => entry !== null).join(' or ') || 'none (no Host header and no MENTAT_PUBLIC_URL)';
      return {
        status: 403, error: 'cross_site_request', message,
        logDetail: `Origin ${JSON.stringify(origin)} is not this instance's; expected ${expected}. Behind a proxy that does not keep the Host header (with its port), set MENTAT_PUBLIC_URL.`,
      };
    }
  } else if (headers['sec-fetch-site'] !== undefined) {
    return { status: 403, error: 'cross_site_request', message, logDetail: 'A browser request (Sec-Fetch-Site present) without an Origin header.' };
  }
  const hasBody = Number(single(headers['content-length']) ?? '0') > 0 || headers['transfer-encoding'] !== undefined;
  const contentType = single(headers['content-type'])?.split(';', 1)[0]?.trim().toLowerCase();
  if ((hasBody || contentType !== undefined) && contentType !== 'application/json') {
    return { status: 415, error: 'unsupported_media_type', message: 'Send the request body as application/json.' };
  }
  return null;
}
