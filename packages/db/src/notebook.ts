import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { NOTEBOOK_LIMITS, PERSONAL_MARKDOWN_LIMIT, notebookMarkdown, personalImageAlt, type Notebook, type NotebookDocument, type NotebookImport, type NotebookPassage, type UpdateNotebookRequest, type WebResource } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, completedReceipt, runCommand, storeCommand, type CommandOutcome, type CommandScope } from './assessment';
import { withdrawAccountDataExports } from './data-exports';
import { isProjectArchived, projectArchivedConflict } from './object-lifecycle';
import { READ_PASSAGE_CHARS, notebookChunks, personalPage, relocatedAnchors } from './notebook-text';
import { indexTerms, matchingParagraphs, rankNotebook, searchTerms, type NotebookHit } from './notebook-rank';

type Owner = { accountId: string; projectId: string };
type Source = Omit<NotebookDocument, 'sourceId' | 'version'>;
/** No document: an identical copy was there before the project lock. */
type Import = { digest: string; document: Source | null };
type Write = Owner & UpdateNotebookRequest & { now: Date };
const activeProject = `p.id = $1 AND p.account_id = $2 AND NOT EXISTS (
  SELECT 1 FROM (SELECT transition FROM object_lifecycle_events
    WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text ORDER BY transition_order DESC LIMIT 1) last_state
  WHERE last_state.transition = 'archived')`;

export async function readNotebook(pool: Pool, owner: Owner): Promise<Notebook | null> {
  const result = await pool.query<Notebook>(`SELECT
    COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('sourceId', s.id, 'title', s.title, 'format', s.format,
        'url', s.url, 'version', s.version, 'figures', counts.total, 'recognized', counts.readable,
        'searchable', EXISTS(SELECT 1 FROM notebook_chunks c WHERE c.source_id = s.id))) ORDER BY s.created_at, s.version)
      FROM notebook_sources s CROSS JOIN LATERAL (SELECT count(*) AS total, count(*) FILTER (WHERE f.to_offset > f.from_offset + 1) AS readable
        FROM notebook_figures f WHERE f.source_id = s.id) counts WHERE s.project_id = p.id), '[]'::jsonb) AS sources,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('sourceId', s.id, 'version', m.version, 'start', m.from_offset, 'end', m.to_offset,
        'markId', m.id, 'kind', m.kind, 'note', m.note, 'quote', m.quote) ORDER BY s.created_at, m.from_offset, m.id)
      FROM notebook_sources s JOIN notebook_marks m ON m.source_id = s.id WHERE s.project_id = p.id), '[]'::jsonb) AS marks,
    COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('sourceId', s.id, 'version', l.version, 'start', l.from_offset,
        'linkId', l.id, 'clipped', l.entry_id IS NOT NULL AND e.author = 'tutor',
        'end', l.to_offset, 'quote', l.quote, 'entryId', e.id, 'sessionId', e.session_id, 'seq', e.seq, 'author', e.author,
        'explanation', CASE WHEN e.author = 'learner' AND e.teach_back IS NOT NULL THEN true END,
        'message', left(e.text, 220), 'markId', l.mark_id, 'via', l.via,
        'note', substr(m.note, l.note_position, l.note_length),
        'image', CASE WHEN f.slot IS NOT NULL THEN jsonb_build_object('label', f.label, 'recognized', f.to_offset > f.from_offset + 1) END
        )) ORDER BY e.seq DESC, l.from_offset, l.id)
      FROM notebook_sources s JOIN notebook_links l ON l.source_id = s.id
      LEFT JOIN notebook_marks m ON m.id = l.mark_id AND m.source_id = s.id
      JOIN tutor_entries e ON e.id = l.entry_id OR (e.turn_id = l.turn_id AND e.author = 'tutor' AND NOT e.interrupted)
      LEFT JOIN LATERAL (SELECT slot, label, from_offset, to_offset FROM notebook_figures
        WHERE source_id = s.id AND l.version = s.version AND from_offset < l.to_offset AND to_offset > l.from_offset
        ORDER BY from_offset LIMIT 1) f ON true
      WHERE s.project_id = p.id AND e.project_id = p.id AND e.delivery_status = 'delivered'), '[]'::jsonb) AS links
    FROM projects p WHERE ${activeProject}`, [owner.projectId, owner.accountId]);
  return result.rows[0] ?? null;
}

export async function readNotebookDocument(pool: Pool, input: Owner & { sourceId: string }): Promise<NotebookDocument | null> {
  const result = await pool.query<NotebookDocument & { url: string | null }>(
    `SELECT s.id AS "sourceId", s.version, s.title, s.format, s.url, s.body AS text, s.images
     FROM projects p JOIN notebook_sources s ON s.project_id = p.id WHERE ${activeProject} AND s.id = $3`,
    [input.projectId, input.accountId, input.sourceId]);
  if (!result.rows[0]) return null;
  const { url, ...doc } = result.rows[0];
  return url ? { ...doc, url } : doc;
}

export async function notebookQuote(client: PoolClient, projectId: string, passage: NotebookPassage): Promise<string | null> {
  if (passage.end <= passage.start || passage.end - passage.start > NOTEBOOK_LIMITS.passage) return null;
  const result = await client.query<{ body: string }>('SELECT body FROM notebook_sources WHERE project_id = $1 AND id = $2 AND version = $3',
    [projectId, passage.sourceId, passage.version]);
  const body = result.rows[0]?.body;
  if (!body || passage.end > body.length) return null;
  const quote = body.slice(passage.start, passage.end);
  return quote.trim() && quote.isWellFormed() ? quote : null;
}

export async function linkNotebookPassage(client: PoolClient, entryId: string, passage: NotebookPassage, quote: string): Promise<void> {
  await client.query(`INSERT INTO notebook_links (id, source_id, version, from_offset, to_offset, quote, entry_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7)`, [randomUUID(), passage.sourceId, passage.version, passage.start, passage.end, quote, entryId]);
}

/** Under the project lock, check the exact bounded copy that supplied each read. A missing note is not a document hit. */
export async function saveNotebookReads(client: PoolClient, projectId: string, turnId: string, hits: readonly NotebookHit[]) {
  // The index is replaced together with the document. Re-read only the covering chunk, not up to the complete file.
  const { rows } = await client.query<{ idx: number; base: number; body: string; pos: number | null; size: number | null }>(`
    WITH wanted AS (
      SELECT r.*, t.session_id FROM jsonb_to_recordset($3::jsonb) r(idx integer, "sourceId" uuid, version integer,
        start integer, "end" integer, "markId" uuid, note text, "selectedEntryId" uuid)
      JOIN notebook_sources s ON s.id = r."sourceId" AND s.project_id = $1 AND s.version = r.version
      JOIN projects p ON p.id = s.project_id
      JOIN tutor_turns t ON t.id = $2 AND t.project_id = p.id AND t.account_id = p.account_id AND t.status = 'running'
    )
    SELECT w.idx, c.from_offset AS base, c.body, NULL::integer AS pos, NULL::integer AS size
    FROM wanted w CROSS JOIN LATERAL (
      SELECT from_offset, body FROM notebook_chunks WHERE source_id = w."sourceId"
        AND from_offset BETWEEN w."end" - $4 AND w.start AND to_offset >= w."end" ORDER BY from_offset DESC LIMIT 1
    ) c WHERE w."markId" IS NULL AND w.note IS NULL AND w."selectedEntryId" IS NULL
    UNION ALL
    SELECT w.idx, m.from_offset, m.quote, strpos(m.note, w.note), char_length(w.note)
    FROM wanted w JOIN notebook_marks m ON m.id = w."markId" AND m.source_id = w."sourceId" AND m.version = w.version
    WHERE m.kind = 'note' AND m.from_offset = w.start AND w."selectedEntryId" IS NULL
    UNION ALL
    SELECT w.idx, l.from_offset, l.quote, NULL, NULL
    FROM wanted w JOIN notebook_links l ON l.source_id = w."sourceId" AND l.version = w.version
      AND l.from_offset = w.start AND l.to_offset = w."end"
    JOIN tutor_entries e ON e.id = l.entry_id AND e.session_id = w.session_id AND e.project_id = $1
    WHERE e.id = w."selectedEntryId" AND w."markId" IS NULL AND w.note IS NULL AND e.author = 'learner' AND e.from_notebook AND e.delivery_status = 'delivered'`,
  [projectId, turnId, JSON.stringify(hits.map(({ sourceId, version, start, end, markId, note, selectedEntryId }, idx) =>
    ({ idx, sourceId, version, start, end, markId, note, selectedEntryId }))), READ_PASSAGE_CHARS]);
  const verified = [];
  for (const { idx, base, body, pos, size } of rows) {
    const { sourceId, version, start, end, text, markId, selectedEntryId } = hits[idx]!;
    if (start < base || text.length !== end - start || !text.trim() || !text.isWellFormed() || !body.startsWith(text, start - base)) continue;
    if (markId && (!pos || !size)) continue;
    const via = selectedEntryId ? 'selection' : markId ? 'note' : 'search';
    verified.push({ sourceId, version, start, end, text, markId, via, pos, size });
  }
  if (!verified.length) return;
  await client.query(`INSERT INTO notebook_links (id, turn_id, source_id, version, from_offset, to_offset, quote, mark_id, via, note_position, note_length)
    SELECT gen_random_uuid(), $1, r."sourceId", r.version, r.start, r."end", r.text, r."markId", r.via, r.pos, r.size
    FROM jsonb_to_recordset($2::jsonb) r("sourceId" uuid, version integer, start integer, "end" integer, text text, "markId" uuid,
      via text, pos integer, size integer) ON CONFLICT DO NOTHING`, [turnId, JSON.stringify(verified)]);
}

async function persistDocument(client: PoolClient, scope: Write, sourceId: string, source: Source, previous?: NotebookDocument, digest?: string) {
  const { rows: [saved] } = await client.query<{ version: number }>(
    `INSERT INTO notebook_sources (id, project_id, title, format, url, body, images, created_at, content_digest)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
     ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body, images = EXCLUDED.images, version = EXCLUDED.version
     WHERE notebook_sources.project_id = EXCLUDED.project_id AND notebook_sources.format = 'appunti' RETURNING version`,
    [sourceId, scope.projectId, source.title, source.format, source.url ?? null, source.text, JSON.stringify(source.images), scope.now, digest ?? null]);
  if (!saved) throw new Error('Invalid notebook source identity');
  if (previous) {
    // Only the append command constructs the new page from the locked original.
    // A manually saved prefix can instead belong to a different occurrence.
    if (scope.change.action === 'append') {
      await client.query(`WITH carried AS (
          UPDATE notebook_marks SET version = $1 WHERE source_id = $2 AND version = $3
        ) UPDATE notebook_links SET version = $1 WHERE source_id = $2 AND version = $3`,
      [saved.version, sourceId, previous.version]);
    } else {
      const anchors = await client.query<{ id: string; start: number; quote: string }>(
        `SELECT id, from_offset AS start, quote FROM notebook_marks WHERE source_id = $1 AND version = $2
         UNION ALL SELECT id, from_offset, quote FROM notebook_links WHERE source_id = $1 AND version = $2`, [sourceId, previous.version]);
      const moved = relocatedAnchors(previous, source, anchors.rows);
      if (moved.length) {
        const updates = JSON.stringify(moved);
        await client.query(`UPDATE notebook_marks m SET version = $1, from_offset = r.start, to_offset = r.start + (m.to_offset - m.from_offset)
          FROM jsonb_to_recordset($2::jsonb) r(id uuid, start integer) WHERE m.id = r.id AND m.source_id = $3`, [saved.version, updates, sourceId]);
        await client.query(`UPDATE notebook_links l SET version = $1, from_offset = r.start, to_offset = r.start + (l.to_offset - l.from_offset)
          FROM jsonb_to_recordset($2::jsonb) r(id uuid, start integer) WHERE l.id = r.id AND l.source_id = $3`, [saved.version, updates, sourceId]);
      }
    }
    await client.query('DELETE FROM notebook_chunks WHERE source_id = $1', [sourceId]);
    if (previous.images.length) await client.query('DELETE FROM notebook_figures WHERE source_id = $1', [sourceId]);
  }
  if (source.images.length) {
    const figures = source.images.map(({ offset, alt, ocrEnd }, slot) => ({
      slot, start: offset, end: ocrEnd ?? offset + 1,
      label: (source.format === 'appunti' ? personalImageAlt(alt) : alt) || `Immagine ${slot + 1}`,
    }));
    await client.query(`INSERT INTO notebook_figures (source_id, slot, from_offset, to_offset, label)
      SELECT $1, f.slot, f.start, f."end", f.label FROM jsonb_to_recordset($2::jsonb) f(slot integer, start integer, "end" integer, label text)`,
    [sourceId, JSON.stringify(figures)]);
  }
  const chunks = notebookChunks(source);
  if (chunks.length) await client.query(`INSERT INTO notebook_chunks (source_id, from_offset, to_offset, body, terms)
    SELECT $1, c.start, c."end", c.body, to_tsvector('simple', c.words)
    FROM jsonb_to_recordset($2::jsonb) c(start integer, "end" integer, body text, words text)`, [sourceId, JSON.stringify(chunks)]);
  return saved.version;
}

const missing = { kind: 'not_found' } as const;
function changed(factId: string, message = 'Gli Appunti sono cambiati. Conserva la tua bozza e riapri la versione aggiornata.'): CommandOutcome {
  return { kind: 'conflict', conflictType: 'notebook_changed', factId, message };
}

async function duplicate(db: Pool | PoolClient, projectId: string, digest: string): Promise<CommandOutcome | undefined> {
  const { rows: [copy] } = await db.query<{ id: string; title: string }>(
    'SELECT id, title FROM notebook_sources WHERE project_id = $1 AND content_digest = $2', [projectId, digest]);
  if (copy) return { kind: 'conflict', conflictType: 'notebook_duplicate', factId: copy.id,
    message: `Esiste già una copia identica in questo progetto: «${copy.title}».` };
}

/** Assign once under the project lock. A removal must never renumber the copies the learner already knows. */
async function distinctTitle(client: PoolClient, projectId: string, title: string): Promise<string> {
  const prefix = title.slice(0, 236).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
  const { rows } = await client.query<{ title: string }>('SELECT title FROM notebook_sources WHERE project_id = $1 AND starts_with(title, $2)', [projectId, prefix]);
  const used = new Set(rows.map((row) => row.title));
  if (!used.has(title) && title !== 'Appunti.md') return title;
  let n = 2;
  while (used.has(`${prefix} · ${n}`)) n++;
  return `${prefix} · ${n}`;
}

async function applyChange(scope: CommandScope, input: Write, imported?: Import): Promise<CommandOutcome> {
  const { projectId, change, now, commandId } = input;
  const { client } = scope;
  let sourceId: string;
  let markId: string | undefined;
  switch (change.action) {
    case 'import': {
      if (!imported) throw new Error('Missing extracted document');
      const conflict = await duplicate(client, projectId, imported.digest);
      if (conflict) return conflict;
      const source = imported.document;
      // The copy seen before locking may have been removed or replaced. Never cite a stale id.
      if (!source) return changed(projectId, 'La copia precedente è stata rimossa durante il caricamento. Riprova a importare la fonte.');
      source.title = await distinctTitle(client, projectId, source.title);
      sourceId = randomUUID();
      await persistDocument(client, input, sourceId, source, undefined, imported.digest);
      break;
    }
    case 'bookmark': {
      const { rows: [entry] } = await client.query<{ web_resources: WebResource[] | null }>(
        `SELECT web_resources FROM tutor_entries WHERE id=$1 AND project_id=$2 AND author='tutor' AND NOT interrupted AND delivery_status='delivered'`,
        [change.entryId, projectId]);
      const resource = entry?.web_resources?.find((item) => item.resourceId === change.resourceId);
      if (!resource) return missing;
      const { title, url, learningTarget, reasonForSelection } = resource;
      const { rows: [previous] } = await client.query<{ id: string; version: number; title: string; linked: boolean }>(
        `SELECT s.id, s.version, s.title, EXISTS(SELECT 1 FROM notebook_links WHERE source_id=s.id AND entry_id=$3) AS linked
         FROM notebook_sources s WHERE s.project_id=$1 AND s.format='link' AND s.url=$2`, [projectId, url, change.entryId]);
      sourceId = previous?.id ?? randomUUID();
      const version = previous?.version ?? await persistDocument(client, input, sourceId, { format: 'link', title, url, images: [],
        text: `${title}\n${url}\n\nObiettivo: ${learningTarget}\n${reasonForSelection}\n\nSolo collegamento. Il contenuto della pagina non è stato importato.` });
      const quote = previous?.title ?? title;
      if (!previous?.linked) await linkNotebookPassage(client, change.entryId, { sourceId, version, start: 0, end: quote.length }, quote);
      break;
    }
    case 'save':
    case 'append': {
      const { rows: [page] } = await client.query<NotebookDocument>(
        `SELECT id AS "sourceId", title, format, version, body AS text, images FROM notebook_sources WHERE project_id = $1 AND format = 'appunti'`, [projectId]);
      if (change.action === 'save' && (page?.version ?? 0) !== change.expectedVersion) return changed(page?.sourceId ?? projectId);
      if (change.action === 'append' && !change.markdown.trim()) return { kind: 'invalid_request', message: 'Seleziona qualcosa da salvare.' };
      const tutorEntryId = change.action === 'append' ? change.tutorEntryId : undefined;
      if (tutorEntryId) {
        const entry = await client.query(`SELECT 1 FROM tutor_entries WHERE id = $1 AND project_id = $2 AND author = 'tutor' AND delivery_status = 'delivered'`, [tutorEntryId, projectId]);
        if (!entry.rowCount) return missing;
      }
      const markdown = change.action === 'append' && page?.text ? `${notebookMarkdown(page)}\n\n${change.markdown}` : change.markdown;
      if (markdown.length > PERSONAL_MARKDOWN_LIMIT) return { kind: 'invalid_request', message: 'Appunti.md è troppo grande. Scaricalo e riduci il contenuto.' };
      const personal = personalPage(markdown);
      if (personal.text.length > NOTEBOOK_LIMITS.personalText) return { kind: 'invalid_request', message: 'Appunti.md supera 8 milioni di caratteri di testo. Scaricalo e riduci il contenuto.' };
      if (personal.images.reduce((size, image) => size + image.dataUrl.length, 0) > NOTEBOOK_LIMITS.imageUrls) {
        return { kind: 'invalid_request', message: 'Le immagini in Appunti.md superano 20 MiB. Scaricalo e rimuovi qualche immagine.' };
      }
      sourceId = page?.sourceId ?? randomUUID();
      const version = await persistDocument(client, input, sourceId, { title: 'Appunti.md', format: 'appunti', ...personal }, page);
      if (tutorEntryId) {
        const start = page?.text ? page.text.length + 2 : 0;
        const added = personal.text.slice(start);
        const quote = added.replace(/\n\n— Tutor$/, '') || added;
        await linkNotebookPassage(client, tutorEntryId, { sourceId, version, start, end: start + quote.length }, quote);
      }
      break;
    }
    case 'remove': {
      sourceId = change.sourceId;
      const deleted = await client.query('DELETE FROM notebook_sources WHERE project_id = $1 AND id = $2 AND version = $3', [projectId, sourceId, change.version]);
      if (!deleted.rowCount) return missing;
      break;
    }
    case 'mark':
    case 'reattach': {
      const { passage } = change;
      sourceId = passage.sourceId;
      const quote = await notebookQuote(client, projectId, passage);
      if (!quote) {
        const source = await client.query<{ version: number }>('SELECT version FROM notebook_sources WHERE project_id = $1 AND id = $2', [projectId, sourceId]);
        if (!source.rows[0]) return missing;
        if (source.rows[0].version !== passage.version) return changed(sourceId, 'Gli Appunti sono cambiati. Seleziona di nuovo il passaggio.');
        return { kind: 'invalid_request', message: 'Seleziona un passaggio di massimo 10.000 caratteri.' };
      }
      if (change.action === 'reattach') {
        markId = change.markId;
        // The target belongs to this project (notebookQuote). Only the historical
        // mark can move; citations already delivered retain their own passage.
        const moved = await client.query(`UPDATE notebook_marks SET version = $3, from_offset = $4, to_offset = $5, quote = $6
          WHERE id = $1 AND source_id = $2 AND version = $7 AND version <> $3`,
        [markId, sourceId, passage.version, passage.start, passage.end, quote, change.expectedVersion]);
        if (!moved.rowCount) {
          const exists = await client.query('SELECT 1 FROM notebook_marks WHERE id = $1 AND source_id = $2', [markId, sourceId]);
          return exists.rowCount ? changed(markId, 'Il segno è già cambiato. Controlla la posizione nell’elenco.') : missing;
        }
        break;
      }
      const { kind } = change;
      const note = change.note?.trim() ?? '';
      if ((kind === 'note') !== Boolean(note)) return { kind: 'invalid_request', message: 'Scrivi il testo della nota.' };
      markId = randomUUID();
      await client.query(`INSERT INTO notebook_marks (id, source_id, version, from_offset, to_offset, kind, note, quote, note_terms)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,to_tsvector('simple', $9))`,
      [markId, sourceId, passage.version, passage.start, passage.end, kind, note, quote, note ? indexTerms(note).join(' ') : null]);
      break;
    }
    case 'editNote':
    case 'unmark': {
      markId = change.markId;
      const result = change.action === 'unmark'
        ? await client.query<{ source_id: string }>(`DELETE FROM notebook_marks m USING notebook_sources s
            WHERE m.id = $1 AND m.source_id = s.id AND s.project_id = $2 RETURNING m.source_id`, [markId, projectId])
        : await client.query<{ source_id: string }>(`WITH detached AS (
            UPDATE notebook_links l SET mark_id = NULL FROM notebook_marks m JOIN notebook_sources s ON s.id = m.source_id
            WHERE l.mark_id = m.id AND m.id = $1 AND s.project_id = $2 AND m.kind = 'note' AND m.note = $5 AND m.note <> $3
          ) UPDATE notebook_marks m SET note = $3, note_terms = to_tsvector('simple', $4) FROM notebook_sources s
            WHERE m.id = $1 AND m.source_id = s.id AND s.project_id = $2 AND m.kind = 'note' AND m.note = $5 RETURNING m.source_id`,
          [markId, projectId, change.note.trim(), indexTerms(change.note).join(' '), change.expectedNote]);
      if (!result.rows[0]) {
        if (change.action === 'editNote' && (await client.query(
          `SELECT 1 FROM notebook_marks m JOIN notebook_sources s ON s.id = m.source_id
           WHERE m.id = $1 AND s.project_id = $2 AND m.kind = 'note'`, [markId, projectId])).rowCount) {
          return { kind: 'conflict', conflictType: 'notebook_changed', factId: markId, message: 'La nota è cambiata. Copia la bozza prima di riaprire la nota.' };
        }
        return missing;
      }
      sourceId = result.rows[0].source_id;
      break;
    }
  }
  const refs: Record<string, string> = markId ? { sourceId, markId } : { sourceId };
  const event = await appendProjectEvent(client, { projectId, type: 'notebook_changed', now, causedBy: commandId, refs, data: { sourceId } });
  if (change.action === 'remove' || change.action === 'unmark') {
    await client.query(`INSERT INTO deletion_events (object_type, object_id, occurred_at) VALUES ('notebook_item', $1, $2)`,
      [markId ?? sourceId, now]);
    await withdrawAccountDataExports(client, input.accountId, now);
  }
  const receipt = completedReceipt(input, refs, event.seq);
  await storeCommand(scope, receipt, event.seq, null);
  return { kind: 'completed', receipt, queueWorkId: null };
}

export async function updateNotebook(pool: Pool, input: Write, prepare: (input: NotebookImport) => Promise<{ digest: string; extract: () => Promise<Source> }>): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, now, change } = input;
  const fields = change.action === 'import' ? change.input : change;
  for (const field of Object.values(fields)) {
    if (typeof field === 'string' && (field.includes('\0') || !field.isWellFormed())) return { kind: 'invalid_request', message: 'Il testo contiene un carattere non valido.' };
  }
  const serialized = canonicalJson(change);
  const payload = { digest: createHash('sha256').update(serialized).digest('hex') };
  const command = { commandId, accountId, projectId, now, commandType: 'update_notebook', payload };
  let imported: Import | undefined;
  const apply = (scope: CommandScope) => applyChange(scope, input, imported);
  if (change.action !== 'import') return runCommand(pool, command, apply);
  // Fetch and OCR outside the project lock.
  const extract = async (client: Pool | PoolClient) => {
    const { rows: [owner] } = await client.query<{ replay: boolean }>(`SELECT EXISTS(
        SELECT 1 FROM commands WHERE account_id = $2 AND command_id = $3
        UNION ALL SELECT 1 FROM learner_commands WHERE account_id = $2 AND command_id = $3) AS replay
      FROM projects WHERE id = $1 AND account_id = $2`, [projectId, accountId, commandId]);
    if (!owner) return missing;
    if (await isProjectArchived(client, projectId)) return projectArchivedConflict(projectId);
    if (owner.replay) return;
    const copy = await prepare(change.input);
    imported = { digest: copy.digest, document: await duplicate(client, projectId, copy.digest) ? null : await copy.extract() };
  };
  if (change.input.kind === 'url') return runCommand(pool, command, apply, { beforeProjectLock: extract });
  const refusal = await extract(pool);
  return refusal ?? runCommand(pool, command, apply);
}

export async function hasNotebook(pool: Pool, projectId: string): Promise<boolean> {
  const result = await pool.query(`SELECT 1 FROM notebook_sources s WHERE s.project_id = $1 AND (
    EXISTS(SELECT 1 FROM notebook_chunks c WHERE c.source_id = s.id)
    OR EXISTS(SELECT 1 FROM notebook_marks m WHERE m.source_id = s.id AND m.version = s.version AND m.kind = 'note')) LIMIT 1`, [projectId]);
  return Boolean(result.rowCount);
}

export async function searchNotebook(pool: Pool, input: Owner & { turnId: string; query: string }): Promise<NotebookHit[]> {
  const { projectId, accountId, turnId, query } = input;
  const words = searchTerms(query);
  if (!words.length) return [];
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const live = await client.query(`SELECT 1 FROM projects p JOIN tutor_turns t ON t.project_id = p.id
      WHERE ${activeProject} AND t.id = $3 AND t.account_id = $2 AND t.status = 'running' FOR SHARE OF p`, [projectId, accountId, turnId]);
    if (!live.rowCount) {
      await client.query('ROLLBACK');
      return [];
    }
    const chunks = await client.query<NotebookHit>(`SELECT s.id AS "sourceId", s.version, s.title, s.format, c.from_offset AS start, c.to_offset AS "end", c.body AS text
      FROM notebook_chunks c JOIN notebook_sources s ON s.id = c.source_id
      WHERE s.project_id = $1 AND c.terms @@ to_tsquery('simple', $2)
      ORDER BY ts_rank_cd(c.terms, to_tsquery('simple', $2)) DESC, s.id, c.from_offset LIMIT 80`, [projectId, words.join(' | ')]);
    const notes = await client.query<NotebookHit>(`SELECT s.id AS "sourceId", s.version, s.title, s.format, m.from_offset AS start, m.to_offset AS "end",
        m.quote AS text, m.id AS "markId", m.note
      FROM notebook_marks m JOIN notebook_sources s ON s.id = m.source_id
      WHERE s.project_id = $1 AND m.kind = 'note' AND m.version = s.version
        AND m.note_terms @@ to_tsquery('simple', $2)
      ORDER BY ts_rank_cd(m.note_terms, to_tsquery('simple', $2)) DESC, m.id LIMIT 20`, [projectId, words.join(' | ')]);
    const hits = rankNotebook(notes.rows.concat(chunks.rows.flatMap((row) => matchingParagraphs(row, words))), query, 6);
    for (const hit of hits) {
      if (hit.text.length > READ_PASSAGE_CHARS) {
        const end = /[\uDC00-\uDFFF]/.test(hit.text[READ_PASSAGE_CHARS]!) ? READ_PASSAGE_CHARS - 1 : READ_PASSAGE_CHARS;
        hit.text = hit.text.slice(0, end);
        hit.end = hit.start + end;
      }
    }
    await client.query('COMMIT');
    return hits;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** A thumbnail is addressed by a delivered citation, not by an arbitrary file or a slot supplied by the browser. */
export async function readNotebookLinkImage(pool: Pool, input: Owner & { linkId: string }): Promise<string | null> {
  const { rows } = await pool.query<{ pixels: string }>(`SELECT s.images -> f.slot ->> 'dataUrl' AS pixels
    FROM projects p JOIN notebook_sources s ON s.project_id = p.id
    JOIN notebook_links l ON l.source_id = s.id AND l.version = s.version
    JOIN tutor_entries e ON e.id = l.entry_id OR (e.turn_id = l.turn_id AND e.author = 'tutor' AND NOT e.interrupted)
    JOIN notebook_figures f ON f.source_id = s.id AND f.from_offset < l.to_offset AND f.to_offset > l.from_offset
    WHERE ${activeProject} AND l.id = $3 AND e.project_id = p.id AND e.delivery_status = 'delivered'
    ORDER BY f.from_offset LIMIT 1`, [input.projectId, input.accountId, input.linkId]);
  return rows[0]?.pixels ?? null;
}

/** Re-resolve the current selections and search hits before each provider request; never persist the pixels with a read. */
export async function notebookTurnImages(pool: Pool, input: Owner & {
  turnId: string; selectedEntries: string[]; hits: readonly NotebookHit[]; visual: boolean;
}) {
  if (!input.selectedEntries.length && !input.hits.length) return [];
  const passages = input.hits.map(({ sourceId, version, start, end }, rank) => ({ sourceId, version, start, end, rank }));
  const { rows } = await pool.query<NotebookPassage & { title: string; label: string; recognized: boolean; selected: string | null; selectedEntryId: string | null; pixels: string | null }>(`
    WITH wanted AS (
      SELECT l.source_id, l.version, l.from_offset, l.to_offset, l.quote AS selected, e.id AS entry_id, -e.seq AS priority
        FROM notebook_links l JOIN tutor_entries e ON e.id = l.entry_id
        JOIN tutor_turns t ON t.id = $3 AND t.session_id = e.session_id
        WHERE e.id = ANY($4::uuid[]) AND e.project_id = $1 AND e.author = 'learner' AND e.delivery_status = 'delivered' AND e.from_notebook
      UNION ALL
      SELECT h."sourceId", h.version, h.start, h."end", NULL, NULL, h.rank
        FROM jsonb_to_recordset($5::jsonb) h("sourceId" uuid, version integer, start integer, "end" integer, rank integer)
    ), matching AS (
      SELECT DISTINCT ON (w.source_id, f.slot) w.*, f.slot, f.label, f.to_offset > f.from_offset + 1 AS recognized
      FROM wanted w JOIN LATERAL (SELECT * FROM notebook_figures WHERE source_id = w.source_id
        AND from_offset < w.to_offset AND to_offset > w.from_offset ORDER BY from_offset LIMIT 1) f ON true
      ORDER BY w.source_id, f.slot, w.priority
    )
    SELECT s.id AS "sourceId", s.version, s.title, m.from_offset AS start, m.to_offset AS "end", m.label, m.recognized, m.selected, m.entry_id AS "selectedEntryId",
      CASE WHEN $6::boolean AND row_number() OVER (ORDER BY m.priority, m.source_id, m.slot) <= 2 THEN s.images -> m.slot ->> 'dataUrl' END AS pixels
    FROM projects p JOIN tutor_turns t ON t.project_id = p.id AND t.account_id = $2 AND t.id = $3 AND t.status = 'running'
    JOIN notebook_sources s ON s.project_id = p.id JOIN matching m ON m.source_id = s.id AND m.version = s.version
    WHERE ${activeProject} ORDER BY m.priority, m.source_id, m.slot`,
  [input.projectId, input.accountId, input.turnId, input.selectedEntries, JSON.stringify(passages), input.visual]);
  return rows;
}
