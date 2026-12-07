import { matchesGlob } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { ATTACHMENTS_FOLDER, type CodeRef, type CodeRefValidation, type RepositoryExclusionReason, type RoadmapCodeRefFact } from '@mentat/engine';
import type { AttachmentSourceRef, CodeCitation } from '@mentat/contract';
import { aliasEntry, excludedMark, invalidReference, REPOSITORY_TOOL_TEXTS, unavailableFile } from './model-read-texts';

interface Excluded { path: string; reason: RepositoryExclusionReason }
interface File { path: string; kind: 'file' | 'alias'; alias_target_path: string | null; text: string }
interface AttachmentSource { sourceKind: 'attachment'; attachmentId: string; digest: string; derivation: 'original' }
interface AttachmentText { id: string; path: string; digest: string; text: string }

export interface ActiveAttachment { readonly path: string; readonly name: string; readonly byteSize: number }

export interface RepositoryReader {
  /** The project's selected imported copy exists. Attachments alone do not make it true. */
  available(): Promise<boolean>;
  /** The three read tools have something to read: a selected copy or at least one active attachment. */
  hasSources(): Promise<boolean>;
  /** Active attachments of this project only, by logical path. */
  activeAttachments(): Promise<ActiveAttachment[]>;
  /** Line ranges of the active attachments that mention the terms, best first: the passages a generator is shown (verified later through `resolveReferences`). */
  pertinentAttachmentRanges(terms: readonly string[], limit: number): Promise<CodeRef[]>;
  listFiles(args: { path: string; pattern?: string }): Promise<unknown>;
  readFile(args: { path: string; startLine?: number; endLine?: number }): Promise<unknown>;
  searchCode(args: { query: string; regex?: boolean; path?: string }): Promise<unknown>;
  validateReference(reference: CodeRef): Promise<CodeRefValidation>;
  referenceFacts(concepts: readonly { id: string; codeRefs?: readonly CodeRef[] }[]): Promise<RoadmapCodeRefFact[]>;
  resolveReferences(value: unknown): Promise<{ citations: CodeCitation[]; error?: string }>;
}

const inAttachmentFolder = (path: string): boolean => path === ATTACHMENTS_FOLDER || path.startsWith(`${ATTACHMENTS_FOLDER}/`);

/**
 * Scope reads to the owner and live project. Omitting the snapshot follows the current copy;
 * pass an ID for a fixed copy or null for no repository. Active attachments remain separate.
 */
export function createRepositoryReader(pool: Pool | PoolClient, accountId: string, projectId: string, snapshotId?: string | null): RepositoryReader {
  const copyArgs = [accountId, projectId, snapshotId ?? null];
  const live = `NOT EXISTS (
      SELECT 1 FROM object_lifecycle_events e WHERE e.project_id=p.id AND e.object_type='project'
        AND e.object_id=p.id::text AND e.transition='archived'
        AND e.transition_order=(SELECT max(latest.transition_order) FROM object_lifecycle_events latest
          WHERE latest.project_id=p.id AND latest.object_type='project' AND latest.object_id=p.id::text))`;
  const scope = `FROM repository_sources s JOIN projects p ON p.id=s.project_id AND p.account_id=s.account_id
    JOIN repository_snapshots snapshot ON snapshot.id=${snapshotId === undefined ? 'COALESCE($3::uuid, s.current_snapshot_id)' : '$3::uuid'}
      AND snapshot.source_id=s.id AND snapshot.project_id=p.id AND snapshot.account_id=s.account_id
    WHERE s.account_id=$1 AND s.project_id=$2 AND ${live}`;
  const attachmentFrom = `FROM project_attachments a JOIN projects p ON p.id=a.project_id AND p.account_id=a.account_id
    JOIN repository_contents c ON c.account_id=a.account_id AND c.digest=a.digest`;
  const attachmentWhere = `WHERE a.account_id=$1 AND a.project_id=$2 AND a.status='active' AND ${live}`;
  const attachmentScope = `${attachmentFrom} ${attachmentWhere}`;
  const excluded = async (): Promise<Excluded[] | null> => {
    const result = await pool.query<{ import_report: { excluded: Excluded[] } }>(`SELECT snapshot.import_report ${scope}`, copyArgs);
    return result.rows[0]?.import_report.excluded ?? null;
  };
  const files = `FROM repository_snapshot_files f JOIN repository_contents c ON c.account_id=f.account_id AND c.digest=f.digest
    WHERE f.account_id=$1 AND f.snapshot_id=(SELECT snapshot.id ${scope})`;
  const exclusion = (entries: readonly Excluded[], path: string) => entries.filter((entry) => path === entry.path || path.startsWith(`${entry.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
  const activeAttachments = async (): Promise<ActiveAttachment[]> => {
    const result = await pool.query<{ logical_path: string; name: string; byte_size: number }>(
      `SELECT a.logical_path, a.name, a.byte_size ${attachmentScope} ORDER BY a.logical_path`, [accountId, projectId]);
    return result.rows.map((row) => ({ path: row.logical_path, name: row.name, byteSize: row.byte_size }));
  };
  const attachment = async (path: string): Promise<AttachmentText | undefined> => {
    if (!inAttachmentFolder(path)) return undefined;
    const result = await pool.query<{ id: string; logical_path: string; digest: string; text: string }>(
      `SELECT a.id, a.logical_path, a.digest, c.search_text AS text ${attachmentScope} AND a.logical_path=$3`, [accountId, projectId, path]);
    const row = result.rows[0];
    return row ? { id: row.id, path: row.logical_path, digest: row.digest, text: row.text } : undefined;
  };
  const readFile = async (args: { path: string; startLine?: number; endLine?: number }) => {
    const entries = await excluded();
    const attached = await attachment(args.path);
    let file: { path: string; targetPath?: string; text: string } | undefined = attached;
    if (!attached) {
      if (!entries) {
        const hasAttachments = (await activeAttachments()).length > 0;
        return hasAttachments ? { error: REPOSITORY_TOOL_TEXTS.fileNotFound, path: args.path } : { error: REPOSITORY_TOOL_TEXTS.repositoryUnavailable };
      }
      const omitted = exclusion(entries, args.path);
      if (omitted) return { error: excludedMark(omitted.reason), path: args.path };
      const result = await pool.query<File>(`SELECT f.path, f.kind, f.alias_target_path, c.search_text AS text ${files} AND f.path=$4`, [...copyArgs, args.path]);
      const row = result.rows[0];
      file = row ? { path: row.path, ...(row.alias_target_path ? { targetPath: row.alias_target_path } : {}), text: row.text } : undefined;
    }
    if (!file) return { error: REPOSITORY_TOOL_TEXTS.fileNotFound, path: args.path };
    const lines = file.text.split('\n');
    const startLine = args.startLine ?? 1;
    const endLine = Math.min(args.endLine ?? startLine + 299, startLine + 299, lines.length);
    if (startLine > lines.length) return { error: REPOSITORY_TOOL_TEXTS.rangeOutsideFile, path: args.path };
    return { path: file.path, ...(file.targetPath ? { targetPath: file.targetPath } : {}), startLine, endLine,
      content: lines.slice(startLine - 1, endLine).join('\n'), truncated: endLine < Math.min(args.endLine ?? lines.length, lines.length),
      // Where the text came from, so that a result kept for a retry is recognised when the attachment is no longer active (never inferred from the path: a real file may live under `allegati/`).
      ...(attached ? { source: { sourceKind: 'attachment' as const, attachmentId: attached.id, digest: attached.digest, derivation: 'original' as const } } : {}) };
  };
  const reader: RepositoryReader = {
    available: async () => (await excluded()) !== null,
    hasSources: async () => (await excluded()) !== null || (await activeAttachments()).length > 0,
    activeAttachments,
    pertinentAttachmentRanges: async (terms: readonly string[], limit: number) => {
      const needles = [...new Set(terms.map((term) => term.toLowerCase()))];
      if (needles.length === 0) return [];
      const result = await pool.query<{ logical_path: string; text: string }>(`SELECT a.logical_path, c.search_text AS text ${attachmentScope} ORDER BY a.logical_path`, [accountId, projectId]);
      const scored = result.rows.flatMap((row) => row.text.split(/\r?\n/).flatMap((line, index) => {
        const lower = line.toLowerCase();
        const hits = needles.filter((needle) => lower.includes(needle)).length;
        return hits > 0 ? [{ path: row.logical_path, line: index + 1, hits }] : [];
      }));
      return scored.sort((a, b) => b.hits - a.hits || a.path.localeCompare(b.path) || a.line - b.line).slice(0, limit)
        .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line).map(({ path, line }) => ({ path, startLine: line, endLine: line }));
    },
    listFiles: async (args: { path: string; pattern?: string }) => {
      const entries = await excluded();
      const attached = await activeAttachments();
      if (!entries && !attached.length) return { error: REPOSITORY_TOOL_TEXTS.repositoryUnavailable };
      const prefix = args.path.replace(/\/$/, '');
      const within = (path: string) => (!prefix || path === prefix || path.startsWith(`${prefix}/`)) && (!args.pattern || matchesGlob(path, args.pattern));
      const taken = new Set(attached.map((entry) => entry.path));
      const result = entries ? await pool.query<Omit<File, 'text'>>(`SELECT f.path, f.kind, f.alias_target_path ${files} ORDER BY f.path`, copyArgs) : { rows: [] };
      return { entries: [
        ...result.rows.filter((file) => !taken.has(file.path) && within(file.path)).map((file) => file.alias_target_path ? aliasEntry(file.path, file.alias_target_path) : file.path),
        ...(entries ?? []).filter((entry) => within(entry.path)).map((entry) => `${entry.path} ${excludedMark(entry.reason)}`),
        ...attached.filter((entry) => within(entry.path)).map((entry) => entry.path),
      ].sort() };
    },
    readFile,
    searchCode: async (args: { query: string; regex?: boolean; path?: string }) => {
      const hasCopy = await excluded() !== null;
      if (!hasCopy && !(await activeAttachments()).length) return { error: REPOSITORY_TOOL_TEXTS.repositoryUnavailable };
      const pattern = args.regex ? args.query : `%${args.query.replace(/[\\%_]/g, '\\$&')}%`;
      const operator = args.regex ? '~' : 'LIKE';
      // The indexed content predicate runs before expanding matching files into numbered lines.
      try {
        const copy = hasCopy ? await pool.query<{ path: string; line: string; lineNumber: number }>(
          `SELECT f.path, line.text AS line, line.number::integer AS "lineNumber"
           FROM repository_snapshot_files f JOIN repository_contents c ON c.account_id=f.account_id AND c.digest=f.digest
           CROSS JOIN LATERAL unnest(string_to_array(c.search_text, E'\\n')) WITH ORDINALITY line(text, number)
           WHERE f.account_id=$1 AND f.snapshot_id=(SELECT snapshot.id ${scope}) AND f.kind='file'
             AND NOT EXISTS (SELECT 1 ${attachmentScope} AND a.logical_path=f.path)
             AND ($5::text IS NULL OR f.path=$5 OR starts_with(f.path, $5 || '/'))
             AND c.search_text ${operator} $4 AND line.text ${operator} $4
           ORDER BY f.path, line.number LIMIT 50`, [...copyArgs, pattern, args.path || null]) : { rows: [] };
        const attached = await pool.query<{ path: string; line: string; lineNumber: number; source: AttachmentSource }>(
          `SELECT a.logical_path AS path, line.text AS line, line.number::integer AS "lineNumber",
                  jsonb_build_object('sourceKind', 'attachment', 'attachmentId', a.id, 'digest', a.digest, 'derivation', 'original') AS source
           ${attachmentFrom}
           CROSS JOIN LATERAL unnest(string_to_array(c.search_text, E'\\n')) WITH ORDINALITY line(text, number)
           ${attachmentWhere}
             AND ($4::text IS NULL OR a.logical_path=$4 OR starts_with(a.logical_path, $4 || '/'))
             AND c.search_text ${operator} $3 AND line.text ${operator} $3
           ORDER BY a.logical_path, line.number LIMIT 50`, [accountId, projectId, pattern, args.path || null]);
        return { results: [...copy.rows, ...attached.rows].slice(0, 50) };
      } catch (error) {
        if (args.regex && typeof error === 'object' && error !== null && 'code' in error && error.code === '2201B') return { error: REPOSITORY_TOOL_TEXTS.invalidRegex };
        throw error;
      }
    },
    validateReference: async (reference: CodeRef): Promise<CodeRefValidation> => {
      const attached = await attachment(reference.path);
      const lineCountOf = (text: string) => text.split('\n').length;
      const checkRange = (lineCount: number): CodeRefValidation | undefined => {
        if (reference.startLine === undefined && reference.endLine === undefined) return undefined;
        if ((reference.startLine !== undefined && (!Number.isInteger(reference.startLine) || reference.startLine < 1)) ||
            (reference.endLine !== undefined && (!Number.isInteger(reference.endLine) || reference.endLine < (reference.startLine ?? 1)))) return { status: 'invalid-range', reference, reason: 'invalid-range' };
        if ((reference.startLine ?? 1) > lineCount || (reference.endLine ?? 1) > lineCount) return { status: 'invalid-range', reference, reason: 'out-of-bounds', lineCount };
        return undefined;
      };
      if (attached) return checkRange(lineCountOf(attached.text)) ?? { status: 'valid', reference, kind: 'file' };
      const folder = reference.path.replace(/\/$/, '') === ATTACHMENTS_FOLDER && (await activeAttachments()).length > 0;
      if (folder) {
        return reference.startLine !== undefined || reference.endLine !== undefined ? { status: 'invalid-range', reference, reason: 'directory' } : { status: 'valid', reference, kind: 'directory' };
      }
      const entries = await excluded();
      const omitted = exclusion(entries ?? [], reference.path);
      if (omitted) return { status: 'excluded', reference, reason: omitted.reason };
      const result = await pool.query<{ path: string; alias_target_path: string | null; line_count: number }>(
        `SELECT f.path, f.alias_target_path, cardinality(string_to_array(c.search_text, E'\\n')) AS line_count ${files}
         AND (f.path=$4 OR starts_with(f.path, $4 || '/')) ORDER BY length(f.path) LIMIT 1`, [...copyArgs, reference.path]);
      const file = result.rows[0];
      if (!file) return { status: 'not-found', reference };
      const directory = file.path !== reference.path;
      if (reference.startLine !== undefined || reference.endLine !== undefined) {
        if (directory) return { status: 'invalid-range', reference, reason: 'directory' };
        const invalid = checkRange(file.line_count);
        if (invalid) return invalid;
      }
      return { status: 'valid', reference, kind: directory ? 'directory' : 'file', ...(file.alias_target_path ? { targetPath: file.alias_target_path } : {}) };
    },
    resolveReferences: async (value) => {
      const references: CodeRef[] = [];
      const collect = (node: unknown): void => {
        if (!node || typeof node !== 'object') return;
        for (const [key, child] of Object.entries(node)) {
          if (key === 'codeRefs' && Array.isArray(child)) references.push(...child as CodeRef[]);
          else if (key === 'codeRef' && child) references.push(child as CodeRef);
          else collect(child);
        }
      };
      collect(value);
      const citations: CodeCitation[] = [];
      const excerpt = (text: string, reference: CodeRef) => {
        const lines = text.replace(/^\uFEFF/, '').split('\n').map((line) => line.replace(/\r$/, ''));
        const startLine = reference.startLine ?? 1;
        const endLine = reference.endLine ?? lines.length;
        return { startLine, endLine, content: lines.slice(startLine - 1, endLine).join('\n') };
      };
      for (const reference of references) {
        const checked = await reader.validateReference(reference);
        if (checked.status !== 'valid') return { citations: [], error: invalidReference(reference.path, checked.status, checked.status === 'excluded' ? checked.reason : undefined) };
        const attached = await attachment(reference.path);
        if (attached) {
          const source: AttachmentSourceRef = { sourceKind: 'attachment', attachmentId: attached.id, digest: attached.digest, derivation: 'quoted_passage' };
          citations.push({ path: reference.path, kind: 'file', source, ...excerpt(attached.text, reference) });
          continue;
        }
        // Only the virtual root is the attachments folder; a repository folder below `allegati/` is a normal copy folder.
        if (reference.path.replace(/\/$/, '') === ATTACHMENTS_FOLDER && (await activeAttachments()).length > 0) {
          citations.push({ path: ATTACHMENTS_FOLDER, kind: 'directory' });
          continue;
        }
        const snapshot = await pool.query<{ id: string }>(`SELECT snapshot.id ${scope}`, copyArgs);
        const snapshotId = snapshot.rows[0]?.id;
        if (!snapshotId) return { citations: [], error: REPOSITORY_TOOL_TEXTS.copyUnavailable };
        const citation: CodeCitation = { path: reference.path, snapshotId, kind: checked.kind, ...(checked.targetPath ? { targetPath: checked.targetPath } : {}) };
        if (checked.kind === 'file') {
          const result = await pool.query<File>(`SELECT f.path, f.kind, f.alias_target_path, c.search_text AS text ${files} AND f.path=$4`, [...copyArgs, reference.path]);
          const file = result.rows[0];
          if (!file) return { citations: [], error: unavailableFile(reference.path) };
          Object.assign(citation, excerpt(file.text, reference));
        }
        citations.push(citation);
      }
      return { citations };
    },
    referenceFacts: async (concepts) => {
      const facts: RoadmapCodeRefFact[] = [];
      for (const concept of concepts) {
        for (const reference of concept.codeRefs ?? []) facts.push({ conceptId: concept.id, validation: await reader.validateReference(reference) });
      }
      return facts;
    },
  };
  return reader;
}
