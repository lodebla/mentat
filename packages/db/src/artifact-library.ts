import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ArtifactLibraryView, ChangeArtifactLibraryRequest, LibraryItem, LibraryTarget } from '@mentat/contract';
import type { RoadmapStructure } from '@mentat/engine';
import { appendProjectEvent, canonicalJson, completedReceipt, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { withdrawAccountDataExports } from './data-exports';
import { loadLibraryMaterial, copyLibraryMaterial, type LibraryMaterial } from './library-material';

type Db = Pool | PoolClient;
type Scope = { accountId: string; projectId: string };
type Row = {
  id: string; source_project_id: string; title: string; source_concept: string; source_statement: string; source_target_id: string;
  source_revision: string; level: LibraryTarget['level']; language: string; material_type: string; static_id: string | null;
  block_id: string | null; content_version: number; summary: string; fingerprint: string; saved_at: Date;
};

type Proposal = { concepts: readonly { id: string; title: string }[]; targets: readonly (RoadmapStructure['targets'][number] & { statement: string })[] };
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
async function targets(db: Db, scope: Scope) {
  const row = (await db.query<{ proposal: Proposal | null }>(`SELECT r.proposal FROM projects p
    LEFT JOIN project_roadmaps r ON r.project_id=p.id AND r.status='approved' WHERE p.id=$1 AND p.account_id=$2`, [scope.projectId,scope.accountId])).rows[0];
  if (!row) return null;
  const names = new Map(row.proposal?.concepts.map((node) => [node.id,node.title]));
  return (row.proposal?.targets ?? []).map((t): LibraryTarget => ({ id: t.id, revision: t.revision,
    title: names.get(t.conceptId)!, statement: t.statement, conceptId: t.conceptId, level: t.requiredLevel }));
}

export async function readArtifactLibrary(db: Db, scope: Scope): Promise<ArtifactLibraryView | undefined> {
  const current = await targets(db, scope);
  if (!current) return;
  const saved = await db.query<Row & { topic: string; available: boolean; bindings: LibraryItem['bindings']; used_here: boolean; uses: number; useful: number }>(
    `SELECT l.*,p.topic,available.id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM failed_library_copies f WHERE f.project_id=$2 AND f.fingerprint=l.fingerprint) AS available,
      (SELECT count(*)::int FROM artifact_library_uses u WHERE u.library_id=l.id) AS uses,
      EXISTS (SELECT 1 FROM artifact_library_uses u WHERE u.library_id=l.id AND u.project_id=$2) AS used_here,
      (SELECT count(*)::int FROM artifact_library_feedback f WHERE f.library_id=l.id AND f.useful
        AND EXISTS (SELECT 1 FROM artifact_library_uses u WHERE u.library_id=f.library_id AND u.project_id=f.project_id)) AS useful,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('targetId',b.target_id,'targetRevision',b.target_revision) ORDER BY b.target_id)
        FROM artifact_library_bindings b WHERE b.library_id=l.id AND b.project_id=$2),'[]'::jsonb) AS bindings
     FROM artifact_library l JOIN projects p ON p.id=l.source_project_id AND p.account_id=l.account_id
     LEFT JOIN available_library_material available ON available.id=l.id
     WHERE l.account_id=$1 ORDER BY l.saved_at DESC,l.id`, [scope.accountId,scope.projectId]);
  return { targets: current, entries: saved.rows.map((row): LibraryItem => ({
    id: row.id, version: row.content_version, title: row.title, summary: row.summary, language: row.language,
    level: row.level, target: row.source_statement, type: row.material_type, concept: row.source_concept,
    fingerprint: row.fingerprint, ownerProjectId: row.source_project_id, ownerProjectTitle: row.topic, savedByMe: true,
    createdAt: row.saved_at.toISOString(), uses: row.uses, useful: row.useful, available: row.available,
    ...(!process.env.MENTAT_LAB_ORIGIN && ['animation','interactive','coding'].includes(row.material_type) ? { labOffline: true as const } : {}),
    ...(row.used_here ? { usedHere: true as const } : {}),
    bindings: row.bindings,
  })) };
}

async function material(db: Db, scope: Scope, origin: Row): Promise<LibraryMaterial | null> {
  if (origin.source_project_id === scope.projectId) return null;
  const data = await loadLibraryMaterial(db, { accountId: scope.accountId, projectId: origin.source_project_id,
    artifactId: origin.static_id ?? origin.block_id!, artifactVersion: origin.content_version });
  return data && digest(data) === origin.fingerprint ? data : null;
}

const stale = (id: string): CommandOutcome => ({ kind: 'conflict', conflictType: 'artifact_not_available', factId: id,
  message: 'Controlla versione, obiettivo e livello. Per il riuso serve un artefatto completo, senza riferimenti privati o segnalazioni.' });

export async function changeArtifactLibrary(pool: Pool, input: ChangeArtifactLibraryRequest & Scope & { now: Date }): Promise<CommandOutcome> {
  const { projectId, accountId, commandId, change, now } = input;
  return runCommand(pool, { projectId, accountId, commandId, commandType: 'change_artifact_library', payload: { digest: digest(change) }, now }, async (scope) => {
    const { client } = scope;
    if (change.type === 'save' || change.type === 'link') {
      const target = (await targets(client, input))?.find((row) => row.id === change.targetId && row.revision === change.targetRevision);
      if (!target) return stale(projectId);
      if (change.type === 'save') {
        const data = await loadLibraryMaterial(client, { projectId, accountId, artifactId: change.artifactId, artifactVersion: change.artifactVersion });
        if (!data || !change.confirmed) return stale(change.artifactId);
        const block = ['steps','compare','predict','coding'].includes(data.type);
        const title = change.title.trim();
        const language = change.language.toLowerCase();
        const fingerprint = digest(data);
        const saved = await client.query(`INSERT INTO artifact_library
          (id,account_id,source_project_id,static_id,block_id,source_target_id,source_revision,source_concept,source_statement,level,
           language,title,material_type,summary,content_version,fingerprint,saved_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT (account_id,source_project_id,fingerprint,source_target_id,source_revision,language) DO NOTHING`,
        [randomUUID(),accountId,projectId,block ? null : change.artifactId,block ? change.artifactId : null,target.id,target.revision,
          target.title,target.statement,target.level,language,title,data.type,data.summary,change.artifactVersion,fingerprint,now]);
        if (!saved.rowCount) {
          // Equal content can come from different originals. Never silently move a pin or rename an existing entry.
          const same = await client.query(`SELECT 1 FROM artifact_library
            WHERE account_id=$1 AND source_project_id=$2 AND fingerprint=$3 AND source_target_id=$4 AND source_revision=$5
              AND language=$6 AND title=$7 AND content_version=$8 AND COALESCE(static_id,block_id)=$9`,
          [accountId,projectId,fingerprint,target.id,target.revision,language,title,change.artifactVersion,change.artifactId]);
          if (!same.rowCount) return { kind: 'conflict', conflictType: 'library_item_exists', factId: change.artifactId,
            message: 'Questo contenuto è già in libreria per lo stesso obiettivo e la stessa lingua. Il titolo e la versione salvati non sono cambiati.' };
        }
      } else {
        const row = (await client.query<Row>(`SELECT * FROM available_library_material WHERE account_id=$1 AND id=$2
          AND content_version=$3 AND level=$4 AND NOT EXISTS (SELECT 1 FROM failed_library_copies f
            WHERE f.project_id=$5 AND f.fingerprint=available_library_material.fingerprint)`, [accountId,change.id,change.version,target.level,projectId])).rows[0];
        if (!row || !await material(client, input, row)) return stale(change.id);
        await client.query(`INSERT INTO artifact_library_bindings(project_id,target_id,target_revision,library_id,linked_at)
           VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`, [projectId,target.id,target.revision,change.id,now]);
      }
    } else {
      const selected = (await client.query<Row>(`SELECT * FROM artifact_library WHERE id=$1 AND account_id=$2 AND content_version=$3 FOR UPDATE`,
        [change.id,accountId,change.version])).rows[0];
      if (!selected) return stale(change.id);
      if (change.type === 'remove') {
        if (selected.source_project_id !== projectId) return stale(change.id);
        await client.query('DELETE FROM artifact_library WHERE id=$1 AND source_project_id=$2', [change.id,projectId]);
      } else if (change.type === 'unlink') {
        await client.query(`DELETE FROM artifact_library_bindings WHERE project_id=$1 AND library_id=$2 AND target_id=$3 AND target_revision=$4`,
          [projectId,change.id,change.targetId,change.targetRevision]);
      } else if (change.type === 'feedback') {
        const recorded = await client.query(`INSERT INTO artifact_library_feedback (project_id,library_id,useful)
          SELECT $1,$2,$3 WHERE EXISTS (SELECT 1 FROM artifact_library_uses WHERE project_id=$1 AND library_id=$2)
          ON CONFLICT (project_id,library_id) DO UPDATE SET useful=excluded.useful`, [projectId,change.id,change.useful]);
        if (!recorded.rowCount) return { kind: 'conflict', conflictType: 'library_not_used', factId: change.id,
          message: 'Puoi valutare il materiale dopo che il Tutor lo ha mostrato in questo progetto.' };
      }
      await withdrawAccountDataExports(client, accountId, now);
    }
    const refs = { projectId };
    const { seq } = await appendProjectEvent(client, { projectId, sessionId: null, type: 'artifact_library_changed', now,
      causedBy: commandId, refs, data: { action: change.type } });
    const receipt = completedReceipt(input, refs, seq);
    await storeCommand(scope, receipt, seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  }, { lockAccountProjects: true });
}

type Lookup = Scope & { conceptId: string; labsEnabled: boolean };
type Reference = { artifactId: string; version: number };
const linked = `FROM artifact_library_bindings b
  JOIN available_library_material l ON b.library_id=l.id AND l.account_id=$1
  JOIN projects p ON p.id=b.project_id AND p.account_id=l.account_id AND p.id<>l.source_project_id
  JOIN project_roadmaps r ON r.project_id=p.id AND r.status='approved'
  CROSS JOIN LATERAL jsonb_array_elements(r.proposal->'targets') target
  WHERE b.project_id=$2 AND target->>'id'=b.target_id AND target->>'revision'=b.target_revision
    AND target->>'conceptId'=$3 AND (target->>'requiredLevel')::int=l.level
    AND NOT EXISTS (SELECT 1 FROM failed_library_copies f WHERE f.project_id=$2 AND f.fingerprint=l.fingerprint)
    AND ($4 OR l.material_type NOT IN ('animation','interactive','coding'))`;

/** Only `artifact` may leave the server. An automatic retry can narrow, never renew, the original grants. */
export async function listLibraryArtifacts(db: Db, scope: Lookup, grantIds?: readonly string[]) {
  const result = await db.query<Pick<Row, 'id' | 'content_version' | 'material_type' | 'summary' | 'level' | 'language'> & { grant_id: string; destination: string; target_id: string }>(
    `SELECT l.id,l.content_version,l.material_type,l.summary,l.level,l.language,b.grant_id,b.target_id,target->>'statement' AS destination ${linked}
       AND ($5::uuid[] IS NULL OR b.grant_id=ANY($5)) ORDER BY b.linked_at DESC,l.id,b.target_id LIMIT 30`,
    [scope.accountId,scope.projectId,scope.conceptId,scope.labsEnabled,grantIds ?? null]);
  return result.rows.map((row) => ({ grantId: row.grant_id, artifact: {
    artifactId: row.id, version: row.content_version, type: row.material_type, targetId: row.target_id,
    semanticSummary: row.summary.slice(0,480), objective: row.destination.slice(0,256), level: row.level, language: row.language,
  } }));
}

type ReuseScope = Lookup & { targetIds: readonly string[]; grantIds: readonly string[] };

async function findPin(db: Db, scope: ReuseScope, reference: Reference) {
  // Even an unscored presentation needs a live binding. Every claimed target must belong to this same pin.
  const pin = (await db.query<Row & { covers: boolean }>(
    `SELECT l.*, $7::text[] <@ array_agg(b.target_id) OVER () AS covers ${linked} AND l.id=$5 AND l.content_version=$6 AND b.grant_id=ANY($8::uuid[]) LIMIT 1`,
    [scope.accountId,scope.projectId,scope.conceptId,scope.labsEnabled,reference.artifactId,reference.version,scope.targetIds,scope.grantIds])).rows[0];
  return pin?.covers ? pin : undefined;
}
export async function canReuseLibraryArtifact(db: Db, scope: ReuseScope, reference: Reference): Promise<boolean> {
  const origin = await findPin(db, scope, reference);
  return Boolean(origin && await material(db, scope, origin));
}

/** Caller has locked both projects in id order. Look up the pin, authorization and current material again after the wait. */
export async function copyFromLibrary(client: PoolClient, scope: ReuseScope & { entryId: string; sessionId: string; seq: number; now: Date }, reference: Reference) {
  const selected = await findPin(client, scope, reference);
  if (!selected) return false;
  const data = await material(client,scope,selected);
  if (!data) return false;
  await copyLibraryMaterial(client, { ...scope, material: data, fingerprint: selected.fingerprint });
  await client.query(`INSERT INTO artifact_library_uses(entry_id,library_id,project_id,presented_at) VALUES($1,$2,$3,$4)`,
    [scope.entryId,selected.id,scope.projectId,scope.now]);
  return true;
}
