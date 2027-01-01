import type { Pool, PoolClient } from 'pg';
import { memoryChronology, type RoadmapStructure, type StudyTechnique } from '@mentat/engine';
import { readMemoryObservations } from './learning-progress';
import type { Observation } from './study-experiment';

// Rank presentations before joining grades: even skipped practice and contested answers leave the question familiar.
// Project order wins over clocks. Treat legacy rows without an event as prior exposures, ordered by time.
export async function studyTrials(db: Pool | PoolClient, projectId: string, roadmap: RoadmapStructure, now: Date): Promise<Observation[]> {
  const observations = await readMemoryObservations(db, projectId);
  if (!observations.length) return [];
  const rows = await db.query<{
    id: string; technique: StudyTechnique | null; experiment_id: string | null; format: string; confidence: number | null; transfer: boolean;
  }>(`WITH practice_openings AS (
        SELECT data->>'practiceId' AS practice_id, min(seq) AS seq
        FROM project_events WHERE project_id=$1 AND event_type='waiting_practice_changed'
        GROUP BY data->>'practiceId'
      ), shown AS (
        SELECT a.id, a.shown_at, ev.seq, a.item->>'itemId' AS item_id, a.item->>'prompt' AS prompt
        FROM exercise_administrations a LEFT JOIN project_events ev ON ev.project_id=a.project_id AND ev.event_type='exercise_administered'
          AND ev.refs->>'exerciseId'=a.id::text WHERE a.project_id=$1
        UNION ALL
        SELECT NULL, w.opened_at, o.seq, w.item_id, q.final_item->>'prompt'
        FROM waiting_practices w JOIN exercise_preparations q ON q.work_id=w.work_id
          LEFT JOIN practice_openings o ON o.practice_id=w.id::text WHERE w.project_id=$1
      ), presented AS (
        SELECT id, seq,
          row_number() OVER (PARTITION BY item_id ORDER BY seq NULLS FIRST, shown_at, id) AS seen,
          row_number() OVER (PARTITION BY lower(trim(regexp_replace(
            translate(normalize(prompt),chr(160)||chr(8199)||chr(8239),'   '),'[[:space:]]+',' ','g')))
            ORDER BY seq NULLS FIRST, shown_at, id) AS exposure
        FROM shown
      ) SELECT evidence.id, p.item->>'type' AS format,
          -- A probability given before the question was assigned is not a predicted score.
          CASE WHEN p.selection_decision->>'selfAssessment'='confidence' THEN p.confidence END AS confidence,
          COALESCE(first_seen.seen=1 AND first_seen.exposure=1 AND p.item->>'level'='3' AND (
            p.item->'evaluation'->'criteria' @> '[{"measurement":"application"}]'::jsonb
            OR p.item->'spaces' @> '[{"measurement":"application"}]'::jsonb),false) AS transfer,
          g.technique, g.experiment_id
        FROM presented first_seen JOIN exercise_administrations p ON p.id=first_seen.id
        JOIN exercise_evidences evidence ON evidence.exercise_id=p.id LEFT JOIN LATERAL (
          SELECT s.technique, s.experiment_id, e.id AS entry_id, e.seq FROM study_guidance s JOIN tutor_entries e ON e.id=s.entry_id
          JOIN project_roadmaps r ON r.project_id=s.project_id AND r.status='approved'
          WHERE s.project_id=$1 AND s.session_id=p.session_id AND s.suggested_at BETWEEN p.shown_at-interval '2 hours' AND p.shown_at
            AND e.seq < first_seen.seq AND NOT e.interrupted
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.proposal->'targets') t WHERE t->>'id'=p.target_id AND t->>'conceptId'=s.concept_id)
            AND NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id=p.session_id AND c.seq BETWEEN e.seq AND first_seen.seq)
            AND NOT EXISTS (SELECT 1 FROM project_events a WHERE a.session_id=p.session_id AND a.event_type='exercise_administered' AND a.seq>e.seq AND a.seq<first_seen.seq)
          ORDER BY e.seq DESC LIMIT 1
        ) g ON g.technique<>'prediction' OR EXISTS (
          -- A suggestion alone is not a prediction. Only the first confirmation before the exercise counts.
          SELECT 1 FROM tutor_blocks b JOIN LATERAL (
            SELECT a.session_id, a.seq FROM project_events a
            WHERE a.project_id=$1 AND a.event_type='study_activity_recorded' AND a.refs->>'artifactId'=b.id::text
              AND a.seq<first_seen.seq ORDER BY a.seq LIMIT 1
          ) first_choice ON first_choice.session_id=p.session_id AND first_choice.seq>g.seq
          WHERE b.project_id=$1 AND b.type='predict' AND (b.entry_id=g.entry_id OR b.id=(SELECT block_id FROM tutor_artifact_reuses WHERE entry_id=g.entry_id))
        )`, [projectId]);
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
    trials.push({ id: obs.id, conceptId: target.conceptId, targetId: target.id, targetRevision: target.revision, answeredAt: obs.answeredAt, answerSequence: obs.answerSequence,
      level: obs.level, verdict: obs.verdict, delayDays: step.kind === 'recall' ? step.delayDays : null, confidence: data.confidence,
      technique: data.technique, format: data.format, transfer: data.transfer, difficulty: obs.perceivedDifficulty,
      experimentId: data.experiment_id, previous: previous.get(target.id) ?? null, recall });
    // Any intervening trial, even one that does not measure memory, invalidates the experiment pair.
    if (recall) previous.set(target.id, obs.id); else previous.delete(target.id);
  }
  return trials;
}
