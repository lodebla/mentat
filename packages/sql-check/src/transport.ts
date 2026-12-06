import type { EventEmitter } from 'node:events';
import type { Client } from 'pg';

/**
 * Parse/Describe of SQL text on a connection of `pg`, without ever binding or executing it.
 *
 * `pg` has no public API for a statement Describe, so this module, and only this module, drives the connection object of `pg`
 * (`client.connection`, an internal of `pg/lib/connection.js`): it takes the protocol replies away from the `Client` and sends, for each
 * text, an unnamed Parse, a statement Describe and a Sync. No Bind and no Execute are ever written. The client is unusable for ordinary
 * queries afterwards. `transport.test.ts` fails if a `pg` upgrade changes what this relies on.
 */

export interface DescribedField {
  readonly name: string;
  readonly tableID: number;
  readonly columnID: number;
  readonly dataTypeID: number;
}

export type Description =
  /** `fields` is empty for a statement that returns no rows. */
  | { readonly ok: true; readonly params: readonly number[]; readonly fields: readonly DescribedField[] }
  | { readonly ok: false; readonly message: string; readonly code?: string; readonly position?: number };

/** The connection broke, stayed silent past the deadline or answered outside the protocol: nothing it said can be trusted. */
export class TransportError extends Error {}

export interface Describer {
  describe(text: string): Promise<Description>;
  close(): Promise<void>;
}

interface Wire extends EventEmitter {
  parse(query: { name: string; text: string; types: number[] }): void;
  describe(message: { type: 'S'; name: string }): void;
  sync(): void;
  stream: { destroy(): void };
}

function isWire(value: unknown): value is Wire {
  if (!value || typeof value !== 'object') return false;
  const stream: unknown = Reflect.get(value, 'stream');
  return ['parse', 'describe', 'sync', 'on', 'removeAllListeners'].every((method) => typeof Reflect.get(value, method) === 'function')
    && !!stream && typeof stream === 'object' && typeof Reflect.get(stream, 'destroy') === 'function';
}

/** The replies to Parse, Describe and Sync. The `Client` listens to them too: they are taken from it. */
const REPLY_EVENTS = ['parseComplete', 'parameterDescription', 'rowDescription', 'noData', 'errorMessage', 'readyForQuery'] as const;

interface Pending {
  parsed: boolean;
  params?: readonly number[];
  fields?: readonly DescribedField[];
  error?: { message: string; code?: string; position?: number };
  done(result: Description): void;
  fail(error: TransportError): void;
}

/** Turns a connected, idle client into a describer. `deadlineMs` bounds each describe; past it the connection is destroyed. */
export function describer(client: Client, deadlineMs: number): Describer {
  const connection: unknown = Reflect.get(client, 'connection');
  if (!isWire(connection)) throw new TransportError('pg internals changed: client.connection has no parse/describe/sync');
  for (const event of REPLY_EVENTS) connection.removeAllListeners(event);

  let pending: Pending | undefined;
  let broken: TransportError | undefined;
  const breakWith = (error: TransportError) => {
    broken ??= error;
    const current = pending;
    pending = undefined;
    current?.fail(broken);
  };
  const outOfProtocol = (event: string) => () => breakWith(new TransportError(`unexpected ${event} with no describe pending`));

  connection.on('parseComplete', () => {
    if (!pending) return outOfProtocol('parseComplete')();
    pending.parsed = true;
  });
  connection.on('parameterDescription', (message: { dataTypeIDs?: unknown }) => {
    if (!pending) return outOfProtocol('parameterDescription')();
    if (!Array.isArray(message.dataTypeIDs)) return breakWith(new TransportError('pg internals changed: parameterDescription without dataTypeIDs'));
    pending.params = message.dataTypeIDs as number[];
  });
  connection.on('rowDescription', (message: { fields?: unknown }) => {
    if (!pending) return outOfProtocol('rowDescription')();
    if (!Array.isArray(message.fields)) return breakWith(new TransportError('pg internals changed: rowDescription without fields'));
    pending.fields = (message.fields as DescribedField[]).map(({ name, tableID, columnID, dataTypeID }) => ({ name, tableID, columnID, dataTypeID }));
  });
  connection.on('noData', () => {
    if (!pending) return outOfProtocol('noData')();
    pending.fields = [];
  });
  connection.on('errorMessage', (message: { message?: string; code?: string; position?: string }) => {
    if (!pending) return breakWith(new TransportError(`server error with no describe pending: ${message.message ?? 'unknown'}`));
    pending.error = { message: message.message ?? 'unknown error', code: message.code, position: message.position === undefined ? undefined : Number(message.position) };
  });
  connection.on('readyForQuery', () => {
    const current = pending;
    if (!current) return outOfProtocol('readyForQuery')();
    pending = undefined;
    if (current.error) return current.done({ ok: false, ...current.error });
    // A success needs every reply: a missing one means the events of `pg` no longer mean what this module expects.
    if (!current.parsed || !current.params || !current.fields) {
      const error = new TransportError('pg internals changed: incomplete reply to Parse/Describe');
      broken ??= error;
      return current.fail(error);
    }
    current.done({ ok: true, params: current.params, fields: current.fields });
  });
  connection.on('end', () => breakWith(new TransportError('connection closed by the server')));
  client.on('error', (error: Error) => breakWith(new TransportError(`connection error: ${error.message}`)));

  return {
    describe(text) {
      if (broken) return Promise.reject(broken);
      if (pending) return Promise.reject(new TransportError('describe calls must not overlap'));
      const { promise, resolve, reject } = Promise.withResolvers<Description>();
      const timer = setTimeout(() => {
        breakWith(new TransportError(`no reply to Parse/Describe within ${deadlineMs} ms`));
        connection.stream.destroy();
      }, deadlineMs);
      pending = {
        parsed: false,
        done: (result) => { clearTimeout(timer); resolve(result); },
        fail: (error) => { clearTimeout(timer); reject(error); },
      };
      connection.parse({ name: '', text, types: [] });
      connection.describe({ type: 'S', name: '' });
      connection.sync();
      return promise;
    },
    async close() {
      if (broken) {
        connection.stream.destroy();
        return;
      }
      await client.end();
    },
  };
}
