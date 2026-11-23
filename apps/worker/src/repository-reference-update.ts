import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import type { CodeCitation, RepositoryChangeReport, RepositoryReferenceChange } from '@mentat/contract';
import { createRepositoryReader, type RepositoryReader } from '@mentat/db';
import {
  ATTACHMENTS_FOLDER, compareRepositoryCodeRef, type CodeRef, type CodeRefComparison,
  type IncludedRepositoryEntry, type RepositoryContentImportResult, type RoadmapProposal,
} from '@mentat/engine';

type Copy = RepositoryContentImportResult;
const emptyBytes = new Uint8Array();
const keyOf = ({ path, startLine, endLine }: CodeRef): string => JSON.stringify([path, startLine, endLine]);

async function previousCopy(client: PoolClient, snapshotId: string, accountId: string, refs: Iterable<CodeRef>, historicalCopies: string[] = []): Promise<Copy> {
  const paths = [...new Set(Array.from(refs, ({ path }) => path))];
  const snapshot = await client.query<{ import_report: Omit<Copy, 'included'> }>(
    'SELECT import_report FROM repository_snapshots WHERE id=$1 AND account_id=$2', [snapshotId, accountId]);
  const report = snapshot.rows[0]?.import_report;
  if (!report) throw new Error('Previous repository copy not found.');
  // Include just the cited paths and any byte-identical candidates needed to translate a historical rename.
  const files = await client.query<{ path: string; alias_target_path: string | null; content: Buffer | null; text: string | null }>(
    `WITH cited_digests AS (
       SELECT digest FROM repository_snapshot_files
       WHERE account_id=$2 AND snapshot_id=ANY($4::uuid[]) AND path=ANY($3::text[])
     )
     SELECT f.path, f.alias_target_path, c.content, c.search_text AS text
     FROM repository_snapshot_files f
     LEFT JOIN repository_contents c ON c.account_id=f.account_id AND c.digest=f.digest
       AND (f.path=ANY($3::text[]) OR f.digest IN (SELECT digest FROM cited_digests))
     WHERE f.snapshot_id=$1 AND f.account_id=$2`, [snapshotId, accountId, paths, historicalCopies]);
  const included = files.rows.map((row): IncludedRepositoryEntry => {
    const text = row.text?.replace(/^\uFEFF/, '').replace(/\r(?=\n|$)/g, '') ?? '';
    let lineCount = 1;
    for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1)) lineCount += 1;
    const file = { path: row.path, bytes: row.content ?? emptyBytes, text, lineCount };
    return row.alias_target_path === null ? { ...file, kind: 'file' } : { ...file, kind: 'alias', targetPath: row.alias_target_path };
  });
  return { ...report, included };
}

export interface RepositoryReferenceUpdate {
  report: RepositoryChangeReport;
  concepts: RoadmapProposal['concepts'] | undefined;
  affectedConcepts: { conceptId: string; references: RepositoryReferenceChange[] }[];
  artifacts: {
    artifactId: string;
    retained: CodeCitation[];
    repositoryRefs: CodeRef[];
    affected: RepositoryReferenceChange[];
  }[];
}

export async function compareRepositoryReferences(client: PoolClient, input: {
  accountId: string; projectId: string; previousSnapshotId: string; next: Copy; roadmap: RoadmapProposal | null;
}): Promise<RepositoryReferenceUpdate> {
  const { accountId, projectId, previousSnapshotId, next, roadmap } = input;
  const attachments = await client.query<{ logical_path: string; status: string }>(
    'SELECT logical_path, status FROM project_attachments WHERE project_id=$1 AND account_id=$2', [projectId, accountId]);
  const attachmentPaths = new Set(attachments.rows.map(({ logical_path }) => logical_path));
  if (attachments.rows.some(({ status }) => status === 'active')) attachmentPaths.add(ATTACHMENTS_FOLDER);
  const artifactRows = await client.query<{ id: string; citations: CodeCitation[]; unfinished: { affected: RepositoryReferenceChange[] } | null }>(
    `SELECT id, citations, CASE WHEN status='pending' THEN repository_refresh END AS unfinished
     FROM static_artifacts WHERE project_id=$1 AND retired_at IS NULL AND status IN ('pending','ready')
       AND (citations @? '$[*].snapshotId' OR (status='pending' AND repository_refresh IS NOT NULL)) ORDER BY id`, [projectId]);
  const refsByCopy = new Map<string, Map<string, CodeRef>>();
  const collect = (snapshotId: string, ref: CodeRef): void => {
    let refs = refsByCopy.get(snapshotId);
    if (!refs) { refs = new Map(); refsByCopy.set(snapshotId, refs); }
    refs.set(keyOf(ref), ref);
  };
  for (const { codeRefs } of roadmap?.concepts ?? []) {
    for (const ref of codeRefs ?? []) if (!attachmentPaths.has(ref.path)) collect(previousSnapshotId, ref);
  }
  for (const { citations } of artifactRows.rows) {
    for (const { path, startLine, endLine, snapshotId } of citations) {
      if (snapshotId) collect(snapshotId, { path, ...(startLine === undefined ? {} : { startLine }), ...(endLine === undefined ? {} : { endLine }) });
    }
  }
  const comparisons = new Map<string, Map<string, CodeRefComparison>>();
  const reportRefs = new Map<string, RepositoryReferenceChange>();
  const precedingCopy = refsByCopy.size ? await previousCopy(client, previousSnapshotId, accountId,
    [...refsByCopy.values()].flatMap((refs) => [...refs.values()]),
    [...refsByCopy.keys()].filter((id) => id !== previousSnapshotId)) : undefined;
  for (const [snapshotId, refs] of refsByCopy) {
    const previous = snapshotId === previousSnapshotId ? precedingCopy! : await previousCopy(client, snapshotId, accountId, refs.values());
    const results = new Map<string, CodeRefComparison>();
    for (const [key, ref] of refs) {
      const comparison = compareRepositoryCodeRef(previous, next, ref);
      results.set(key, comparison);
      let delta = comparison;
      if (previous !== precedingCopy) {
        const anchored = compareRepositoryCodeRef(previous, precedingCopy!, ref);
        if (anchored.status !== 'valid' && !('updatedReference' in anchored)) continue;
        const currentRef = 'updatedReference' in anchored ? anchored.updatedReference : anchored.reference;
        delta = compareRepositoryCodeRef(precedingCopy!, next, currentRef);
      }
      if (delta.status !== 'valid') reportRefs.set(JSON.stringify(delta), delta);
    }
    comparisons.set(snapshotId, results);
  }
  const affectedConcepts: RepositoryReferenceUpdate['affectedConcepts'] = [];
  let conceptsChanged = false;
  const concepts = roadmap?.concepts.map((concept) => {
    const affected: RepositoryReferenceChange[] = [];
    let adjusted = false;
    const codeRefs = concept.codeRefs?.flatMap((ref) => {
      if (attachmentPaths.has(ref.path)) return [ref];
      const comparison = comparisons.get(previousSnapshotId)?.get(keyOf(ref));
      if (!comparison || comparison.status === 'valid') return [ref];
      adjusted = true;
      if ('updatedReference' in comparison) return [comparison.updatedReference];
      affected.push(comparison);
      return [];
    });
    if (affected.length > 0) affectedConcepts.push({ conceptId: concept.id, references: affected });
    conceptsChanged ||= adjusted;
    return adjusted ? { ...concept, codeRefs } : concept;
  });
  const artifacts: RepositoryReferenceUpdate['artifacts'] = [];
  for (const { id: artifactId, citations, unfinished } of artifactRows.rows) {
    // Pending derivatives have no citation for each invalidated passage yet. Carry that work to the new copy.
    const affected = new Map((unfinished?.affected ?? []).map((change) => [keyOf(change.reference), change]));
    const retained: CodeCitation[] = [];
    const repositoryRefs: CodeRef[] = [];
    for (const citation of citations) {
      if (!citation.snapshotId) { retained.push(citation); continue; }
      const result = comparisons.get(citation.snapshotId)?.get(keyOf(citation));
      if (!result) continue;
      if (result.status === 'valid') repositoryRefs.push(result.reference);
      else if ('updatedReference' in result) repositoryRefs.push(result.updatedReference);
      else affected.set(keyOf(result.reference), result);
    }
    if (affected.size > 0) artifacts.push({ artifactId, retained, repositoryRefs, affected: [...affected.values()] });
  }
  return { report: { previousSnapshotId, references: [...reportRefs.values()] }, concepts: conceptsChanged ? concepts : undefined, affectedConcepts, artifacts };
}

export async function requestRepositoryReferenceRefresh(client: PoolClient, input: {
  accountId: string; projectId: string; commandId: string; now: Date; seq: number; snapshotId: string; maxRestarts: number;
  affectedConcepts: RepositoryReferenceUpdate['affectedConcepts'];
}): Promise<void> {
  const { accountId, projectId, commandId, now, seq, snapshotId, maxRestarts } = input;
  const pending = await client.query<{ affected: RepositoryReferenceUpdate['affectedConcepts'] }>(
    `SELECT r.context->'repositoryRefresh'->'affectedConcepts' AS affected
     FROM roadmap_generation_runs r JOIN work_items w ON w.id=r.work_id
     WHERE r.project_id=$1 AND r.context->>'kind'='repository_refresh'
       AND (w.status IN ('accepted','running') OR r.work_id=(
         SELECT CASE WHEN status='proposed' THEN work_id END FROM roadmap_patch_proposals
         WHERE project_id=$1 ORDER BY version DESC LIMIT 1))
     ORDER BY w.accepted_seq DESC LIMIT 1`, [projectId]);
  const repository = createRepositoryReader(client, accountId, projectId);
  const affected = new Map<string, Map<string, RepositoryReferenceChange>>();
  for (const { conceptId, references } of [...pending.rows[0]?.affected ?? [], ...input.affectedConcepts]) {
    for (const ref of references) {
      // A path that comes back solely because of exclusions can be read by new work, not restored to old concepts.
      if (ref.status === 'deleted' && (await repository.validateReference(ref.reference)).status === 'valid') continue;
      let refs = affected.get(conceptId);
      if (!refs) { refs = new Map(); affected.set(conceptId, refs); }
      refs.set(keyOf(ref.reference), ref);
    }
  }
  if (affected.size === 0) return;
  const base = await client.query<{ version: number; proposal: RoadmapProposal; performance_version: number; confirmed: unknown }>(
    `SELECT r.version, r.proposal, p.version AS performance_version, p.confirmed
     FROM project_roadmaps r JOIN project_performance_selections p ON p.project_id=r.project_id
     WHERE r.project_id=$1 AND r.status='approved'`, [projectId]);
  const roadmap = base.rows[0];
  if (!roadmap) return;
  const affectedConcepts = roadmap.proposal.concepts.flatMap(({ id: conceptId }) => {
    const refs = affected.get(conceptId);
    return refs ? [{ conceptId, references: [...refs.values()] }] : [];
  });
  if (!affectedConcepts.length) return;
  const workId = randomUUID();
  const context = { kind: 'repository_refresh', repositoryRefresh: { snapshotId, commandId, affectedConcepts }, roadmap: roadmap.proposal, performances: roadmap.confirmed, createdAt: now.toISOString() };
  // Like artifact work, this derived job needs its own (account_id, command_id) identity.
  await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at)
    VALUES ($1,$2,$1,$3,'generate_roadmap','accepted',$4,$5)`, [workId, accountId, projectId, seq, now]);
  await client.query(`INSERT INTO roadmap_generation_runs (work_id, project_id, context, performance_version, roadmap_version, max_restarts, cycle_id)
    VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7)`, [workId, projectId, JSON.stringify(context), roadmap.performance_version, roadmap.version, maxRestarts, randomUUID()]);
}

export async function replaceRepositoryArtifacts(client: PoolClient, input: {
  accountId: string; projectId: string; now: Date; seq: number; snapshotId: string;
  artifacts: RepositoryReferenceUpdate['artifacts'];
}): Promise<void> {
  const { accountId, projectId, now, seq, snapshotId } = input;
  const repository = createRepositoryReader(client, accountId, projectId);
  const activeAttachments = input.artifacts.some(({ retained }) => retained.some((citation) => citation.source))
    ? new Set((await repository.activeAttachments()).map(({ path }) => path)) : null;
  for (const { artifactId, retained, repositoryRefs, affected } of input.artifacts) {
    const old = await client.query<{ work_id: string }>('UPDATE static_artifacts SET retired_at=$2 WHERE id=$1 AND retired_at IS NULL RETURNING work_id', [artifactId, now]);
    const oldWork = old.rows[0]?.work_id;
    if (!oldWork) continue;
    // A pending artifact citing invalid inputs may not become active after its replacement is scheduled.
    await client.query(`UPDATE work_items SET status='completed', lease_token=NULL, completed_at=$2, completed_seq=$3,
      outcome='{\"status\":\"retired\",\"reason\":\"repository_changed\"}'::jsonb WHERE id=$1 AND status IN ('accepted','running')`, [oldWork, now, seq]);
    const { citations } = await repository.resolveReferences({ codeRefs: repositoryRefs });
    const currentAttachments = retained.filter((citation) => !citation.source || activeAttachments?.has(citation.path));
    const id = randomUUID();
    await client.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at)
      VALUES ($1,$2,$1,$3,'generate_artifact','accepted',$4,$5)`, [id, accountId, projectId, seq, now]);
    await client.query(`INSERT INTO static_artifacts
      (id, work_id, entry_id, session_id, project_id, type, goal, citations, block_id, step_index, reveal_index, replaces_artifact_id, repository_refresh)
      SELECT $1,$1,entry_id,session_id,project_id,type,goal,$3::jsonb,block_id,step_index,reveal_index,id,$4::jsonb
      FROM static_artifacts WHERE id=$2`, [id, artifactId, JSON.stringify([...currentAttachments, ...citations]), JSON.stringify({ snapshotId, affected })]);
  }
}

/** Give a generator bounded text from the current copy, never the passage that caused the retirement. */
export async function readChangedRepositoryExcerpts(repository: RepositoryReader, changes: readonly RepositoryReferenceChange[]): Promise<unknown[]> {
  const excerpts: unknown[] = [];
  const seen = new Set<string>();
  for (const change of changes) {
    if (change.status !== 'changed' || seen.has(change.reference.path)) continue;
    const { path, startLine = 1 } = change.reference;
    seen.add(path);
    const excerpt = await repository.readFile({ path, startLine, endLine: startLine + 19 });
    if (excerpt && typeof excerpt === 'object' && 'content' in excerpt && typeof excerpt.content === 'string') {
      excerpts.push({ ...excerpt, content: excerpt.content.slice(0, 2000) });
    } else excerpts.push(excerpt);
    if (excerpts.length === 15) break;
  }
  return excerpts;
}
