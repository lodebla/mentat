import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { NOTEBOOK_LIMITS, PERSONAL_MARKDOWN_LIMIT, notebookMarkdown, type Notebook, type NotebookDocument, type NotebookImport, type NotebookPassage, type UpdateNotebookRequest, type WebResource } from '@mentat/contract';
import { appendProjectEvent, canonicalJson, completedReceipt, runCommand, storeCommand, type CommandOutcome, type CommandScope } from './assessment';
import { withdrawAccountDataExports } from './data-exports';
import { isProjectArchived, projectArchivedConflict } from './object-lifecycle';
import { READ_PASSAGE_CHARS, notebookChunks, personalPage, relocatedAnchors } from './notebook-text';
import { indexTerms, matchingParagraphs, rankNotebook, searchTerms, type NotebookHit } from './notebook-rank';

type Owner = { accountId: string; projectId: string };
type Source = Omit<NotebookDocument, 'sourceId' | 'version'>;
type Write = Owner & UpdateNotebookRequest & { now: Date };
const activeProject = `p.id = $1 AND p.account_id = $2 AND NOT EXISTS (
  SELECT 1 FROM (SELECT transition FROM object_lifecycle_events
    WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text ORDER BY transition_order DESC LIMIT 1) last_state
  WHERE last_state.transition = 'archived')`;

export async function readNotebook(pool: Pool, owner: Owner): Promise<Notebook | null> {
  const result = await pool.query<Notebook>(`SELECT
    COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('sourceId', s.id, 'title', s.title, 'format', s.format,
        'url', s.url, 'version', s.version)) ORDER BY s.created_at, s.id)
      FROM notebook_sources s WHERE s.project_id = p.id), '[]'::jsonb) AS sources,
    COALESCE((SELECT jsonb_agg(jsonb_build_object('sourceId', s.id, 'version', m.version, 'start', m.from_offset, 'end', m.to_offset,
        'markId', m.id, 'kind', m.kind, 'note', m.note, 'quote', m.quote) ORDER BY s.created_at, m.from_offset, m.id)
      FROM notebook_sources s JOIN notebook_marks m ON m.source_id = s.id WHERE s.project_id = p.id), '[]'::jsonb) AS marks,
    COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object('sourceId', s.id, 'version', l.version, 'start', l.from_offset,
        'linkId', l.id, 'clipped', l.entry_id IS NOT NULL AND e.author = 'tutor',
        'end', l.to_offset, 'quote', l.quote, 'entryId', e.id, 'sessionId', e.session_id, 'seq', e.seq, 'author', e.author,
        'explanation', CASE WHEN e.author = 'learner' AND e.teach_back IS NOT NULL THEN true END,
        'message', left(e.text, 220), 'markId', l.mark_id)) ORDER BY e.seq DESC, l.from_offset, l.id)
      FROM notebook_sources s JOIN notebook_links l ON l.source_id = s.id
      JOIN tutor_entries e ON e.id = l.entry_id OR (e.turn_id = l.turn_id AND e.author = 'tutor' AND NOT e.interrupted)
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

export async function saveNotebookReads(client: PoolClient, projectId: string, turnId: string, hits: readonly NotebookHit[]) {
  await client.query(`INSERT INTO notebook_links (id, turn_id, source_id, version, from_offset, to_offset, quote, mark_id)
    SELECT gen_random_uuid(), $2, s.id, r.version, r.start, r."end", r.text, m.id
    FROM jsonb_to_recordset($3::jsonb) r("sourceId" uuid, version integer, start integer, "end" integer, text text, "markId" uuid)
    JOIN notebook_sources s ON s.id = r."sourceId" AND s.project_id = $1
    LEFT JOIN notebook_marks m ON m.id = r."markId" AND m.source_id = s.id
    ON CONFLICT DO NOTHING`, [projectId, turnId, JSON.stringify(hits)]);
}

async function persistDocument(client: PoolClient, scope: Write, sourceId: string, source: Source, previous?: NotebookDocument) {
  const { rows: [saved] } = await client.query<{ version: number }>(
    `INSERT INTO notebook_sources (id, project_id, title, format, url, body, images, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     ON CONFLICT (id) DO UPDATE SET body = EXCLUDED.body, images = EXCLUDED.images, version = EXCLUDED.version
     WHERE notebook_sources.project_id = EXCLUDED.project_id AND notebook_sources.format = 'appunti' RETURNING version`,
    [sourceId, scope.projectId, source.title, source.format, source.url ?? null, source.text, JSON.stringify(source.images), scope.now]);
  if (!saved) throw new Error('Invalid notebook source identity');
  if (previous) {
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
    await client.query('DELETE FROM notebook_chunks WHERE source_id = $1', [sourceId]);
  }
  const chunks = notebookChunks(source.text, source.title);
  if (chunks.length) await client.query(`INSERT INTO notebook_chunks (source_id, from_offset, to_offset, body, terms)
    SELECT $1, c.start, c."end", c.body, to_tsvector('simple', c.words)
    FROM jsonb_to_recordset($2::jsonb) c(start integer, "end" integer, body text, words text)`, [sourceId, JSON.stringify(chunks)]);
  return saved.version;
}

const missing = { kind: 'not_found' } as const;
function changed(factId: string): CommandOutcome {
  return { kind: 'conflict', conflictType: 'notebook_changed', factId, message: 'Gli Appunti sono cambiati. Conserva la tua bozza e riapri la versione aggiornata.' };
}

async function applyChange(scope: CommandScope, input: Write, imported?: Source): Promise<CommandOutcome> {
  const { projectId, change, now, commandId } = input;
  const { client } = scope;
  let sourceId: string;
  let markId: string | undefined;
  switch (change.action) {
    case 'import': {
      if (!imported) throw new Error('Missing extracted document');
      sourceId = randomUUID();
      await persistDocument(client, input, sourceId, imported);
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
    case 'mark': {
      const { passage, kind } = change;
      const note = change.note?.trim() ?? '';
      sourceId = passage.sourceId;
      if ((kind === 'note') !== Boolean(note)) return { kind: 'invalid_request', message: 'Scrivi il testo della nota.' };
      const quote = await notebookQuote(client, projectId, passage);
      if (!quote) {
        const source = await client.query<{ version: number }>('SELECT version FROM notebook_sources WHERE project_id = $1 AND id = $2', [projectId, sourceId]);
        if (!source.rows[0]) return missing;
        if (source.rows[0].version !== passage.version) return changed(sourceId);
        return { kind: 'invalid_request', message: 'Seleziona un passaggio di massimo 10.000 caratteri.' };
      }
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
        : await client.query<{ source_id: string }>(`UPDATE notebook_marks m SET note = $3, note_terms = to_tsvector('simple', $4) FROM notebook_sources s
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

export async function updateNotebook(pool: Pool, input: Write, extract: (input: NotebookImport) => Promise<Source>): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, now, change } = input;
  const fields = change.action === 'import' ? change.input : change;
  for (const field of Object.values(fields)) {
    if (typeof field === 'string' && (field.includes('\0') || !field.isWellFormed())) return { kind: 'invalid_request', message: 'Il testo contiene un carattere non valido.' };
  }
  const serialized = canonicalJson(change);
  const payload = { digest: createHash('sha256').update(serialized).digest('hex') };
  const command = { commandId, accountId, projectId, now, commandType: 'update_notebook', payload };
  let imported: Source | undefined;
  const apply = (scope: CommandScope) => applyChange(scope, input, imported);
  if (change.action !== 'import') return runCommand(pool, command, apply);
  const prepare = async (client: Pool | PoolClient) => {
    const { rows: [owner] } = await client.query<{ replay: boolean }>(`SELECT EXISTS(
        SELECT 1 FROM commands WHERE account_id = $2 AND command_id = $3
        UNION ALL SELECT 1 FROM learner_commands WHERE account_id = $2 AND command_id = $3) AS replay
      FROM projects WHERE id = $1 AND account_id = $2`, [projectId, accountId, commandId]);
    if (!owner) return missing;
    if (await isProjectArchived(client, projectId)) return projectArchivedConflict(projectId);
    if (!owner.replay) imported = await extract(change.input);
  };
  if (change.input.kind === 'url') return runCommand(pool, command, apply, { beforeProjectLock: prepare });
  const refusal = await prepare(pool);
  return refusal ?? runCommand(pool, command, apply);
}

export async function hasNotebook(pool: Pool, projectId: string): Promise<boolean> {
  const result = await pool.query('SELECT 1 FROM notebook_sources WHERE project_id = $1 AND body <> $2 LIMIT 1', [projectId, '']);
  return Boolean(result.rowCount);
}

const READ_NOTE_CHARS = 650;
const NOTE_LEADING_CONTEXT = 200;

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
    const chunks = await client.query<NotebookHit>(`SELECT s.id AS "sourceId", s.version, s.title, c.from_offset AS start, c.to_offset AS "end", c.body AS text
      FROM notebook_chunks c JOIN notebook_sources s ON s.id = c.source_id
      WHERE s.project_id = $1 AND c.terms @@ to_tsquery('simple', $2)
      ORDER BY ts_rank_cd(c.terms, to_tsquery('simple', $2)) DESC, s.id, c.from_offset LIMIT 80`, [projectId, words.join(' | ')]);
    const notes = await client.query<NotebookHit>(`SELECT s.id AS "sourceId", s.version, s.title, m.from_offset AS start, m.to_offset AS "end",
        m.quote AS text, m.id AS "markId", m.note
      FROM notebook_marks m JOIN notebook_sources s ON s.id = m.source_id
      WHERE s.project_id = $1 AND m.kind = 'note' AND m.version = s.version
        AND m.note_terms @@ to_tsquery('simple', $2)
      ORDER BY ts_rank_cd(m.note_terms, to_tsquery('simple', $2)) DESC, m.id LIMIT 20`, [projectId, words.join(' | ')]);
    const hits = rankNotebook(notes.rows.concat(chunks.rows.map((row) => matchingParagraphs(row, words))), query, 6);
    for (const hit of hits) {
      if (hit.text.length > READ_PASSAGE_CHARS) {
        const end = /[\uDC00-\uDFFF]/.test(hit.text[READ_PASSAGE_CHARS]!) ? READ_PASSAGE_CHARS - 1 : READ_PASSAGE_CHARS;
        hit.text = hit.text.slice(0, end);
        hit.end = hit.start + end;
      }
      if (hit.note && hit.note.length > READ_NOTE_CHARS) {
        let start = 0;
        for (const match of hit.note.matchAll(/[\p{L}\p{N}]+/gu)) {
          if (!words.includes(indexTerms(match[0])[0]!)) continue;
          start = Math.max(0, match.index - NOTE_LEADING_CONTEXT);
          break;
        }
        hit.note = hit.note.slice(start, start + READ_NOTE_CHARS).toWellFormed();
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
