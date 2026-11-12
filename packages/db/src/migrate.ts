import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';

const migrationDirectory = resolve(fileURLToPath(new URL('../migrations/', import.meta.url)));
const advisoryLock = 475839102;

async function migrate(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error('DATABASE_URL is required to run migrations.');
  }

  const pool = new Pool({ connectionString, max: 1, application_name: 'mentat-migrations' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [advisoryLock]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS mentat_schema_migrations (
        name text PRIMARY KEY,
        applied_at timestamptz NOT NULL
      )
    `);

    const files = (await readdir(migrationDirectory)).filter((file) => file.endsWith('.sql')).sort();
    for (const name of files) {
      const applied = await client.query('SELECT 1 FROM mentat_schema_migrations WHERE name = $1', [name]);
      if (applied.rowCount !== 0) {
        continue;
      }
      const migration = await readFile(resolve(migrationDirectory, name), 'utf8');
      await client.query(migration);
      await client.query('INSERT INTO mentat_schema_migrations (name, applied_at) VALUES ($1, $2)', [name, new Date()]);
    }

    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

migrate().catch((error: unknown) => {
  console.error('Database migration failed:', error);
  process.exitCode = 1;
});
