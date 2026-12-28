import type { Pool, PoolClient } from 'pg';
import { memoryChronology, type RoadmapStructure, type StudyTechnique } from '@mentat/engine';
import { readMemoryObservations } from './learning-progress';
import type { Observation } from './study-experiment';

// A prompt identical after normalizing case and whitespace is not a new problem, even with a different item id.
// A one-off application must be explicitly tested: the number 3 alone says nothing about transfer.
export async function studyTrials(db: Pool | PoolClient, projectId: string, roadmap: RoadmapStructure, now: Date): Promise<Observation[]> {
  const observations = await readMemoryObservations(db, projectId);
  if (!observations.length) return [];
  const rows = await db.query<{
    id: string; technique: StudyTechnique | null; experiment_id: string | null; format: string; confidence: number | null; transfer: boolean;
  }>(`WITH presented AS (
        SELECT a.id, a.session_id, a.target_id, a.shown_at, a.item->>'type' AS format,
          CASE WHEN a.selection_decision->>'selfAssessment' = 'confidence' THEN a.confidence END AS confidence,
          row_number() OVER (PARTITION BY lower(regexp_replace(trim(a.item->>'prompt'),'[[:space:]]+',' ','g')) ORDER BY a.shown_at, ev.seq, a.id) AS exposure,
          row_number() OVER (PARTITION BY a.item->>'itemId' ORDER BY a.shown_at, ev.seq, a.id) AS seen,
          a.item->>'level'='3' AND (a.item->'evaluation'->'criteria' @> '[{"measurement":"application"}]'::jsonb
              OR a.item->'spaces' @> '[{"measurement":"application"}]'::jsonb) AS application, ev.seq
        FROM exercise_administrations a LEFT JOIN project_events ev ON ev.project_id=a.project_id AND ev.event_type='exercise_administered'
          AND ev.refs->>'exerciseId'=a.id::text WHERE a.project_id=$1
      ) SELECT evidence.id, p.format, p.confidence, COALESCE(p.application AND p.exposure=1 AND p.seen=1,false) AS transfer,
          g.technique, g.experiment_id
        FROM presented p JOIN exercise_evidences evidence ON evidence.exercise_id=p.id LEFT JOIN LATERAL (
          SELECT s.technique, s.experiment_id FROM study_guidance s JOIN tutor_entries e ON e.id=s.entry_id
          JOIN project_roadmaps r ON r.project_id=s.project_id AND r.status='approved'
          WHERE s.project_id=$1 AND s.session_id=p.session_id AND s.suggested_at BETWEEN p.shown_at-interval '2 hours' AND p.shown_at
            AND e.seq < p.seq AND NOT e.interrupted
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.proposal->'targets') t WHERE t->>'id'=p.target_id AND t->>'conceptId'=s.concept_id)
            AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id=p.session_id AND c.seq BETWEEN e.seq AND p.seq)
            AND NOT EXISTS (SELECT 1 FROM project_events a WHERE a.session_id=p.session_id AND a.event_type='exercise_administered' AND a.seq>e.seq AND a.seq<p.seq)
          ORDER BY e.seq DESC LIMIT 1
        ) g ON true`, [projectId]);
  const answers = new Map(rows.rows.map((row) => [row.id, row]));
  const targets = new Map(roadmap.targets.map((target) => [target.id, target]));
  const steps = new Map(memoryChronology(observations).map((step) => [step.observation.id, step]));
  const previous = new Map<string, string>();
  const trials: Observation[] = [];
  for (const obs of observations) {
    const target = targets.get(obs.targetId);
    if (!target || target.revision !== obs.targetRevision || obs.validity !== 'active' || obs.afterClarification || obs.administrationType === 'pretest'
      || obs.verdict === 'technical_failure' || Date.parse(obs.recordedAt) > now.getTime()) continue;
    const data = answers.get(obs.id);
    if (!data) continue;
    const step = steps.get(obs.id)!;
    const recall = step.kind !== 'ineligible' && step.kind !== 'not_active' && (obs.recallOutcome === 'success' || obs.recallOutcome === 'failure') ? obs.recallOutcome : null;
    trials.push({ id: obs.id, conceptId: target.conceptId, targetId: target.id, targetRevision: target.revision, answeredAt: obs.answeredAt,
      level: obs.level, verdict: obs.verdict, delayDays: step.kind === 'recall' ? step.delayDays : null, confidence: data.confidence,
      technique: data.technique, format: data.format, transfer: data.transfer, difficulty: obs.perceivedDifficulty,
      experimentId: data.experiment_id, previous: previous.get(target.id) ?? null, recall });
    // Any intervening trial, even one that does not measure memory, invalidates the experiment pair.
    if (recall) previous.set(target.id, obs.id); else previous.delete(target.id);
  }
  return trials;
}
