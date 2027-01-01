import { Resolver as DnsResolver, resolve4, resolve6 } from 'node:dns/promises';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { classifyAddress } from './addresses';

export type EgressErrorCode =
  | 'invalid_url'
  | 'scheme_not_https'
  | 'credentials_in_url'
  | 'port_not_allowed'
  | 'host_not_allowed'
  | 'dns_failed'
  | 'address_blocked'
  | 'insecure_redirect'
  | 'invalid_redirect'
  | 'too_many_redirects'
  | 'connect_failed'
  | 'aborted';

export class EgressError extends Error {
  override readonly name = 'EgressError';
  /**
   * For `connect_failed`: whether a TLS connection to one of the addresses was established, so the request may have reached the
   * origin. False means no request left.
   */
  readonly connected?: boolean;
  constructor(
    readonly code: EgressErrorCode,
    /** The address being checked or contacted when the request was refused. */
    readonly url: string,
    message: string,
    /** For redirect refusals: the target the origin pointed to. */
    readonly location?: string,
    details?: { readonly cause: unknown; readonly connected: boolean },
  ) {
    super(message, details === undefined ? undefined : { cause: details.cause });
    if (details !== undefined) this.connected = details.connected;
  }
}

export type HostDecision =
  | { readonly allow: true; /** Explicitly authorised internal host: skips the public-address requirement only. */ readonly allowNonPublicAddresses?: boolean }
  | { readonly allow: false; readonly reason: string };

export type HostPolicyContext = {
  /** 0 for the initial address, 1..3 for redirects. */
  readonly hop: number;
  /** The address that redirected here; undefined on the initial hop. */
  readonly previous?: URL;
};

/** Consumer-owned policy: site allowlists, same-host-only redirects, authorised internal hosts. */
export type HostPolicy = (url: URL, context: HostPolicyContext) => HostDecision;

/** System boundary: returns every A and AAAA record of a hostname. */
export type Resolver = (hostname: string) => Promise<readonly string[]>;

/** System boundary: opens the TLS connection to a verified IP, authenticating `servername`. */
export type Dialer = (target: { readonly address: string; readonly port: number; readonly servername: string }) => TLSSocket;

export type EgressOptions = {
  readonly hostPolicy: HostPolicy;
  /** Ports accepted besides none: defaults to 443 only. */
  readonly allowedPorts?: readonly number[];
  readonly signal?: AbortSignal;
  readonly resolver?: Resolver;
  readonly dialer?: Dialer;
};

export type ApprovedTarget = {
  readonly url: URL;
  readonly hostname: string;
  readonly port: number;
  /** Verified addresses, in resolution order. Connections must use one of these and never resolve again. */
  readonly addresses: readonly string[];
};

export type EgressHop = { readonly url: string; readonly address: string };

export type EgressResponse = {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  /** Undecoded response stream; size, time and content limits belong to the consumer. */
  readonly body: IncomingMessage;
  readonly finalUrl: string;
  readonly hops: readonly EgressHop[];
};

export type EgressRequest = EgressOptions & {
  readonly method?: 'GET' | 'POST';
  readonly body?: Uint8Array;
  /**
   * When the next verified address of the host is tried. `'any_error'` (default, for idempotent requests): after any failure.
   * `'before_connection'` (for a request that must not be repeated, such as a push notification): only while no TLS connection was
   * established, so the request is never sent twice.
   */
  readonly addressFallback?: 'any_error' | 'before_connection';
  /** Headers evaluated per hop so a consumer can bind credentials to an exact origin. */
  readonly headers?: (url: URL, context: HostPolicyContext) => Readonly<Record<string, string>>;
};

export const MAX_REDIRECTS = 3;
export const USER_AGENT = 'Mentat';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const FORBIDDEN_REQUEST_HEADERS: Record<string, true> = { cookie: true, referer: true, host: true, 'user-agent': true, 'proxy-authorization': true };

async function resolveAll(hostname: string, lookups: Pick<DnsResolver, 'resolve4' | 'resolve6'>): Promise<readonly string[]> {
  const settled = await Promise.allSettled([lookups.resolve4(hostname), lookups.resolve6(hostname)]);
  const addresses = settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
  if (addresses.length === 0) {
    const failure = settled.find((result) => result.status === 'rejected');
    throw failure?.status === 'rejected' ? failure.reason : new Error('No address records');
  }
  return addresses;
}

const systemResolver: Resolver = (hostname) => resolveAll(hostname, { resolve4, resolve6 });

/** Every A and AAAA record from the given DNS servers (`ip` or `ip:port`) instead of the system ones. */
export function dnsResolver(servers: readonly string[]): Resolver {
  const resolver = new DnsResolver();
  resolver.setServers([...servers]);
  return (hostname) => resolveAll(hostname, resolver);
}

const systemDialer: Dialer = ({ address, port, servername }) =>
  tlsConnect({ host: address, port, servername, ALPNProtocols: ['http/1.1'] });

/**
 * Runs the complete address check for one URL: https only, no credentials, allowed
 * port, consumer host policy, IP-literal normalisation and verification of every
 * resolved A/AAAA record. One blocked address refuses the whole host.
 */
export async function approveUrl(input: string | URL, options: EgressOptions, context: HostPolicyContext = { hop: 0 }): Promise<ApprovedTarget> {
  const original = String(input);
  let url: URL;
  try {
    // The WHATWG parser canonicalises decimal, hexadecimal, octal and shortened IPv4 literals.
    url = new URL(original);
  } catch {
    throw new EgressError('invalid_url', original, 'The address is not a valid URL.');
  }
  if (url.protocol !== 'https:') throw new EgressError('scheme_not_https', original, 'Only https addresses are allowed.');
  if (url.username !== '' || url.password !== '') {
    throw new EgressError('credentials_in_url', original, 'Addresses must not contain credentials.');
  }
  const port = url.port === '' ? 443 : Number(url.port);
  if (!(options.allowedPorts ?? [443]).includes(port)) {
    throw new EgressError('port_not_allowed', original, `Port ${port} is not allowed.`);
  }
  const decision = options.hostPolicy(url, context);
  if (!decision.allow) {
    throw new EgressError('host_not_allowed', original, decision.reason, context.hop > 0 ? original : undefined);
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (hostname === '') throw new EgressError('invalid_url', original, 'The address has no host.');
  let resolved: readonly string[];
  if (isIP(hostname) !== 0) {
    resolved = [hostname];
  } else {
    try {
      resolved = await (options.resolver ?? systemResolver)(hostname);
    } catch (cause) {
      throw new EgressError('dns_failed', original, `The host could not be resolved: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    if (resolved.length === 0) throw new EgressError('dns_failed', original, 'The host has no address records.');
  }

  const addresses: string[] = [];
  for (const candidate of resolved) {
    const verdict = classifyAddress(candidate);
    if (verdict.allowed) {
      addresses.push(verdict.address);
    } else if (decision.allowNonPublicAddresses === true && verdict.reason !== 'invalid') {
      addresses.push(candidate);
    } else {
      throw new EgressError('address_blocked', original, `The host resolves to a blocked address (${verdict.reason}).`);
    }
  }
  return { url, hostname, port, addresses };
}

function requestOnce(
  target: ApprovedTarget,
  address: string,
  headers: Record<string, string>,
  method: 'GET' | 'POST',
  body: Uint8Array | undefined,
  options: EgressOptions,
  attempt: { connected: boolean },
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const host = isIP(target.hostname) === 6 ? `[${target.hostname}]` : target.hostname;
    // A single-use agent whose only socket is bound to the verified IP: no pooling,
    // no proxy from the environment and no second resolution.
    const agent = new HttpsAgent({ keepAlive: false, maxSockets: 1 });
    agent.createConnection = () => {
      const socket = (options.dialer ?? systemDialer)({ address, port: target.port, servername: target.hostname });
      // Before the handshake completes the request cannot have left; after it, it may have reached the origin.
      socket.once('secureConnect', () => { attempt.connected = true; });
      return socket;
    };
    const requestHeaders = {
      ...headers,
      host: target.port === 443 ? host : `${host}:${target.port}`,
      'user-agent': USER_AGENT,
      ...(body === undefined ? {} : { 'content-length': String(body.byteLength) }),
    };
    const request = httpsRequest({
      method,
      agent,
      host: address,
      port: target.port,
      path: `${target.url.pathname}${target.url.search}`,
      setHost: false,
      headers: requestHeaders,
      signal: options.signal,
    });
    request.once('response', resolve);
    request.once('error', reject);
    request.end(body);
  });
}

/**
 * Sends a GET or POST through the single egress path. Every hop repeats
 * {@link approveUrl}, connects to a verified IP with TLS on the host name, and
 * redirects are followed by hand.
 */
export async function egressRequest(input: string | URL, request: EgressRequest): Promise<EgressResponse> {
  const hops: EgressHop[] = [];
  let context: HostPolicyContext = { hop: 0 };
  let next: string | URL = input;
  let method = request.method ?? 'GET';
  let body = request.body;
  for (;;) {
    const target = await approveUrl(next, request, context);
    const current = target.url.href;
    if (request.signal?.aborted) throw new EgressError('aborted', current, 'The request was aborted.');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers?.(target.url, context) ?? {})) {
      if (FORBIDDEN_REQUEST_HEADERS[name.toLowerCase()] !== true && name.toLowerCase() !== 'content-length') {
        headers[name.toLowerCase()] = value;
      }
    }

    let response: IncomingMessage | undefined;
    let failure: unknown;
    let used = '';
    const attempt = { connected: false };
    for (const address of target.addresses) {
      try {
        response = await requestOnce(target, address, headers, method, body, request, attempt);
        used = address;
        break;
      } catch (cause) {
        failure = cause;
        if (request.signal?.aborted) break;
        if (attempt.connected && request.addressFallback === 'before_connection') break;
      }
    }
    if (!response) {
      if (request.signal?.aborted) throw new EgressError('aborted', current, 'The request was aborted.');
      // `connected` and the cause (its `code`, such as ECONNREFUSED) tell a consumer whether the request could have been sent.
      throw new EgressError('connect_failed', current, `The host could not be reached: ${failure instanceof Error ? failure.message : String(failure)}`, undefined, {
        cause: failure, connected: attempt.connected,
      });
    }
    hops.push({ url: current, address: used });

    const status = response.statusCode ?? 0;
    if (!REDIRECT_STATUSES.has(status)) {
      return { status, headers: response.headers, body: response, finalUrl: current, hops };
    }
    response.destroy();
    const location = response.headers.location;
    let redirected: URL;
    try {
      redirected = new URL(location ?? '', target.url);
    } catch {
      throw new EgressError('invalid_redirect', current, 'The redirect has no valid target.', location);
    }
    if (location === undefined || location === '') {
      throw new EgressError('invalid_redirect', current, 'The redirect has no valid target.', location);
    }
    if (redirected.protocol === 'http:') {
      throw new EgressError('insecure_redirect', current, 'The redirect downgrades to http.', redirected.href);
    }
    if (context.hop >= MAX_REDIRECTS) {
      throw new EgressError('too_many_redirects', current, `More than ${MAX_REDIRECTS} redirects.`, redirected.href);
    }
    if ((status === 301 || status === 302 || status === 303) && method === 'POST') {
      method = 'GET';
      body = undefined;
    }
    context = { hop: context.hop + 1, previous: target.url };
    next = redirected;
  }
}

export function egressGet(input: string | URL, request: EgressRequest): Promise<EgressResponse> {
  return egressRequest(input, { ...request, method: 'GET', body: undefined });
}
