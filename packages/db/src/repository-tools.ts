import { matchesGlob } from 'node:path';
import type { Pool, PoolClient } from 'pg';
import type { CodeRef, CodeRefValidation, RepositoryExclusionReason, RoadmapCodeRefFact } from '@mentat/engine';
import type { CodeCitation } from '@mentat/contract';

interface Excluded { path: string; reason: RepositoryExclusionReason }
interface File { path: string; kind: 'file' | 'alias'; alias_target_path: string | null; text: string }

export interface RepositoryReader {
  available(): Promise<boolean>;
  listFiles(args: { path: string; pattern?: string }): Promise<unknown>;
  readFile(args: { path: string; startLine?: number; endLine?: number }): Promise<unknown>;
  searchCode(args: { query: string; regex?: boolean; path?: string }): Promise<unknown>;
  validateReference(reference: CodeRef): Promise<CodeRefValidation>;
  referenceFacts(concepts: readonly { id: string; codeRefs?: readonly CodeRef[] }[]): Promise<RoadmapCodeRefFact[]>;
  resolveReferences(value: unknown): Promise<{ citations: CodeCitation[]; error?: string }>;
}

/** Every query is scoped to the owner, the live project and its current imported copy. */
export function createRepositoryReader(pool: Pool | PoolClient, accountId: string, projectId: string): RepositoryReader {
  const scope = `FROM repository_sources s JOIN projects p ON p.id=s.project_id AND p.account_id=s.account_id
    JOIN repository_snapshots snapshot ON snapshot.id=s.current_snapshot_id AND snapshot.account_id=s.account_id
    WHERE s.account_id=$1 AND s.project_id=$2 AND NOT EXISTS (
      SELECT 1 FROM object_lifecycle_events e WHERE e.project_id=p.id AND e.object_type='project'
        AND e.object_id=p.id::text AND e.transition='archived'
        AND e.transition_order=(SELECT max(latest.transition_order) FROM object_lifecycle_events latest
          WHERE latest.project_id=p.id AND latest.object_type='project' AND latest.object_id=p.id::text))`;
  const excluded = async (): Promise<Excluded[] | null> => {
    const result = await pool.query<{ import_report: { excluded: Excluded[] } }>(`SELECT snapshot.import_report ${scope}`, [accountId, projectId]);
    return result.rows[0]?.import_report.excluded ?? null;
  };
  const files = `FROM repository_snapshot_files f JOIN repository_contents c ON c.account_id=f.account_id AND c.digest=f.digest
    WHERE f.account_id=$1 AND f.snapshot_id=(SELECT snapshot.id ${scope})`;
  const exclusion = (entries: readonly Excluded[], path: string) => entries.filter((entry) => path === entry.path || path.startsWith(`${entry.path}/`)).sort((a, b) => b.path.length - a.path.length)[0];
  const readFile = async (args: { path: string; startLine?: number; endLine?: number }) => {
    const entries = await excluded();
    if (!entries) return { error: 'Repository non disponibile' };
    const omitted = exclusion(entries, args.path);
    if (omitted) return { error: `[escluso: ${omitted.reason}]`, path: args.path };
    const result = await pool.query<File>(`SELECT f.path, f.kind, f.alias_target_path, c.search_text AS text ${files} AND f.path=$3`, [accountId, projectId, args.path]);
    const file = result.rows[0];
    if (!file) return { error: 'File non trovato', path: args.path };
    const lines = file.text.split('\n');
    const startLine = args.startLine ?? 1;
    const endLine = Math.min(args.endLine ?? startLine + 299, startLine + 299, lines.length);
    if (startLine > lines.length) return { error: 'Intervallo fuori dal file', path: args.path };
    return { path: file.path, ...(file.alias_target_path ? { targetPath: file.alias_target_path } : {}), startLine, endLine,
      content: lines.slice(startLine - 1, endLine).join('\n'), truncated: endLine < Math.min(args.endLine ?? lines.length, lines.length) };
  };
  const reader: RepositoryReader = {
    available: async () => (await excluded()) !== null,
    listFiles: async (args: { path: string; pattern?: string }) => {
      const entries = await excluded();
      if (!entries) return { error: 'Repository non disponibile' };
      const prefix = args.path.replace(/\/$/, '');
      const within = (path: string) => (!prefix || path === prefix || path.startsWith(`${prefix}/`)) && (!args.pattern || matchesGlob(path, args.pattern));
      const result = await pool.query<Omit<File, 'text'>>(`SELECT f.path, f.kind, f.alias_target_path ${files} ORDER BY f.path`, [accountId, projectId]);
      return { entries: [
        ...result.rows.filter((file) => within(file.path)).map((file) => file.alias_target_path ? `${file.path} → ${file.alias_target_path}` : file.path),
        ...entries.filter((entry) => within(entry.path)).map((entry) => `${entry.path} [escluso: ${entry.reason}]`),
      ].sort() };
    },
    readFile,
    searchCode: async (args: { query: string; regex?: boolean; path?: string }) => {
      if (!await excluded()) return { error: 'Repository non disponibile' };
      const pattern = args.regex ? args.query : `%${args.query.replace(/[\\%_]/g, '\\$&')}%`;
      // The indexed content predicate runs before expanding matching files into numbered lines.
      try {
        const result = await pool.query<{ path: string; line: string; lineNumber: number }>(
          `SELECT f.path, line.text AS line, line.number::integer AS "lineNumber"
           FROM repository_snapshot_files f JOIN repository_contents c ON c.account_id=f.account_id AND c.digest=f.digest
           CROSS JOIN LATERAL unnest(string_to_array(c.search_text, E'\\n')) WITH ORDINALITY line(text, number)
           WHERE f.account_id=$1 AND f.snapshot_id=(SELECT snapshot.id ${scope}) AND f.kind='file'
             AND ($4::text IS NULL OR f.path=$4 OR starts_with(f.path, $4 || '/'))
             AND c.search_text ${args.regex ? '~' : 'LIKE'} $3 AND line.text ${args.regex ? '~' : 'LIKE'} $3
           ORDER BY f.path, line.number LIMIT 50`, [accountId, projectId, pattern, args.path || null]);
        return { results: result.rows };
      } catch (error) {
        if (args.regex && typeof error === 'object' && error !== null && 'code' in error && error.code === '2201B') return { error: 'Espressione regolare non valida' };
        throw error;
      }
    },
    validateReference: async (reference: CodeRef): Promise<CodeRefValidation> => {
      const entries = await excluded();
      const omitted = exclusion(entries ?? [], reference.path);
      if (omitted) return { status: 'excluded', reference, reason: omitted.reason };
      const result = await pool.query<{ path: string; alias_target_path: string | null; line_count: number }>(
        `SELECT f.path, f.alias_target_path, cardinality(string_to_array(c.search_text, E'\\n')) AS line_count ${files}
         AND (f.path=$3 OR starts_with(f.path, $3 || '/')) ORDER BY length(f.path) LIMIT 1`, [accountId, projectId, reference.path]);
      const file = result.rows[0];
      if (!file) return { status: 'not-found', reference };
      const directory = file.path !== reference.path;
      if (reference.startLine !== undefined || reference.endLine !== undefined) {
        if (directory) return { status: 'invalid-range', reference, reason: 'directory' };
        if ((reference.startLine !== undefined && (!Number.isInteger(reference.startLine) || reference.startLine < 1)) ||
            (reference.endLine !== undefined && (!Number.isInteger(reference.endLine) || reference.endLine < (reference.startLine ?? 1)))) return { status: 'invalid-range', reference, reason: 'invalid-range' };
        if ((reference.startLine ?? 1) > file.line_count || (reference.endLine ?? 1) > file.line_count) return { status: 'invalid-range', reference, reason: 'out-of-bounds', lineCount: file.line_count };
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
      for (const reference of references) {
        const checked = await reader.validateReference(reference);
        if (checked.status !== 'valid') return { citations: [], error: `Riferimento ${reference.path} non valido: ${checked.status}${checked.status === 'excluded' ? ` [escluso: ${checked.reason}]` : ''}. Correggilo prima di rispondere.` };
        const snapshot = await pool.query<{ id: string }>(`SELECT snapshot.id ${scope}`, [accountId, projectId]);
        const snapshotId = snapshot.rows[0]?.id;
        if (!snapshotId) return { citations: [], error: 'Copia del repository non disponibile. Correggi i riferimenti prima di rispondere.' };
        const citation: CodeCitation = { path: reference.path, snapshotId, kind: checked.kind, ...(checked.targetPath ? { targetPath: checked.targetPath } : {}) };
        if (checked.kind === 'file') {
          const result = await pool.query<File>(`SELECT f.path, f.kind, f.alias_target_path, c.search_text AS text ${files} AND f.path=$3`, [accountId, projectId, reference.path]);
          const file = result.rows[0];
          if (!file) return { citations: [], error: `File ${reference.path} non disponibile. Correggi il riferimento.` };
          const lines = file.text.replace(/^\uFEFF/, '').split('\n').map((line) => line.replace(/\r$/, ''));
          const startLine = reference.startLine ?? 1;
          const endLine = reference.endLine ?? lines.length;
          Object.assign(citation, { startLine, endLine, content: lines.slice(startLine - 1, endLine).join('\n') });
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
