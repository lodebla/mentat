import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream, existsSync, openSync, readSync, closeSync, readdirSync, readFileSync, rmSync, renameSync, statSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  applyDeletionRegister, createDatabase, otherVersionHeartbeats, readDeletionRegister, HEARTBEAT_FRESH_SECONDS,
  type DatabaseConnection, type DeletionRegister, type RegisterApplication,
} from '@mentat/db';
import { appliedMigrations, applyMigrations, compareSchema, MIGRATION_ADVISORY_LOCK } from '../../../packages/db/src/migrations';
import { instanceClock } from '../../../packages/instance/src/clock';
import { readLimits } from '../../../packages/instance/src/limits';
import { readBuildInfo } from '../../../packages/instance/src/build-info';

type Pool = DatabaseConnection['pool'];

/**
 * F24: `mentat dump`, `mentat restore`, `mentat backups expire` and `mentat update` (§16.10, §16.13).
 *
 * A dump is one file: a first line naming the format, a JSON header (creation instant, build version, schema, the minimal deletion
 * register, size and sha256 of the database part) and the database as `pg_dump` custom format. The master key is a file of its own and is
 * never read here. A restore checks the whole file before touching anything, restores into a temporary database, migrates it, applies the
 * merged register and the expiries, and only then takes the place of the active database.
 */
const DUMP_MAGIC = 'MENTAT-DUMP 1\n';
const BACKUP_RETENTION_DAYS = 90;
const DAY_MS = 86_400_000;
/** The header of a dump is read at most this far: a file longer without its end of header is not a dump. */
const HEADER_LIMIT_BYTES = 256 * 1024 * 1024;

interface DumpHeader {
  readonly format: 'mentat-dump';
  readonly createdAt: string;
  readonly buildVersion: string;
  readonly schema: readonly string[];
  readonly register: DeletionRegister;
  readonly database: { readonly format: 'pg_dump-custom'; readonly byteSize: number; readonly sha256: string };
}

class UnsafeDumpError extends Error {}

function connectionString(): string {
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error('DATABASE_URL is required.');
  return value;
}

function databaseName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
}

function withDatabase(url: string, name: string): string {
  const next = new URL(url);
  next.pathname = `/${encodeURIComponent(name)}`;
  return next.toString();
}

const quoteIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** The connection of the PostgreSQL client tools, from the URL, without the password on the command line. */
function pgEnvironment(url: string): NodeJS.ProcessEnv {
  const parsed = new URL(url);
  const sslMode = parsed.searchParams.get('sslmode');
  return {
    ...process.env,
    PGHOST: decodeURIComponent(parsed.hostname).replace(/^\[(.*)\]$/, '$1'),
    PGPORT: parsed.port || '5432',
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
    PGDATABASE: databaseName(url),
    ...(sslMode ? { PGSSLMODE: sslMode } : {}),
  };
}

async function runTool(executable: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  const child = spawn(executable, [...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const [code] = await once(child, 'close') as [number | null];
  if (code !== 0) throw new Error(`${executable} failed (${code}): ${stderr.trim()}`);
}

async function sha256OfFile(path: string, start = 0): Promise<{ sha256: string; byteSize: number }> {
  const hash = createHash('sha256');
  let byteSize = 0;
  for await (const chunk of createReadStream(path, { start })) {
    hash.update(chunk as Buffer);
    byteSize += (chunk as Buffer).length;
  }
  return { sha256: hash.digest('hex'), byteSize };
}

function option(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

/** Reads and checks the header of a dump; the offset of the database part. */
function readDumpHeader(path: string): { header: DumpHeader; offset: number } {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (error) {
    throw new UnsafeDumpError(`The dump ${path} cannot be read (${error instanceof Error ? error.message : 'unknown error'}).`);
  }
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    let end = -1;
    const buffer = Buffer.alloc(1024 * 1024);
    while (end < 0 && total < HEADER_LIMIT_BYTES) {
      const read = readSync(fd, buffer, 0, buffer.length, total);
      if (read === 0) break;
      const chunk = Buffer.from(buffer.subarray(0, read));
      const searchFrom = Math.max(0, DUMP_MAGIC.length - total);
      const newline = chunk.indexOf(0x0a, searchFrom);
      chunks.push(chunk);
      if (newline >= 0) end = total + newline;
      total += read;
    }
    const head = Buffer.concat(chunks);
    if (head.subarray(0, DUMP_MAGIC.length).toString('utf8') !== DUMP_MAGIC || end < 0) {
      throw new UnsafeDumpError(`${path} is not a Mentat dump.`);
    }
    let header: DumpHeader;
    try {
      header = JSON.parse(head.subarray(DUMP_MAGIC.length, end).toString('utf8')) as DumpHeader;
    } catch {
      throw new UnsafeDumpError(`The header of the dump ${path} is unreadable.`);
    }
    if (header?.format !== 'mentat-dump' || typeof header.createdAt !== 'string' || !Array.isArray(header.schema) || !header.register
      || !Array.isArray(header.register.entries) || !header.database || typeof header.database.sha256 !== 'string') {
      throw new UnsafeDumpError(`The header of the dump ${path} is incomplete.`);
    }
    return { header, offset: end + 1 };
  } finally {
    closeSync(fd);
  }
}

/** The whole dump, checked: size and sha256 of the database part as the header declares them. */
async function verifiedDump(path: string): Promise<{ header: DumpHeader; offset: number }> {
  const dump = readDumpHeader(path);
  const actual = await sha256OfFile(path, dump.offset);
  if (actual.byteSize !== dump.header.database.byteSize || actual.sha256 !== dump.header.database.sha256) {
    throw new UnsafeDumpError(`The dump ${path} is damaged or incomplete (${actual.byteSize} of ${dump.header.database.byteSize} bytes, checksum ${actual.sha256 === dump.header.database.sha256 ? 'matching' : 'different'}).`);
  }
  const schema = compareSchema(dump.header.schema);
  if (schema.kind === 'newer') {
    throw new UnsafeDumpError(`The dump ${path} comes from a newer version (${schema.unknown.join(', ')}): restore it with that version.`);
  }
  return dump;
}

async function withPool<T>(url: string, work: (pool: Pool) => Promise<T>): Promise<T> {
  const { pool } = createDatabase(url, 2);
  try {
    return await work(pool);
  } finally {
    await pool.end();
  }
}

export async function runDumpCommand(args: readonly string[]): Promise<void> {
  const output = option(args, '--output');
  if (!output || args.length !== 2) throw new Error('Usage: mentat dump --output <file>');
  const target = resolve(output);
  if (existsSync(target)) throw new Error(`${target} already exists: a dump never overwrites another.`);
  const url = connectionString();
  const createdAt = instanceClock().now();
  const work = mkdtempSync(join(dirname(target), `.${basename(target)}-`));
  try {
    const database = join(work, 'database.pgdump');
    await runTool('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', `--file=${database}`], pgEnvironment(url));
    // Read after the database part: the register then holds at least every deletion the database part reflects.
    const { schema, register } = await withPool(url, async (pool) => ({ schema: await appliedMigrations(pool), register: await readDeletionRegister(pool) }));
    const { sha256, byteSize } = await sha256OfFile(database);
    const header: DumpHeader = {
      format: 'mentat-dump', createdAt: createdAt.toISOString(), buildVersion: readBuildInfo().version, schema, register,
      database: { format: 'pg_dump-custom', byteSize, sha256 },
    };
    const partial = join(work, 'dump.partial');
    const file = createWriteStream(partial, { mode: 0o600 });
    file.write(DUMP_MAGIC);
    file.write(`${JSON.stringify(header)}\n`);
    await pipeline(createReadStream(database), file);
    renameSync(partial, target);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  console.log(`Dump written to ${target} (created ${createdAt.toISOString()}). The master key is not in it: keep the key file separately.`);
}

/** The backends still using the database, other than this one. */
async function otherConnections(admin: Pool, name: string): Promise<number> {
  return (await admin.query<{ count: number }>('SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [name])).rows[0]?.count ?? 0;
}

async function databaseExists(admin: Pool, name: string): Promise<boolean> {
  return ((await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name])).rowCount ?? 0) > 0;
}

export async function runRestoreCommand(args: readonly string[]): Promise<void> {
  const input = option(args, '--input');
  const latestBackup = option(args, '--latest-backup');
  const json = args.includes('--json');
  const expected = 2 + (latestBackup === undefined ? 0 : 2) + (json ? 1 : 0);
  if (!input || args.length !== expected || (args.includes('--latest-backup') && !latestBackup)) {
    throw new Error('Usage: mentat restore --input <dump> [--latest-backup <dump>] [--json]');
  }
  const url = connectionString();
  const now = instanceClock().now();
  const activeName = databaseName(url);
  // Everything is checked before anything is touched: a damaged or newer dump leaves the active database as it is.
  const dump = await verifiedDump(resolve(input));
  const latest = latestBackup ? await verifiedDump(resolve(latestBackup)) : null;

  // The maintenance database of the same server: a database cannot be renamed or dropped from a connection to itself.
  const { pool: admin } = createDatabase(withDatabase(url, 'postgres'), 1);
  const temporaryName = `mentat_restore_${randomBytes(12).toString('hex')}`;
  let temporaryExists = false;
  try {
    const activeExists = await databaseExists(admin, activeName);
    const activeRegister = activeExists ? await withPool(url, async (pool) => (await appliedMigrations(pool)).includes('0082_F24_backup_restore.sql') ? readDeletionRegister(pool) : null) : null;
    await admin.query(`CREATE DATABASE ${quoteIdentifier(temporaryName)}`);
    temporaryExists = true;
    const temporaryUrl = withDatabase(url, temporaryName);
    const work = mkdtempSync(join(tmpdir(), 'mentat-restore-'));
    try {
      const database = join(work, 'database.pgdump');
      await pipeline(createReadStream(resolve(input), { start: dump.offset }), createWriteStream(database, { mode: 0o600 }));
      const copied = await sha256OfFile(database);
      if (copied.sha256 !== dump.header.database.sha256) throw new UnsafeDumpError('The dump changed while it was being restored.');
      try {
        await runTool('pg_restore', ['--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', `--dbname=${temporaryName}`, database], pgEnvironment(temporaryUrl));
      } catch (error) {
        throw new UnsafeDumpError(`The dump cannot be opened safely: ${error instanceof Error ? error.message : 'pg_restore failed'}`);
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    const exportDirectory = process.env.MENTAT_EXPORT_DIR;
    const limits = readLimits();
    const applied: RegisterApplication = await withPool(temporaryUrl, async (pool) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK]);
        await applyMigrations(client, now);
        // Nothing runs on the restored data yet: the heartbeats it carries are of processes long gone.
        await client.query('DELETE FROM runtime_heartbeats');
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw error;
      } finally {
        client.release();
      }
      return applyDeletionRegister(pool, [dump.header.register, ...(activeRegister ? [activeRegister] : []), ...(latest ? [latest.header.register] : [])], {
        now, restoreWindowDays: limits.attachments.restoreWindowDays, graceDays: limits.accountDeletionGraceDays,
        // Without an export directory nothing can be told about the archives: they are left to the export sweep.
        archiveExists: (fileName) => !exportDirectory || existsSync(join(exportDirectory, fileName)),
      });
    });
    // Only now does the restored database take the place of the active one, and only with web app and worker stopped.
    if (activeExists) {
      for (let attempt = 0; await otherConnections(admin, activeName) > 0; attempt += 1) {
        if (attempt >= 40) throw new Error(`The database ${activeName} is still in use: stop the web app and the worker before \`mentat restore\`.`);
        await delay(250);
      }
      const previousName = `mentat_replaced_${randomBytes(12).toString('hex')}`;
      await admin.query(`ALTER DATABASE ${quoteIdentifier(activeName)} RENAME TO ${quoteIdentifier(previousName)}`);
      try {
        await admin.query(`ALTER DATABASE ${quoteIdentifier(temporaryName)} RENAME TO ${quoteIdentifier(activeName)}`);
      } catch (error) {
        await admin.query(`ALTER DATABASE ${quoteIdentifier(previousName)} RENAME TO ${quoteIdentifier(activeName)}`);
        throw error;
      }
      temporaryExists = false;
      await admin.query(`DROP DATABASE ${quoteIdentifier(previousName)} WITH (FORCE)`);
    } else {
      await admin.query(`ALTER DATABASE ${quoteIdentifier(temporaryName)} RENAME TO ${quoteIdentifier(activeName)}`);
      temporaryExists = false;
    }
    const outcome = {
      status: 'restored' as const,
      dump: { createdAt: dump.header.createdAt, buildVersion: dump.header.buildVersion },
      registers: { dump: dump.header.register.entries.length, active: activeRegister?.entries.length ?? null, latestBackup: latest?.header.register.entries.length ?? null },
      applied,
    };
    if (json) console.log(JSON.stringify(outcome));
    else {
      console.log(`Restored the dump of ${dump.header.createdAt}; the deletion register (${applied.entries} entries) was applied before opening the data.`);
      if (!latest) console.log('No more recent backup was given (--latest-backup): only the register of the dump and of the active database were merged.');
      console.log('Start the web app and the worker; the master key is not part of the dump.');
    }
  } finally {
    if (temporaryExists) await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(temporaryName)} WITH (FORCE)`).catch(() => undefined);
    await admin.end();
  }
}

export async function runBackupsCommand(args: readonly string[]): Promise<void> {
  const directory = option(args, '--dir');
  if (args[0] !== 'expire' || !directory || args.length !== 3 || args[1] !== '--dir') throw new Error('Usage: mentat backups expire --dir <directory>');
  const now = instanceClock().now();
  const expired: string[] = [];
  const kept: string[] = [];
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    if (!statSync(path).isFile()) continue;
    let createdAt: number;
    try {
      createdAt = Date.parse(readDumpHeader(path).header.createdAt);
    } catch {
      continue; // Not a Mentat dump: not ours to remove.
    }
    if (now.getTime() - createdAt >= BACKUP_RETENTION_DAYS * DAY_MS) {
      rmSync(path, { force: true });
      expired.push(name);
    } else {
      kept.push(name);
    }
  }
  console.log(JSON.stringify({ expired, kept, retentionDays: BACKUP_RETENTION_DAYS }));
}

/** The volumes the update must find as they were: the key file and the export archives. */
function volumeState(): { keyring: 'preserved' | 'absent'; exports: 'preserved' | 'absent' } {
  const keyFile = process.env.MENTAT_MASTER_KEY_FILE;
  const exportDirectory = process.env.MENTAT_EXPORT_DIR;
  return {
    keyring: keyFile && existsSync(keyFile) ? 'preserved' : 'absent',
    exports: exportDirectory && existsSync(exportDirectory) ? 'preserved' : 'absent',
  };
}

function volumeFingerprint(): string {
  const keyFile = process.env.MENTAT_MASTER_KEY_FILE;
  const exportDirectory = process.env.MENTAT_EXPORT_DIR;
  const hash = createHash('sha256');
  if (keyFile && existsSync(keyFile)) hash.update(readFileSync(keyFile));
  if (exportDirectory && existsSync(exportDirectory)) hash.update(readdirSync(exportDirectory).sort().join('\n'));
  return hash.digest('hex');
}

export async function runUpdateCommand(args: readonly string[]): Promise<void> {
  const json = args.includes('--json');
  if (args.length !== (json ? 1 : 0)) throw new Error('Usage: mentat update [--json]');
  const url = connectionString();
  const version = readBuildInfo().version;
  const volumesBefore = volumeFingerprint();
  const database = createDatabase(url, 1);
  let applied: string[];
  try {
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      // The same lock as every migration run: a second update waits here, and finds nothing left to apply.
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK]);
      const now = instanceClock().now();
      const others = await otherVersionHeartbeats(client, { version, now });
      if (others.length > 0) {
        throw new Error(`Another version is still running against this database (${others.map((other) => `${other.kind} ${other.version}, heartbeat ${other.beatAt.toISOString()}`).join('; ')}): stop it and wait ${HEARTBEAT_FRESH_SECONDS} seconds before updating to ${version}.`);
      }
      const schema = compareSchema(await appliedMigrations(client));
      if (schema.kind === 'newer') {
        throw new Error(`The database schema is newer than version ${version} (${schema.unknown.join(', ')}): a downgrade goes only through \`mentat restore\` of the dump taken before the update.`);
      }
      applied = await applyMigrations(client, now);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await database.pool.end();
  }
  if (volumeFingerprint() !== volumesBefore) throw new Error('The key file or the export archives changed during the update: check the volumes before starting the services.');
  const report = {
    status: 'updated' as const,
    version,
    applied,
    // The preliminary dump is the operator's documented step: the update never takes it.
    backup: 'not_performed' as const,
    // The model suite is not run here: the roles must be verified again with `mentat models verify`.
    modelsReverificationRequired: true,
    volumes: volumeState(),
  };
  if (json) console.log(JSON.stringify(report));
  else {
    console.log(`Updated to ${version}: ${applied.length} migrations applied. No backup was taken by the update.`);
    console.log('Verify the model roles again (`mentat models verify`) before relying on them.');
  }
}
