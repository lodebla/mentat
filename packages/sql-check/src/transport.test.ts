import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { readCatalog, resultKind } from './catalog';
import { type Describer, describer, TransportError } from './transport';

// SQL2: the Parse/Describe transport drives an internal of `pg`. These tests fail loudly if a `pg` upgrade changes what it relies on, and
// prove that inspected SQL is never executed.

const adminUrl = process.env.MENTAT_TEST_DATABASE_URL;
const name = `mentat_sqlcheck_transport_${process.pid}_${randomUUID().replaceAll('-', '')}`;
let admin: Client;
let databaseUrl: string;
const opened: Client[] = [];

beforeAll(async () => {
  if (!adminUrl) throw new Error('Set MENTAT_TEST_DATABASE_URL to a Postgres admin URL: the transport tests need a real database.');
  admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${name}"`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  databaseUrl = url.toString();
  const setup = await connect();
  await setup.query('CREATE TABLE items (id integer PRIMARY KEY, label text NOT NULL, note text); CREATE SEQUENCE ticks');
});

afterAll(async () => {
  for (const client of opened) await client.end().catch(() => undefined);
  await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  await admin.end();
});

async function connect(): Promise<Client> {
  const client = new Client({ connectionString: databaseUrl });
  opened.push(client);
  await client.connect();
  return client;
}

/** A describer plus the type codes of every protocol message it writes to the server. */
async function recordingDescriber(deadlineMs = 10_000): Promise<{ wire: Describer; client: Client; sent: string[] }> {
  const client = await connect();
  const sent: string[] = [];
  const stream: { write(chunk: Uint8Array, ...rest: unknown[]): boolean } = Reflect.get(Reflect.get(client, 'connection'), 'stream');
  const write = stream.write.bind(stream);
  stream.write = (chunk, ...rest) => {
    // Each frontend message: a type byte and a length that counts itself and the body.
    for (let offset = 0; offset + 5 <= chunk.length; offset += 1 + Buffer.from(chunk).readUInt32BE(offset + 1)) sent.push(String.fromCharCode(chunk[offset]!));
    return write(chunk, ...rest);
  };
  return { wire: describer(client, deadlineMs), client, sent };
}

describe('Parse/Describe transport', () => {
  it('returns the parameter types and the columns with their table origin', async () => {
    const { wire } = await recordingDescriber();
    const description = await wire.describe('SELECT id, label, note || $2 AS extra FROM items WHERE id = $1');
    expect(description).toEqual({
      ok: true,
      params: [23, 25],
      fields: [
        { name: 'id', tableID: expect.any(Number), columnID: 1, dataTypeID: 23 },
        { name: 'label', tableID: expect.any(Number), columnID: 2, dataTypeID: 25 },
        { name: 'extra', tableID: 0, columnID: 0, dataTypeID: 25 },
      ],
    });
    expect(await wire.describe('UPDATE items SET label = $1')).toEqual({ ok: true, params: [25], fields: [] });
    await wire.close();
  });

  it('returns what Postgres rejects, with the SQLSTATE and the position, and keeps working', async () => {
    const { wire } = await recordingDescriber();
    expect(await wire.describe('SELECT nickname FROM items')).toEqual({ ok: false, message: 'column "nickname" does not exist', code: '42703', position: 8 });
    expect(await wire.describe('SELECT 1 AS one')).toMatchObject({ ok: true, params: [] });
    await wire.close();
  });

  it('shows which statements Postgres analyses at Parse: queries and cursor declarations yes, utility statements no', async () => {
    const { wire } = await recordingDescriber();
    expect(await wire.describe('DECLARE probe NO SCROLL CURSOR FOR SELECT nickname FROM items')).toMatchObject({ ok: false, code: '42703' });
    expect(await wire.describe('DELETE FROM nowhere')).toMatchObject({ ok: false, code: '42P01' });
    // Postgres looks these tables up only when it executes the statement.
    expect(await wire.describe('ALTER TABLE nowhere DISABLE TRIGGER USER')).toMatchObject({ ok: true });
    expect(await wire.describe('TRUNCATE nowhere')).toMatchObject({ ok: true });
    await wire.close();
  });

  it('never binds or executes the inspected SQL', async () => {
    const { wire, sent } = await recordingDescriber();
    for (const text of ["INSERT INTO items (id, label) VALUES (1, 'written')", "SELECT nextval('ticks')", 'DELETE FROM items', 'DROP TABLE items']) {
      expect(await wire.describe(text)).toMatchObject({ ok: true });
    }
    await wire.close();
    // Parse, Describe, Sync, and the Terminate of close(): never Bind (B) nor Execute (E) nor a simple Query (Q).
    expect(new Set(sent)).toEqual(new Set(['P', 'D', 'S', 'X']));
    const observer = await connect();
    expect((await observer.query('SELECT count(*)::int AS rows FROM items')).rows).toEqual([{ rows: 0 }]);
    expect((await observer.query('SELECT is_called FROM ticks')).rows).toEqual([{ is_called: false }]);
  });

  it('gives up after the deadline instead of waiting, and refuses to answer afterwards', async () => {
    const locker = await connect();
    await locker.query('BEGIN');
    await locker.query('LOCK TABLE items IN ACCESS EXCLUSIVE MODE');
    const { wire } = await recordingDescriber(300);
    // Parse analysis needs a lock on the table, so the describe waits behind the locker.
    await expect(wire.describe('SELECT id FROM items')).rejects.toThrow(new TransportError('no reply to Parse/Describe within 300 ms'));
    await expect(wire.describe('SELECT 1')).rejects.toThrow(TransportError);
    await locker.query('ROLLBACK');
    await wire.close();
  });

  it('fails a describe when the server ends the connection', async () => {
    const { wire, client } = await recordingDescriber();
    const pid: unknown = Reflect.get(client, 'processID');
    await admin.query('SELECT pg_terminate_backend($1)', [pid]);
    await expect(wire.describe('SELECT 1')).rejects.toThrow(TransportError);
    await wire.close();
  });

  it('knows the result category of every type the installed pg parses', async () => {
    const reader = await connect();
    const catalog = await readCatalog(reader);
    // A `pg` upgrade that adds a parser makes its type (or its array elements) unsupported, rows unchecked, until the checker has a sample.
    const unsupported = [...catalog.types.keys()].filter((oid) => {
      const kind = resultKind(catalog, oid);
      return kind.kind === 'unsupported' || (kind.kind === 'value' && kind.element?.kind === 'unsupported');
    });
    expect(unsupported.map((oid) => catalog.types.get(oid)?.name)).toEqual([]);
    expect(resultKind(catalog, 20)).toEqual({ kind: 'value', category: 'string' });
    expect(resultKind(catalog, 23)).toEqual({ kind: 'value', category: 'number' });
    expect(resultKind(catalog, 1184)).toEqual({ kind: 'value', category: 'Date' });
    expect(resultKind(catalog, 1001)).toEqual({ kind: 'value', category: 'array', element: { kind: 'value', category: 'Buffer' } });
    expect(resultKind(catalog, 1016)).toEqual({ kind: 'value', category: 'array', element: { kind: 'value', category: 'string' } });
    expect(resultKind(catalog, 1007)).toEqual({ kind: 'value', category: 'array', element: { kind: 'value', category: 'number' } });
    expect(resultKind(catalog, 3802)).toEqual({ kind: 'json' });
  });
});
