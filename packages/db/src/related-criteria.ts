import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ExerciseItem, RoadmapStructure } from '@mentat/engine';
import { isProjectArchived } from './object-lifecycle';
import { appendProjectEvent } from './assessment';
import { withdrawAccountDataExports } from './data-exports';
import { restoreScheduleAfterRevocation } from './study-memory';

type Check = { workId: string; targetId: string; targetRevision: string; verified: true } & (
  | { criterionId: string; level: 2 | 3 } | { probability: number }
);

function scopeOf(roadmap: RoadmapStructure, root: string): Set<string> {
  const nodes = new Map(roadmap.concepts.map((node) => [node.id, node]));
  const scope = new Set([root]);
  for (const id of scope) for (const parent of nodes.get(id)?.prerequisiteIds ?? []) scope.add(parent);
  return scope;
}

async function linkChanged(client: PoolClient, projectId: string, now: Date) {
  const versions = await client.query<{ version: number }>(`SELECT COALESCE(max(seq),0)::int + 1 AS version FROM project_events
    WHERE project_id=$1 AND event_type='study_coach_changed'`, [projectId]);
  return appendProjectEvent(client, { projectId, type: 'study_coach_changed', now, refs: { projectId }, data: { version: versions.rows[0]!.version } });
}

/** The owner also answers these exercises. Show only the prompt and the criterion identifiers and levels.
 * Nothing is inferred from prerequisites: they restrict which relationships a person may certify. */
export async function reviewTargetLinks(pool: Pool, input: { accountId: string; projectId: string; check?: Check; confirmed?: boolean; revoke?: { workId: string; targetId: string }; now: Date }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { projectId, check } = input;
    const roadmap = (await client.query<{ proposal: RoadmapStructure }>(`SELECT r.proposal FROM projects p JOIN project_roadmaps r ON r.project_id=p.id
      WHERE p.id=$1 AND p.account_id=$2 AND r.status='approved' FOR UPDATE OF p`, [projectId,input.accountId])).rows[0]?.proposal;
    if (!roadmap || await isProjectArchived(client, projectId)) throw new Error('Progetto personale non disponibile.');
    if (input.confirmed) {
      const links = await client.query(`SELECT l.work_id AS "workId",l.target_id AS "targetId",l.target_revision AS "targetRevision",
          l.criterion_id AS "criterionId",l.assessed_level AS level,l.probability,m.memory->>'dueAt' AS "deferredUntil"
        FROM study_target_links l LEFT JOIN target_memory_states m ON m.project_id=l.project_id AND m.target_id=l.target_id
          AND m.target_revision=l.target_revision AND (m.memory->>'dueAt')::timestamptz > $2
          AND EXISTS (SELECT 1 FROM study_credits c WHERE c.work_id=l.work_id AND c.target_id=l.target_id
            AND c.evidence_id::text=m.memory->>'deferralEvidenceId')
        WHERE l.project_id=$1 ORDER BY l.work_id,l.target_id`, [projectId,input.now]);
      await client.query('COMMIT');
      return links.rows;
    }
    if (input.revoke) {
      const { workId, targetId } = input.revoke;
      const removed = await client.query<{ target_revision: string }>(`DELETE FROM study_target_links
        WHERE project_id=$1 AND work_id=$2 AND target_id=$3 RETURNING target_revision`, [projectId,workId,targetId]);
      const link = removed.rows[0];
      if (!link) throw new Error('Relazione non trovata in questo progetto.');
      const event = await linkChanged(client, projectId, input.now);
      // Removing a failed criterion can also restore a deferral granted by another exercise.
      await restoreScheduleAfterRevocation(client, projectId, targetId, link.target_revision, event);
      await client.query('DELETE FROM project_learning_cache WHERE project_id=$1', [projectId]);
      await withdrawAccountDataExports(client, input.accountId, input.now);
      await client.query('COMMIT');
      return { revoked: true, workId, targetId };
    }
    const prepared = await client.query<{ work_id: string; final_item: ExerciseItem }>(`SELECT p.work_id,p.final_item FROM exercise_preparations p
      WHERE p.project_id=$1 AND p.purpose='study' AND p.status='admitted' AND p.level=3 AND p.final_item IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM exercise_item_retirements r WHERE r.project_id=p.project_id AND r.item_id=p.item_id)
        AND NOT EXISTS (SELECT 1 FROM target_reviews r WHERE r.project_id=p.project_id AND r.target_id=p.target_id AND r.target_revision=p.target_revision AND r.level=3)
        AND NOT EXISTS (SELECT 1 FROM exercise_administrations a WHERE a.project_id=p.project_id AND a.item->>'itemId'=p.item_id)
      ORDER BY p.work_id`, [projectId]);
    const review = prepared.rows.flatMap(({ work_id: workId, final_item: item }) => {
      const target = roadmap.targets.find((t) => t.id === item.knowledgeTarget && t.revision === String(item.targetRevision));
      if (!target || item.level !== 3 || item.status !== 'validated') return [];
      const scope = scopeOf(roadmap, target.conceptId);
      const criteria = item.type === 'open_short' ? item.evaluation.criteria : item.type === 'completion' ? item.spaces : [];
      return [{ workId, itemId: item.itemId, prompt: item.prompt, targetId: target.id,
        criteria: criteria.map(({ id, measurement }) => ({ id, measurement })),
        candidates: roadmap.targets.filter((t) => t.id !== target.id && scope.has(t.conceptId)) }];
    });
    if (check) {
      const item = review.find((entry) => entry.workId === check.workId);
      if (check.verified !== true || !item?.candidates.some((t) => t.id === check.targetId && t.revision === check.targetRevision)) {
        throw new Error('Scegli un obiettivo e una revisione fra i candidati di un esercizio non ancora usato.');
      }
      if ('criterionId' in check) {
        const criterion = item.criteria.find((value) => value.id === check.criterionId);
        if (!criterion || criterion.measurement !== (check.level === 3 ? 'application' : 'recall') || (check.level !== 3 && check.level !== 2) || 'probability' in check) {
          throw new Error('Un criterio diretto deve esistere nella prova. Il livello 3 richiede un criterio di applicazione.');
        }
      } else if (typeof check.probability !== 'number' || !(check.probability > 0.9 && check.probability <= 1) || 'level' in check) {
        throw new Error('Serve una necessità verificata con probabilità superiore al 90%.');
      }
      const { seq } = await linkChanged(client, projectId, input.now);
      await client.query(`INSERT INTO study_target_links (work_id,project_id,target_id,target_revision,criterion_id,assessed_level,probability,confirmed_at,confirmed_seq)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (work_id,target_id) DO UPDATE SET criterion_id=EXCLUDED.criterion_id,
        assessed_level=EXCLUDED.assessed_level,probability=EXCLUDED.probability,target_revision=EXCLUDED.target_revision,confirmed_at=EXCLUDED.confirmed_at,confirmed_seq=EXCLUDED.confirmed_seq`,
      [check.workId,projectId,check.targetId,check.targetRevision,'criterionId' in check ? check.criterionId : null,'level' in check ? check.level : null,
        'probability' in check ? check.probability : null,input.now,seq]);
    }
    await client.query('COMMIT');
    return check ? { confirmed: true, workId: check.workId, targetId: check.targetId } : review;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

/** Freeze individual criterion verdicts. There is still just one administration, one grade and one Elo update. */
export async function bindStudyCredits(db: PoolClient, input: { projectId: string; evidenceId: string; item: ExerciseItem }) {
  if (input.item.level !== 3) return;
  const links = await db.query<{ work_id: string; target_id: string; met: boolean | null }>(
    `SELECT l.work_id,l.target_id,(c.value->>'met')::boolean AS met FROM exercise_evidences e
     JOIN exercise_administrations a ON a.id=e.exercise_id JOIN exercise_preparations p ON p.project_id=e.project_id AND p.item_id=a.item->>'itemId'
       AND p.target_id=e.target_id AND p.target_revision=e.target_revision AND p.final_item->>'version'=a.item->>'version'
     JOIN study_target_links l ON l.work_id=p.work_id AND l.project_id=e.project_id
       AND EXISTS (SELECT 1 FROM project_events shown WHERE shown.project_id=e.project_id AND shown.event_type='exercise_administered'
         AND shown.refs->>'exerciseId'=a.id::text AND shown.seq>l.confirmed_seq)
     JOIN project_roadmaps r ON r.project_id=e.project_id AND r.status='approved'
     LEFT JOIN LATERAL jsonb_array_elements(e.criteria) c(value) ON c.value->>'id'=l.criterion_id
     WHERE e.project_id=$1 AND e.id=$2 AND a.assessment_run_id IS NULL AND NOT a.test_out AND NOT e.after_clarification
       AND a.answer->>'kind'='answer' AND NOT COALESCE(e.detail->'flags' ?| ARRAY['empty','off_topic'],false)
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.proposal->'targets') t WHERE t->>'id'=l.target_id AND t->>'revision'=l.target_revision)
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.proposal->'targets') t WHERE t->>'id'=e.target_id AND t->>'revision'=e.target_revision)
       AND ((l.criterion_id IS NOT NULL AND c.value->>'met' IS NOT NULL AND NOT COALESCE(a.completes->'keptCriterionIds' ? l.criterion_id,false))
         OR (l.criterion_id IS NULL AND a.completes IS NULL AND e.outcome='pass' AND l.probability>0.9))`,
  [input.projectId,input.evidenceId]);
  for (const link of links.rows) await db.query('INSERT INTO study_credits (id,evidence_id,work_id,target_id,met) VALUES ($1,$2,$3,$4,$5)',
    [randomUUID(),input.evidenceId,link.work_id,link.target_id,link.met]);
}
