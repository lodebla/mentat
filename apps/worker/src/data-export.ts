import { randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { createTransport, type Transporter } from 'nodemailer';
import {
  claimDataExport, claimDataExportEmail, completeDataExport, dataExportCategories, dataExportDownloadPath, dataExportFileName, DATA_EXPORT_LEASE_SECONDS,
  expireDataExports, failDataExport, liveDataExportFiles, recordDataExportEmailFailure, renewDataExportLease, reportDataExportProgress,
  type DataExportCategory, type DatabaseConnection,
} from '@mentat/db';
import { exportDirectory } from '../../../packages/instance/src/export-directory';
import { ZipWriter, ZipTooLargeError } from './zip-writer';
import type { WorkerSlots } from './worker-slots';

/**
 * F22: the worker side of the personal export. Builds the archive of one account at a time in a background slot, streaming every
 * category from the database to the ZIP file; expires the links that ran out and erases every file no live export owns; sends the
 * completion email (link and deadline only).
 */

export const DATA_EXPORT_FORMAT_VERSION = '1';

class ExportWithdrawnError extends Error {}

/** A JSON document written as a stream: the header, then each record as it arrives, never the whole array in memory. */
async function* jsonDocument(category: DataExportCategory, records: AsyncIterable<unknown>): AsyncIterable<string> {
  yield `{\n  "schemaVersion": ${JSON.stringify(category.schemaVersion)},\n  "category": ${JSON.stringify(category.id)},\n  "records": [`;
  let first = true;
  let batch = '';
  for await (const record of records) {
    batch += `${first ? '\n    ' : ',\n    '}${JSON.stringify(record)}`;
    first = false;
    if (batch.length >= 64 * 1024) {
      yield batch;
      batch = '';
    }
  }
  yield `${batch}${first ? ']' : '\n  ]'}\n}\n`;
}

/** The README: what each file is, in words; readable without Mentat, and never presented as something to import elsewhere. */
function readme(input: { readonly accountId: string; readonly exportedAt: string; readonly linkDays: number; readonly categories: readonly DataExportCategory[] }): string {
  const lines = [
    '# Esportazione personale di Mentat',
    '',
    `Account: \`${input.accountId}\`. Esportazione creata il ${input.exportedAt} (UTC). Formato dell'archivio: versione ${DATA_EXPORT_FORMAT_VERSION}.`,
    '',
    'Questo archivio contiene i dati del prodotto che il tuo account ha prodotto in Mentat, compresi i progetti archiviati, in file leggibili senza Mentat e senza database:',
    '',
    '- `manifest.json`: versione del formato, data, account e l\'elenco delle categorie (id, produttore, file, versione dello schema, descrizione).',
    '- `data/<categoria>.json`: un file JSON per categoria, con `schemaVersion`, `category` e `records` (un oggetto per dato). Le date sono ISO 8601 in UTC; gli identificativi sono quelli stabili di Mentat, così i file si collegano tra loro (per esempio `projectId`, `sessionId`, `exerciseId`).',
    '- `sessions/<projectId>/<sessionId>.md`: ogni sessione di studio come conversazione in Markdown, nell\'ordine in cui è avvenuta, con i contenuti che il Tutor ti ha mostrato (spiegazioni a passi, confronti, previsioni, diagrammi e grafici); i diagrammi e i grafici sono in `sessions/<projectId>/<sessionId>/<artifactId>.svg`.',
    '- `attachments/<projectId>/<attachmentId>/<nome originale>`: gli allegati originali ancora presenti, compresi quelli archiviati e non ancora cancellati. Gli allegati cancellati compaiono solo come voce in `data/attachments.json`.',
    '',
    'Non sono inclusi: segreti e credenziali (password, token Git, chiavi dei provider, accessi), esercizi preparati e mai somministrati, copie inviate alla telemetria e i loro pseudonimi, il codice dei repository importati (restano URL e commit; le citazioni del codice indicano file e righe, senza il testo citato) e i dati di altri account.',
    '',
    'Esclusi per scelta, perché non sono dati che hai visto o prodotto ma materiale di lavoro di Mentat: le richieste inviate ai modelli e le loro risposte grezze (tracce dei provider), i riassunti di contesto che il Tutor usa per sé, le misure e i motivi tecnici della preparazione dei diagrammi, la sorgente e il disegno di un diagramma che hai segnalato o che non si è potuto mostrare (ne restano lo stato e la descrizione), il risultato di una previsione a cui non hai ancora risposto con i suoi diagrammi, i criteri e la soluzione di un esercizio prima della sua valutazione.',
    '',
    'Ogni nuova esportazione sostituisce la precedente: quando ne richiedi una, il file di quella pronta viene cancellato dal server.',
    '',
    'L\'archivio è una copia per la consultazione e la conservazione personale: Mentat non lo usa come formato di ripristino o di trasferimento tra istanze.',
    '',
    `Il link per scaricarlo vale ${input.linkDays} giorni dalla preparazione; poi il file viene cancellato dal server.`,
    '',
    '## Categorie',
    '',
  ];
  for (const category of input.categories) {
    lines.push(`### \`${category.id}\``, '', `File: \`${category.file}\`. Produttore: ${category.producer}. Versione dello schema: ${category.schemaVersion}.`, '', category.description, '');
    if (category.fields.length > 0) {
      lines.push('Campi di ogni record:', '');
      for (const [name, meaning] of category.fields) lines.push(`- \`${name}\`: ${meaning}`);
      lines.push('');
    }
  }
  return lines.join('\n');
}

/** A name that stays one path segment inside the archive, whatever the original name was. */
function safeSegment(name: string): string {
  const cleaned = [...name].map((character) => (character === '/' || character === '\\' || character.charCodeAt(0) < 0x20 ? '_' : character)).join('')
    .replace(/^\.+$/, '_').slice(0, 200);
  return cleaned || '_';
}

/** Records, files and slices of a file written between two renewals of the lease inside a category. */
const RENEW_EVERY = 100;

interface BuildInput {
  readonly exportId: string;
  readonly accountId: string;
  readonly attempt: number;
  readonly path: string;
  readonly linkDays: number;
  readonly now: () => Date;
  readonly leaseSeconds: number;
  readonly categories: readonly DataExportCategory[];
}

/** Builds one export; throws ExportWithdrawnError when it stopped being this worker's to build. */
async function buildArchive(database: DatabaseConnection, input: BuildInput): Promise<number> {
  const exportedAt = input.now().toISOString();
  const { categories } = input;
  const steps = categories.length + 2;
  let done = 0;
  const report = async () => {
    if (!await reportDataExportProgress(database.pool, { exportId: input.exportId, attempt: input.attempt, done, total: steps, now: input.now(), leaseSeconds: input.leaseSeconds })) throw new ExportWithdrawnError();
  };
  const advance = async () => {
    done += 1;
    await report();
  };
  // A long category (many attachments, exercises or sessions) also renews the lease as it goes, and stops as soon as the export is no
  // longer this worker's (withdrawn by an erasure); the timer of `runDataExports` keeps the lease alive between two renewals.
  let sinceRenewal = 0;
  async function* renewing<T>(items: AsyncIterable<T> | Iterable<T>): AsyncIterable<T> {
    for await (const item of items) {
      sinceRenewal += 1;
      if (sinceRenewal >= RENEW_EVERY) {
        sinceRenewal = 0;
        if (!await renewDataExportLease(database.pool, { exportId: input.exportId, attempt: input.attempt, leaseSeconds: input.leaseSeconds })) throw new ExportWithdrawnError();
      }
      yield item;
    }
  }
  await report();
  const zip = await ZipWriter.create(input.path, new Date(exportedAt));
  // Every category is read in one read-only snapshot: the archive is consistent even while the learner keeps studying.
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const manifest = {
      formatVersion: DATA_EXPORT_FORMAT_VERSION,
      exportedAt,
      accountId: input.accountId,
      categories: categories.map(({ id, producer, file, schemaVersion, description }) => ({ id, producer, file, schemaVersion, description })),
      sessions: 'sessions/<projectId>/<sessionId>.md',
      artifacts: 'sessions/<projectId>/<sessionId>/<artifactId>.svg',
      attachments: 'attachments/<projectId>/<attachmentId>/<nome originale>',
    };
    await zip.add('README.md', [readme({ accountId: input.accountId, exportedAt, linkDays: input.linkDays, categories })]);
    await zip.add('manifest.json', [`${JSON.stringify(manifest, null, 2)}\n`]);
    await advance();
    const context = { client, accountId: input.accountId };
    for (const category of categories) {
      await zip.add(category.file, jsonDocument(category, renewing(category.records(context))));
      for await (const file of renewing(category.files?.(context) ?? [])) {
        await zip.add(file.path.map(safeSegment).join('/'), renewing(file.chunks));
      }
      await advance();
    }
    await client.query('COMMIT');
    const size = await zip.finish();
    await advance();
    return size;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    await zip.abort();
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Builds every export waiting for a worker, one after the other, each in a background slot. A timer renews the lease every third of it,
 * from the claim to the end of the build: while the export waits for its slot (the slots may be busy with preparations and imports for
 * longer than the lease) and while it is written, however slow its records are. `categories` defaults to every category of the producers.
 */
export async function runDataExports(
  database: DatabaseConnection,
  slots: Pick<WorkerSlots, 'run'>,
  now: () => Date,
  linkDays: number,
  options: { readonly leaseSeconds?: number; readonly categories?: readonly DataExportCategory[] } = {},
): Promise<void> {
  const directory = exportDirectory();
  const leaseSeconds = options.leaseSeconds ?? DATA_EXPORT_LEASE_SECONDS;
  const categories = options.categories ?? dataExportCategories();
  for (;;) {
    const claimed = await claimDataExport(database.pool, now(), leaseSeconds);
    if (!claimed) return;
    const lease = { exportId: claimed.exportId, attempt: claimed.attempt, leaseSeconds };
    const renewal = setInterval(() => {
      renewDataExportLease(database.pool, lease).catch((error: unknown) => { console.error('Data export lease renewal failed:', error instanceof Error ? error.name : 'unknown'); });
    }, leaseSeconds * 1000 / 3);
    try {
      await slots.run({ jobId: randomUUID(), type: 'data_export', interactive: false }, async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const partial = join(directory, `${dataExportFileName(claimed.exportId, true)}.${claimed.attempt}`);
        const final = join(directory, dataExportFileName(claimed.exportId));
        try {
          await rm(partial, { force: true });
          const size = await buildArchive(database, { ...claimed, path: partial, linkDays, now, leaseSeconds, categories });
          const completed = await completeDataExport(database.pool, { exportId: claimed.exportId, attempt: claimed.attempt, byteSize: size, linkDays, now: now() },
            () => rename(partial, final));
          if (!completed) await rm(partial, { force: true });
        } catch (error) {
          await rm(partial, { force: true });
          if (error instanceof ExportWithdrawnError) return;
          const code = error instanceof ZipTooLargeError ? 'archive_too_large' : 'build_failed';
          console.error(`Data export failed with code: ${code}`, error instanceof Error ? error.name : 'unknown');
          await failDataExport(database.pool, { exportId: claimed.exportId, attempt: claimed.attempt, code, now: now() });
        }
      });
    } finally {
      clearInterval(renewal);
    }
  }
}

const EXPORT_FILE = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.zip(\.partial\.\d+)?$/;

/**
 * Expires the links that ran out, then erases from the export directory every file no live export owns: expired, failed, withdrawn by an
 * erasure, of a deleted account, or left by a crash. Unknown files are left alone.
 */
export async function sweepDataExports(database: DatabaseConnection, now: Date): Promise<void> {
  await expireDataExports(database.pool, now);
  const directory = exportDirectory();
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const files = names.flatMap((name) => {
    const match = EXPORT_FILE.exec(name);
    return match ? [{ name, exportId: match[1]!, partial: match[2] !== undefined }] : [];
  });
  for (let start = 0; start < files.length; start += 500) {
    const batch = files.slice(start, start + 500);
    const live = await liveDataExportFiles(database.pool, [...new Set(batch.map(({ exportId }) => exportId))], now);
    for (const file of batch) {
      // The archive stays while it can be downloaded (or is being renamed into place); a partial file only while its export is at work.
      const state = live.get(file.exportId);
      if (state === 'building' || (state === 'downloadable' && !file.partial)) continue;
      await rm(join(directory, file.name), { force: true });
    }
  }
}

let transport: { readonly url: string; readonly transporter: Transporter } | null = null;

/** The completion email: the link and its deadline, never a content of the export. */
export function dataExportEmail(input: { readonly exportId: string; readonly expiresAt: Date; readonly appUrl: string | null; readonly linkDays: number }): { subject: string; text: string } {
  const link = input.appUrl ? `${input.appUrl.replace(/\/+$/, '')}${dataExportDownloadPath(input.exportId)}` : null;
  return {
    subject: 'La tua esportazione di Mentat è pronta',
    text: [
      'La tua esportazione dei dati di Mentat è pronta.',
      '',
      link ? `Scaricala, dopo aver effettuato l'accesso, da: ${link}` : `Scaricala dall'app, in «Account», dopo aver effettuato l'accesso (esportazione ${input.exportId}).`,
      '',
      `Il link vale ${input.linkDays} giorni dalla preparazione, fino al ${input.expiresAt.toISOString().replace('T', ' ').slice(0, 16)} UTC; poi il file viene cancellato.`,
      'Se non hai chiesto tu questa esportazione, cambia la password e chiudi gli accessi da «Account».',
    ].join('\n'),
  };
}

/** Sends the pending completion emails, one per export, at most once each. */
export async function sendDataExportEmails(database: DatabaseConnection, linkDays: number, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  const url = environment.MENTAT_SMTP_URL?.trim();
  const from = environment.MENTAT_SMTP_FROM?.trim();
  if (!url || !from) return;
  for (;;) {
    const claimed = await claimDataExportEmail(database.pool);
    if (!claimed) return;
    if (transport?.url !== url) transport = { url, transporter: createTransport({ url, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 60_000 }) };
    const message = dataExportEmail({ exportId: claimed.exportId, expiresAt: claimed.expiresAt, appUrl: environment.MENTAT_PUBLIC_URL?.trim() || null, linkDays });
    try {
      await transport.transporter.sendMail({ from, to: claimed.email, subject: message.subject, text: message.text });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : 'unknown';
      console.error(`Data export email failed with code: ${code}`);
      await recordDataExportEmailFailure(database.pool, claimed.exportId);
    }
  }
}
