import type { PoolClient } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema';

export { schema };
export type { NodePgDatabase };
export type DatabaseEventListener = PoolClient;
export const projectCreationQueue = 'project.create';
export const secretRotationQueue = 'secret.rotate';

export interface DatabaseConnection {
  readonly db: NodePgDatabase<typeof schema>;
  readonly pool: Pool;
}

export function createDatabase(connectionString = process.env.DATABASE_URL): DatabaseConnection {
  if (!connectionString) {
    throw new Error('DATABASE_URL is required.');
  }

  const pool = new Pool({ connectionString, max: 10, application_name: 'mentat' });
  return { db: drizzle(pool, { schema }), pool };
}
export * from './provider-verifications';
export * from './instance-identity';
export * from './accounts';
