import { randomUUID } from 'node:crypto';
import type { WebResource } from '@mentat/contract';
import { approveUrl, egressRequest, testEgressBoundary, type EgressResponse, type HostPolicy } from '@mentat/egress';
import { rankSearchResults, safeResultHost, type WebContentType, type WebSearchLevel } from './web-search-ranking';

/**
 * Outbound web search through the configured SearXNG instance (https://docs.searxng.org/dev/search_api.html). Only the query,
 * format, language, safe-search level and an optional time range and category leave the instance; no result is ever fetched.
 */

export type WebSearchInput = {
  /** Exact `https://<host>/search` of the configured instance, checked by the caller and again here. */
  readonly endpoint: string;
  readonly query: string;
  readonly learningTarget: string;
  readonly level: WebSearchLevel;
  readonly type: WebContentType | 'any';
  readonly language: string;
  readonly recent: boolean;
  readonly signal: AbortSignal;
  readonly now: Date;
};

/** Every failure, whatever its cause: never carries the response body, the endpoint or the query. */
export class WebSearchError extends Error {
  override readonly name = 'WebSearchError';
  constructor(readonly reason: 'invalid_request' | 'unavailable' | 'aborted') {
    super(reason === 'invalid_request' ? 'Richiesta di ricerca non valida.' : 'La ricerca sul web non è disponibile.');
  }
}

/** The whole search, DNS, response stream and result checks included. */
export const WEB_SEARCH_TIMEOUT_MS = 5_000;
export const WEB_SEARCH_MAX_BYTES = 512 * 1024;
export const WEB_SEARCH_MAX_RESOURCES = 2;
/** Result URLs checked through DNS before giving up: bounds the work on a page of unreachable hosts. */
const MAX_URL_CHECKS = 6;

const OPERATOR_WORDS = new Set(['AND', 'OR', 'NOT', 'NEAR']);
const URL_TLDS = 'com|org|net|it|io|edu|gov|info|eu|co|uk|de|fr|es|ly|me|app|dev|ai|xyz|biz|tv|ru|cn|us|ch|be|nl';
const CATEGORIES: Partial<Record<WebContentType | 'any', string>> = { video: 'videos', paper: 'science' };

/**
 * A query fit to leave the instance: 2 to 96 characters, at most 12 topical words, no e-mail addresses, URLs or domains, phone
 * numbers or long digit runs, opaque tokens, code, line breaks or search-engine operators.
 */
export function validWebQuery(query: string): boolean {
  if (typeof query !== 'string') return false;
  const text = query.trim();
  if (text.length < 2 || text.length > 96) return false;
  if (/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(text) || !/\p{L}/u.test(text)) return false;
  if (/[@{}<>;`\\|$[\]"*~^=#&%_:]/.test(text) || /\.\.|\/\//.test(text)) return false;
  // Long digit runs, and phone numbers written in groups: nine digits or more joined by short separators.
  if (/\d{5,}/.test(text) || (text.match(/\+?\d(?:[\s().\/-]{0,2}\d)+/g) ?? []).some((run) => (run.match(/\d/g)?.length ?? 0) >= 9)) return false;
  const words = text.split(/\s+/);
  if (words.length > 12) return false;
  return words.every((word) => {
    if (OPERATOR_WORDS.has(word) || /^[-+!]/.test(word) || !/[\p{L}\p{N}]/u.test(word)) return false;
    if (Array.from(word).length > 24) return false;
    if (new RegExp(`^(?:www\\.)?[\\p{L}\\p{N}-]+(?:\\.[\\p{L}\\p{N}-]+)*\\.(?:${URL_TLDS})\\.?$`, 'iu').test(word)) return false;
    if (/\//.test(word) && /\.[a-z]{2,}/i.test(word)) return false;
    const digits = word.match(/\p{N}/gu)?.length ?? 0;
    return !(Array.from(word).length >= 8 && digits >= 3 && /\p{L}/u.test(word));
  });
}

function endpointUrl(endpoint: string): URL {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new WebSearchError('invalid_request');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/search'
    || endpoint !== url.href || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname)) {
    throw new WebSearchError('invalid_request');
  }
  return url;
}

function validInput(input: WebSearchInput): boolean {
  return validWebQuery(input.query)
    && /^[a-z]{2}$/.test(input.language)
    && (input.level === 'introductory' || input.level === 'advanced')
    && typeof input.recent === 'boolean'
    && input.now instanceof Date && !Number.isNaN(input.now.getTime())
    && typeof input.learningTarget === 'string';
}

/** Rejects once the signal aborts: DNS lookups cannot be cancelled, so every await races this. */
function abortion(signal: AbortSignal): Promise<never> {
  const { promise, reject } = Promise.withResolvers<never>();
  const fail = () => reject(new WebSearchError('aborted'));
  if (signal.aborted) fail();
  else signal.addEventListener('abort', fail, { once: true });
  promise.catch(() => undefined);
  return promise;
}

async function readCapped(response: EgressResponse, signal: AbortSignal): Promise<Buffer> {
  const body = response.body;
  const stop = () => body.destroy();
  signal.addEventListener('abort', stop, { once: true });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      size += (chunk as Buffer).length;
      if (size > WEB_SEARCH_MAX_BYTES) throw new WebSearchError('unavailable');
      chunks.push(chunk as Buffer);
    }
  } catch {
    throw new WebSearchError(signal.aborted ? 'aborted' : 'unavailable');
  } finally {
    signal.removeEventListener('abort', stop);
    body.destroy();
  }
  if (signal.aborted) throw new WebSearchError('aborted');
  return Buffer.concat(chunks);
}

async function queryProvider(endpoint: URL, input: WebSearchInput, signal: AbortSignal, aborted: Promise<never>): Promise<unknown> {
  const form = new URLSearchParams({ q: input.query.trim(), format: 'json', language: input.language, safesearch: '2' });
  if (input.recent) form.set('time_range', 'year');
  const category = CATEGORIES[input.type];
  if (category) form.set('categories', category);
  // Only the configured origin and path, and no redirect: any other hop is refused before it is contacted.
  const hostPolicy: HostPolicy = (url, context) => context.hop === 0 && url.origin === endpoint.origin && url.pathname === '/search' && url.search === ''
    ? { allow: true }
    : { allow: false, reason: 'Search provider redirects are not followed.' };
  let response: EgressResponse;
  try {
    response = await Promise.race([egressRequest(endpoint, {
      method: 'POST',
      body: new TextEncoder().encode(form.toString()),
      headers: () => ({ 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'accept-encoding': 'identity' }),
      hostPolicy,
      signal,
      ...testEgressBoundary(),
    }), aborted]);
  } catch {
    throw new WebSearchError(signal.aborted ? 'aborted' : 'unavailable');
  }
  const encoding = String(response.headers['content-encoding'] ?? 'identity').trim().toLowerCase();
  const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
  const declared = Number(response.headers['content-length'] ?? 0);
  if (response.status !== 200 || encoding !== 'identity' || !/^application\/(?:[\w.+-]+\+)?json\b/.test(contentType) || declared > WEB_SEARCH_MAX_BYTES) {
    response.body.destroy();
    throw new WebSearchError('unavailable');
  }
  const bytes = await Promise.race([readCapped(response, signal), aborted]);
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { results?: unknown }).results)) throw new Error('shape');
    return (parsed as { results: unknown[] }).results;
  } catch {
    throw new WebSearchError('unavailable');
  }
}

/**
 * Searches the configured SearXNG instance and returns at most {@link WEB_SEARCH_MAX_RESOURCES} resources, each with a URL that
 * passed the egress address checks; an empty list when no result is acceptable. Throws {@link WebSearchError} on any other failure.
 */
export async function searchWeb(input: WebSearchInput): Promise<WebResource[]> {
  const endpoint = endpointUrl(input.endpoint);
  if (!validInput(input)) throw new WebSearchError('invalid_request');
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(WEB_SEARCH_TIMEOUT_MS)]);
  const aborted = abortion(signal);
  if (signal.aborted) throw new WebSearchError('aborted');

  const results = await queryProvider(endpoint, input, signal, aborted);
  const ranked = rankSearchResults(results, {
    query: input.query, learningTarget: input.learningTarget, level: input.level, type: input.type, language: input.language,
    recent: input.recent, now: input.now, providerHost: endpoint.hostname,
  });

  const learningTarget = input.learningTarget.replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  const boundary = testEgressBoundary();
  const resultPolicy: HostPolicy = (url) => safeResultHost(url.hostname, endpoint.hostname)
    ? { allow: true }
    : { allow: false, reason: 'Unsafe result host.' };
  const resources: WebResource[] = [];
  for (const candidate of ranked.slice(0, MAX_URL_CHECKS)) {
    if (resources.length === WEB_SEARCH_MAX_RESOURCES) break;
    try {
      await Promise.race([approveUrl(candidate.url, { hostPolicy: resultPolicy, signal, ...boundary }), aborted]);
    } catch {
      if (signal.aborted) throw new WebSearchError('aborted');
      continue;
    }
    resources.push({
      resourceId: randomUUID(),
      url: candidate.url,
      title: candidate.title,
      contentType: candidate.contentType,
      source: candidate.source,
      learningTarget,
      reasonForSelection: candidate.reasonForSelection,
      estimatedDuration: candidate.estimatedDuration,
      language: candidate.language,
    });
  }
  return resources;
}
