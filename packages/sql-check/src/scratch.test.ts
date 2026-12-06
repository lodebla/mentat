import { Client } from 'pg';
import { expect, it } from 'vitest';
import { createScratchDatabase, repositoryRoot } from './scratch';

// SQL2: the scratch database is dropped on SIGINT/SIGTERM. The handlers must be in place before CREATE DATABASE is sent: a signal that
// arrives while Postgres creates it, before the reply, must still drop it.

it('installs the interruption cleanup before it sends CREATE DATABASE, and drops the database', async () => {
  const adminUrl = process.env.MENTAT_TEST_DATABASE_URL;
  if (!adminUrl) throw new Error('Set MENTAT_TEST_DATABASE_URL to a Postgres admin URL: the scratch database tests need a real database.');
  const handlersBefore = process.listenerCount('SIGTERM');
  const handlersAtCreate: number[] = [];
  // Observes the admin connection without changing it: records the SIGTERM handlers at the moment CREATE DATABASE leaves.
  const query = Client.prototype.query;
  Client.prototype.query = function observed(this: Client, ...args: Parameters<Client['query']>) {
    if (typeof args[0] === 'string' && args[0].startsWith('CREATE DATABASE')) handlersAtCreate.push(process.listenerCount('SIGTERM'));
    return Reflect.apply(query, this, args);
  } as Client['query'];
  let name: string;
  try {
    const database = await createScratchDatabase(repositoryRoot, adminUrl);
    name = new URL(database.url).pathname.slice(1);
    await database.drop();
  } finally {
    Client.prototype.query = query;
  }
  expect(handlersAtCreate).toEqual([handlersBefore + 1]);
  expect(process.listenerCount('SIGTERM')).toBe(handlersBefore);
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    expect((await admin.query('SELECT count(*)::int AS left FROM pg_database WHERE datname = $1', [name])).rows).toEqual([{ left: 0 }]);
  } finally {
    await admin.end();
  }
});
