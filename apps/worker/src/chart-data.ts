import { createHash } from 'node:crypto';
import { connect as tlsConnect } from 'node:tls';
import type { Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import {
  CHART_DATA_DISABLED, CHART_DATA_SITE_NOT_ALLOWED, chartDataPolicy, dnsResolver, egressGet, EgressError,
  type Dialer, type Resolver,
} from '@mentat/egress';

/** What the generator declares in `dataSource`: the format decides how the body is read, never the Content-Type. */
export interface DataSourceRequest {
  readonly url: string;
  readonly format: 'csv' | 'json';
}

export interface DownloadedChartData {
  /** Records embedded as the chart's inline `data.values`. */
  readonly values: readonly Record<string, unknown>[];
  /** SHA-256 of the decoded body: byte-identical data is «Già aggiornato». */
  readonly sha256: string;
}

export type ChartDataFailure =
  /** The instance turned internet data off, or the site (or a redirect target) is not in its list. */
  | 'disabled' | 'site_not_allowed'
  /** The address, its resolution or a redirect broke the egress rules. */
  | 'address_refused'
  /** DNS failure, connection failure, timeout or an HTTP status other than 200. */
  | 'unreachable'
  /** Larger than the limit once decompressed, unknown encoding, or not valid CSV/JSON of records. */
  | 'too_large' | 'invalid_content';

export class ChartDataError extends Error {
  override readonly name = 'ChartDataError';
  constructor(readonly failure: ChartDataFailure, message: string) {
    super(`data_source_${failure}: ${message}`);
  }
}

/** Ten seconds for the whole download, DNS and redirects included; at most 1 MB once decompressed. */
export const CHART_DATA_TIMEOUT_MS = 10_000;
export const CHART_DATA_MAX_BYTES = 1_000_000;
export const CHART_DATA_MAX_JSON_DEPTH = 8;

export interface ChartDataOptions {
  readonly environment?: Record<string, string | undefined>;
  readonly resolver?: Resolver;
  readonly dialer?: Dialer;
}

/**
 * System boundary for API tests only: with MENTAT_TEST_MODE=1 the names are resolved by the DNS in
 * MENTAT_TEST_DNS_SERVER and a connection to an already verified `ip:443` listed in MENTAT_TEST_EGRESS_ROUTES
 * is carried to a local TLS origin. Address, port, TLS, redirect and size checks stay those of production.
 */
export function testEgressBoundary(environment: Record<string, string | undefined> = process.env): { resolver?: Resolver; dialer?: Dialer } {
  if (environment.MENTAT_TEST_MODE !== '1') return {};
  const server = environment.MENTAT_TEST_DNS_SERVER?.trim();
  const routes = environment.MENTAT_TEST_EGRESS_ROUTES ? JSON.parse(environment.MENTAT_TEST_EGRESS_ROUTES) as Record<string, string> : {};
  const dialer: Dialer = ({ address, port, servername }) => {
    const route = routes[`${address}:${port}`];
    const separator = route?.lastIndexOf(':') ?? -1;
    return route && separator > 0
      ? tlsConnect({ host: route.slice(0, separator), port: Number(route.slice(separator + 1)), servername, ALPNProtocols: ['http/1.1'] })
      : tlsConnect({ host: address, port, servername, ALPNProtocols: ['http/1.1'] });
  };
  return { ...(server ? { resolver: dnsResolver([server]) } : {}), ...(Object.keys(routes).length ? { dialer } : {}) };
}

function decoder(encoding: string): Readable | null | undefined {
  if (encoding === '' || encoding === 'identity') return null;
  if (encoding === 'gzip' || encoding === 'x-gzip') return createGunzip();
  if (encoding === 'deflate') return createInflate();
  if (encoding === 'br') return createBrotliDecompress();
  return undefined;
}

async function readLimited(body: Readable, encoding: string, signal: AbortSignal): Promise<Buffer> {
  const decompress = decoder(encoding);
  if (decompress === undefined) {
    body.destroy();
    throw new ChartDataError('invalid_content', `Unsupported content encoding «${encoding}».`);
  }
  const stream = decompress ? body.pipe(decompress as NodeJS.WritableStream & Readable) : body;
  if (decompress) body.once('error', (error) => decompress.destroy(error));
  const stop = () => { body.destroy(); stream.destroy(); };
  signal.addEventListener('abort', stop, { once: true });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += (chunk as Buffer).length;
      if (size > CHART_DATA_MAX_BYTES) {
        stop();
        throw new ChartDataError('too_large', `The data exceeds ${CHART_DATA_MAX_BYTES} bytes once decompressed.`);
      }
      chunks.push(chunk as Buffer);
    }
  } catch (error) {
    if (error instanceof ChartDataError) throw error;
    if (signal.aborted) throw new ChartDataError('unreachable', `The download exceeded ${CHART_DATA_TIMEOUT_MS / 1000} seconds.`);
    throw new ChartDataError(decompress ? 'invalid_content' : 'unreachable', `The data could not be read: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    signal.removeEventListener('abort', stop);
  }
  if (signal.aborted) throw new ChartDataError('unreachable', `The download exceeded ${CHART_DATA_TIMEOUT_MS / 1000} seconds.`);
  return Buffer.concat(chunks);
}

const NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

/** RFC 4180 CSV with a header row; numeric cells become numbers, empty cells null. Nothing is evaluated. */
export function parseCsv(text: string): Record<string, unknown>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let index = 0;
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => { endField(); rows.push(row); row = []; };
  while (index < text.length) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { field += '"'; index += 2; continue; }
      if (char === '"') { quoted = false; index++; continue; }
      field += char; index++; continue;
    }
    if (char === '"' && field === '') { quoted = true; index++; continue; }
    if (char === ',') { endField(); index++; continue; }
    if (char === '\r' && text[index + 1] === '\n') { endRow(); index += 2; continue; }
    if (char === '\n' || char === '\r') { endRow(); index++; continue; }
    field += char; index++;
  }
  if (quoted) throw new ChartDataError('invalid_content', 'A quoted CSV field is not closed.');
  if (field !== '' || row.length) endRow();
  const [header, ...records] = rows.filter((cells) => cells.length > 1 || cells[0] !== '');
  if (!header || header.some((name) => name.trim() === '') || new Set(header).size !== header.length) {
    throw new ChartDataError('invalid_content', 'The CSV needs a header row of distinct, non-empty column names.');
  }
  return records.map((cells, line) => {
    if (cells.length !== header.length) throw new ChartDataError('invalid_content', `CSV row ${line + 2} has ${cells.length} fields instead of ${header.length}.`);
    return Object.fromEntries(header.map((name, column) => {
      const cell = cells[column]!;
      return [name, cell === '' ? null : NUMBER.test(cell.trim()) ? Number(cell) : cell];
    }));
  });
}

/** A JSON array of records, at most `CHART_DATA_MAX_JSON_DEPTH` levels deep, checked before parsing. */
export function parseJsonRecords(text: string): Record<string, unknown>[] {
  let depth = 0;
  let inString = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (inString) {
      if (char === '\\') index++;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '[' || char === '{') {
      if (++depth > CHART_DATA_MAX_JSON_DEPTH) throw new ChartDataError('invalid_content', `JSON deeper than ${CHART_DATA_MAX_JSON_DEPTH} levels.`);
    } else if (char === ']' || char === '}') depth--;
  }
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { throw new ChartDataError('invalid_content', 'The data is not valid JSON.'); }
  if (!Array.isArray(parsed) || !parsed.every((record) => record !== null && typeof record === 'object' && !Array.isArray(record))) {
    throw new ChartDataError('invalid_content', 'JSON data must be an array of records.');
  }
  return parsed as Record<string, unknown>[];
}

/** The chart as the generator wrote it for a `dataSource`: a JSON object whose top-level `data` belongs to Mentat. */
export function generatorChartSpec(source: string): Record<string, unknown> {
  let spec: unknown;
  try { spec = JSON.parse(source); } catch { throw new Error('invalid_chart_json'); }
  if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('not_an_object');
  if ('data' in spec) throw new Error('data_source_conflict: with dataSource the chart has no data of its own; Mentat embeds the downloaded records.');
  return spec as Record<string, unknown>;
}

/** The same specification with the downloaded copy as its inline values. */
export function embedChartData(spec: Readonly<Record<string, unknown>>, values: readonly Record<string, unknown>[]): string {
  return JSON.stringify({ ...spec, data: { values } });
}

/** The stored chart without its embedded copy: «Aggiorna dati» keeps this specification and replaces only the data. */
export function chartSpecWithoutData(source: string): Record<string, unknown> {
  const spec = { ...(JSON.parse(source) as Record<string, unknown>) };
  delete spec.data;
  return spec;
}

function egressFailure(error: EgressError): ChartDataError {
  if (error.code === 'host_not_allowed') {
    return new ChartDataError(error.message === CHART_DATA_DISABLED ? 'disabled' : error.message === CHART_DATA_SITE_NOT_ALLOWED ? 'site_not_allowed' : 'address_refused',
      `${error.message} (${error.url})`);
  }
  if (error.code === 'dns_failed' || error.code === 'connect_failed' || error.code === 'aborted') return new ChartDataError('unreachable', error.message);
  return new ChartDataError('address_refused', `${error.code}: ${error.message}`);
}

/**
 * Downloads the chart data declared in `dataSource` through the single egress path: the instance policy at every hop,
 * one anonymous GET, ten seconds overall and 1 MB decompressed. The content is parsed by the declared format, never run.
 */
export async function downloadChartData(source: DataSourceRequest, options: ChartDataOptions = {}): Promise<DownloadedChartData> {
  const environment = options.environment ?? process.env;
  const boundary = testEgressBoundary(environment);
  const resolver = options.resolver ?? boundary.resolver;
  const dialer = options.dialer ?? boundary.dialer;
  const signal = AbortSignal.timeout(CHART_DATA_TIMEOUT_MS);
  const { promise: timedOut, reject } = Promise.withResolvers<never>();
  signal.addEventListener('abort', () => reject(new ChartDataError('unreachable', `The download exceeded ${CHART_DATA_TIMEOUT_MS / 1000} seconds.`)), { once: true });
  timedOut.catch(() => undefined);
  let response;
  try {
    // The DNS lookup cannot be cancelled: the race keeps it inside the same ten seconds.
    response = await Promise.race([egressGet(source.url, {
      hostPolicy: chartDataPolicy(environment), signal, ...(resolver ? { resolver } : {}), ...(dialer ? { dialer } : {}),
    }), timedOut]);
  } catch (error) {
    if (error instanceof ChartDataError) throw error;
    if (error instanceof EgressError) throw egressFailure(error);
    throw new ChartDataError('unreachable', error instanceof Error ? error.message : String(error));
  }
  if (response.status !== 200) {
    response.body.destroy();
    throw new ChartDataError('unreachable', `The site answered with HTTP ${response.status}.`);
  }
  const encoding = String(response.headers['content-encoding'] ?? '').trim().toLowerCase();
  const bytes = await Promise.race([readLimited(response.body, encoding, signal), timedOut]);
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes); } catch {
    throw new ChartDataError('invalid_content', 'The data is not UTF-8 text.');
  }
  const values = source.format === 'csv' ? parseCsv(text) : parseJsonRecords(text);
  if (values.length === 0) throw new ChartDataError('invalid_content', 'The data has no records.');
  return { values, sha256: createHash('sha256').update(bytes).digest('hex') };
}
