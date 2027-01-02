import { calculateLearningState, classifyPretest, memoryChronology, missingPointsOf, probeVerifiedTargetIds, projectEvidenceValidity } from '@mentat/engine';
import type { AccessRequest, Evidence, EvidenceValidity, EvidenceValidityEvent, LearningConcession, LearningResult, LearningState, MemoryObservation, MemorySnapshot, PretestOrientation, RecallOutcome, ReconstructedMemoryState, RoadmapStructure } from '@mentat/engine';
import type { Pool, PoolClient } from 'pg';

type Queryable = Pool | PoolClient;

/** A node a confirmed roadmap patch archived (and no later patch brought back): its sessions stay as history, no new activity starts on it. */
export async function isArchivedNode(client: Queryable, projectId: string, nodeId: string): Promise<boolean> {
  const archived = await client.query(
    `SELECT 1 FROM project_roadmaps r WHERE r.project_id = $1 AND r.status = 'approved'
       AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(r.proposal->'archivedConcepts', '[]'::jsonb)) a WHERE a->'concept'->>'id' = $2)
       AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(r.proposal->'concepts') c WHERE c->>'id' = $2)`, [projectId, nodeId]);
  return (archived.rowCount ?? 0) > 0;
}

const parameters = {
  engineVersion: 'progress-engine-v1', policyVersion: 'policy-v1', progressRuleVersion: 'progress-v1',
  availabilityRuleVersion: 'availability-v1', recommendedTargetCount: { minimum: 3, maximum: 7 },
};

function emptyState(): LearningState {
  return { targetStarted: [], targetAttempted: [], targetLearned: [], conceptLearned: [], accessGranted: [], relaxedUnlocks: [], mastery: [], memory: [] };
}

function memorySnapshot(memory: ReconstructedMemoryState): MemorySnapshot {
  return memory.status === 'scheduled'
    ? { targetId: memory.targetId, targetRevision: memory.targetRevision, status: 'scheduled',
        dueAt: memory.dueAt, lastRecallAt: memory.lastMemoryReviewAt, supportEvidenceIds: memory.supportEvidenceIds,
        schedulerVersion: memory.schedulerPolicyVersion }
    : { targetId: memory.targetId, targetRevision: memory.targetRevision, status: 'unknown', dueAt: null };
}

/** The FSRS state of one target revision: the due date a review is judged by (never the date of a review plan). */
export async function readTargetMemory(client: Queryable, projectId: string, targetId: string, targetRevision: string): Promise<MemorySnapshot | null> {
  const row = await client.query<{ memory: ReconstructedMemoryState }>(
    'SELECT memory FROM target_memory_states WHERE project_id = $1 AND target_id = $2 AND target_revision = $3', [projectId, targetId, targetRevision],
  );
  return row.rows[0] ? memorySnapshot(row.rows[0].memory) : null;
}

export async function calculateProjectLearning(
  client: Queryable, projectId: string, now: Date, accessRequest?: AccessRequest,
): Promise<LearningResult | null> {
  const roadmap = await client.query<{ proposal: RoadmapStructure }>(
    `SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId],
  );
  if (!roadmap.rows[0]) return null;
  const facts = await client.query<{ fact: LearningConcession }>(
    'SELECT fact FROM learning_concessions WHERE project_id = $1 ORDER BY fact_type, fact_key', [projectId],
  );
  const state = emptyState();
  const mutable = {
    targetStarted: [...state.targetStarted], targetAttempted: [...state.targetAttempted], targetLearned: [...state.targetLearned],
    conceptLearned: [...state.conceptLearned], accessGranted: [...state.accessGranted], relaxedUnlocks: [...state.relaxedUnlocks],
    mastery: [], memory: [] as MemorySnapshot[],
  };
  for (const { fact } of facts.rows) {
    switch (fact.type) {
      case 'TargetStarted': mutable.targetStarted.push(fact); break;
      case 'TargetAttempted': mutable.targetAttempted.push(fact); break;
      case 'TargetLearned': mutable.targetLearned.push(fact); break;
      case 'ConceptLearned': mutable.conceptLearned.push(fact); break;
      case 'AccessGranted': mutable.accessGranted.push(fact); break;
      case 'RelaxedUnlock': mutable.relaxedUnlocks.push(fact); break;
    }
  }
  const memories = await client.query<{ memory: ReconstructedMemoryState }>(
    'SELECT memory FROM target_memory_states WHERE project_id = $1', [projectId],
  );
  mutable.memory = memories.rows.map(({ memory }) => memorySnapshot(memory));
  const rows = await readEvidenceRows(client, projectId);
  const evidence = rows.map((row) => row.evidence);
  const validityEvents = await readEvidenceValidityEvents(client, projectId);
  // A review session alone is not proof of retention. Use the same real delay and eligible anchors as «Ricordo osservato».
  if (rows.some((row) => row.review)) {
    const validity = new Map(projectEvidenceValidity(evidence, validityEvents).map((entry) => [entry.evidenceId, entry.validity]));
    const chronology = memoryChronology(rows.map((row) => ({
      ...row.evidence, validity: validity.get(row.evidence.id)!, rating: row.rating, recallOutcome: row.recallOutcome, answerSequence: row.answerSequence,
    })));
    const delayed = new Set(chronology.flatMap((step) => step.kind === 'recall' && step.delayDays >= 1 ? [step.observation.id] : []));
    rows.forEach((row, index) => {
      if (row.review && delayed.has(row.evidence.id)) evidence[index] = { ...row.evidence, administrationType: 'deferred_review' };
    });
  }
  return calculateLearningState({ roadmap: roadmap.rows[0].proposal, state: mutable,
    facts: { evidence, validityEvents, pretestOrientations: await readPretestOrientations(client, projectId, now), ...(accessRequest ? { accessRequest } : {}) }, parameters, now });
}

/**
 * The current pretest orientation, recomputed from every answered pretest administration against the current roadmap:
 * verdicts and revisions come from Esercizi evidence, so a revision change or a lost support re-examines the inference.
 * On a target asked again by a later run, that run's answers replace the earlier runs' ones.
 */
export async function readPretestOrientations(client: Queryable, projectId: string, now: Date): Promise<PretestOrientation[]> {
  const run = await client.query<{ id: string; first_start: Date }>(
    `SELECT id, first_value(started_at) OVER (ORDER BY ordinal) AS first_start FROM assessment_runs
     WHERE project_id = $1 AND kind = 'pretest' ORDER BY ordinal DESC LIMIT 1`, [projectId],
  );
  const roadmap = await client.query<{ proposal: RoadmapStructure }>(
    `SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId],
  );
  if (!run.rows[0] || !roadmap.rows[0]) return [];
  const proposal = roadmap.rows[0].proposal;
  // The learner's answer, not the end of a delayed evaluation, determines which observation came last.
  const answers = await client.query<{ id: string; target_id: string; run_id: string | null; seq: number | null; follow_up: boolean }>(
    `SELECT a.id, a.target_id, r.id AS run_id, answer.seq, COALESCE(a.selection_decision->>'pretestFollowUp' = 'true', false) AS follow_up
     FROM exercise_administrations a
     LEFT JOIN assessment_runs r ON r.id = a.assessment_run_id AND r.kind = 'pretest'
     LEFT JOIN project_events answer ON answer.event_id = a.answer_event_id
     WHERE a.project_id = $1 AND a.answer IS NOT NULL AND (
       r.id IS NOT NULL OR a.answered_at > $2 OR
       (a.answered_at = $2 AND answer.seq > (SELECT min(seq) FROM project_events WHERE project_id = $1 AND event_type = 'pretest_started'))
     ) ORDER BY a.answered_at, answer.seq`, [projectId, run.rows[0].first_start],
  );
  const answerById = new Map(answers.rows.map((answer) => [answer.id, answer]));
  const concepts = new Map(proposal.targets.map((target) => [target.id, target.conceptId]));
  const queriedConceptIds = new Set<string>();
  for (const answer of answers.rows) {
    const concept = concepts.get(answer.target_id);
    if (!answer.run_id || !concept) continue;
    queriedConceptIds.add(concept);
  }
  const allEvidence = await readProjectEvidence(client, projectId);
  const validity = await readEvidenceValidity(client, projectId, allEvidence);
  const evidence = allEvidence.filter(({ administrationId }) => answerById.has(administrationId));
  return classifyPretest({
    roadmap: proposal, runId: run.rows[0].id, queriedConceptIds: [...queriedConceptIds], now,
    responses: evidence.map((entry) => {
      const { run_id: assessmentRunId, seq, follow_up: followUp } = answerById.get(entry.administrationId)!;
      return {
        evidenceId: entry.id, targetId: entry.targetId, targetRevision: entry.targetRevision, level: entry.level,
        verdict: entry.verdict, response: entry.response, observedAt: entry.answeredAt, validity: validity.get(entry.id) ?? 'active',
        afterClarification: entry.afterClarification, administrationId: entry.administrationId, sequence: seq ?? entry.sequence,
        ...(assessmentRunId ? { source: 'pretest' as const, assessmentRunId, followUp } : { source: 'exercise' as const }),
      };
    }),
  });
}

/** A primary pass covers the node. A follow-up pass covers only the target that was asked. */
export async function readPretestVerifiedTargets(client: Queryable, projectId: string, now: Date): Promise<Set<string>> {
  const roadmap = await client.query<{ proposal: RoadmapStructure }>(`SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId]);
  return probeVerifiedTargetIds(await readPretestOrientations(client, projectId, now), roadmap.rows[0]?.proposal.targets ?? []);
}

/** The contestations of a project as validity events: validity is a projection of these, never a rewrite of the evidence. */
export async function readEvidenceValidityEvents(client: Queryable, projectId: string): Promise<EvidenceValidityEvent[]> {
  const rows = await client.query<{ event_id: string; evidence_id: string; seq: number; contested_at: Date; reason: string | null }>(
    `SELECT event_id,evidence_id,seq,contested_at,reason FROM evidence_contestations WHERE project_id=$1
     UNION ALL SELECT c.id,c.id,ct.seq,ct.contested_at,ct.reason FROM evidence_contestations ct
      JOIN study_credits c ON c.evidence_id=ct.evidence_id WHERE ct.project_id=$1 AND c.met IS NOT NULL ORDER BY seq`, [projectId],
  );
  return rows.rows.map((row) => ({ eventId: row.event_id, evidenceId: row.evidence_id, sequence: Number(row.seq),
    occurredAt: row.contested_at.toISOString(), type: 'contested' as const, reason: row.reason ?? 'contested_by_learner' }));
}

export async function readEvidenceValidity(client: Queryable, projectId: string, evidence?: readonly Evidence[]): Promise<Map<string, EvidenceValidity>> {
  const projected = projectEvidenceValidity(evidence ?? await readProjectEvidence(client, projectId), await readEvidenceValidityEvents(client, projectId));
  return new Map(projected.map(({ evidenceId, validity }) => [evidenceId, validity]));
}

/**
 * The observations FSRS reconstructs memory from: every evidence with its current validity and, from the same row, the immutable rating and
 * recall outcome persisted with it when it was born. An evidence is never read without the pair it was born with.
 */
export async function readMemoryObservations(client: Queryable, projectId: string): Promise<(Evidence & MemoryObservation & { readonly recallOutcome: RecallOutcome | null })[]> {
  const rows = await readEvidenceRows(client, projectId, false);
  const validity = await readEvidenceValidity(client, projectId, rows.map(({ evidence }) => evidence));
  return rows.map(({ evidence, rating, recallOutcome, answerSequence }) => ({ ...evidence, validity: validity.get(evidence.id) ?? 'active', rating, recallOutcome, answerSequence }));
}

export async function readProjectEvidence(client: Queryable, projectId: string): Promise<Evidence[]> {
  return (await readEvidenceRows(client, projectId)).map(({ evidence }) => evidence);
}

/**
 * Every evidence of the project in answer order, with the FSRS rating and the recall outcome of the same row. `answerSequence`: the seq of
 * the answer event (the order of the answers, for memory); a record whose answer event is gone falls back to the completion sequence.
 */
async function readEvidenceRows(client: Queryable, projectId: string, linked = true): Promise<{ evidence: Evidence; rating: MemoryObservation['rating']; recallOutcome: RecallOutcome | null; review: boolean; answerSequence: number }[]> {
  const rows = await client.query<{
    id: string; exercise_id: string; target_id: string; target_revision: string; snapshot_id: string | null;
    outcome: 'pass' | 'partial' | 'fail'; answered_at: Date; created_at: Date; reviewer_version: string | null;
    engine_version: string; policy_version: string; perceived_difficulty: Evidence['perceivedDifficulty'];
    detail: { flags?: readonly string[] }; criteria: { id: string; met: boolean }[]; after_clarification: boolean; fsrs_rating: MemoryObservation['rating']; recall_outcome: RecallOutcome | null;
    item: { itemId: string; type: string; version: number; level: 1 | 2 | 3 }; answer: { kind: string }; sequence: number; answer_sequence: number; pretest: boolean; review: boolean;
  }>(
    `SELECT e.*, a.item, a.answer, COALESCE(w.completed_seq, 0)::int AS sequence, COALESCE(answer.seq, w.completed_seq, 0)::int AS answer_sequence,
            COALESCE(r.kind = 'pretest', false) AS pretest, COALESCE(s.kind = 'review', false) AS review
     FROM exercise_evidences e JOIN exercise_administrations a ON a.id = e.exercise_id
     LEFT JOIN project_events answer ON answer.event_id = a.answer_event_id
     LEFT JOIN assessment_runs r ON r.id = a.assessment_run_id
     LEFT JOIN learning_sessions s ON s.id = a.session_id
     LEFT JOIN work_items w ON w.id = (SELECT work_id FROM exercise_evaluation_runs WHERE id = e.evaluation_run_id)
     WHERE e.project_id = $1 ORDER BY e.answered_at, answer_sequence, e.id`, [projectId],
  );
  const direct = linked && rows.rowCount ? await client.query<{ id: string; evidence_id: string; target_id: string; target_revision: string; assessed_level: 2 | 3; met: boolean }>(
    `SELECT c.id,c.evidence_id,c.target_id,l.target_revision,l.assessed_level,c.met
      FROM study_target_links l JOIN study_credits c ON c.work_id=l.work_id AND c.target_id=l.target_id
      WHERE l.project_id=$1 AND c.met IS NOT NULL ORDER BY c.evidence_id,c.target_id`, [projectId]) : { rows: [] };
  const bySource = new Map<string, (typeof direct.rows)[number][]>();
  for (const criterion of direct.rows) {
    const group = bySource.get(criterion.evidence_id);
    if (group) group.push(criterion); else bySource.set(criterion.evidence_id, [criterion]);
  }
  return rows.rows.flatMap((row) => {
    const missingPoints = row.outcome === 'partial' && row.item.type === 'open_short' ? missingPointsOf(row.exercise_id, row.criteria, row.detail) : null;
    const primary = {
    evidence: {
      id: row.id, administrationId: row.exercise_id, poolItemId: row.item.itemId,
      poolItemVersion: String(row.item.version), targetId: row.target_id, targetRevision: String(row.target_revision),
      snapshotId: row.snapshot_id, level: row.item.level, administrationType: row.pretest ? 'pretest' : 'exercise', response: JSON.stringify(row.answer),
      verdict: row.answer.kind === 'dont_know' ? 'dont_know'
        : row.detail.flags?.includes('empty') ? 'empty'
        : row.detail.flags?.includes('off_topic') ? 'off_topic' : row.outcome,
      answeredAt: row.answered_at.toISOString(), recordedAt: row.created_at.toISOString(), sequence: row.sequence,
      afterClarification: row.after_clarification, perceivedDifficulty: row.perceived_difficulty, reviewerVersion: row.reviewer_version,
      engineVersion: row.engine_version, policyVersion: row.policy_version, ...(missingPoints ? { missingPoints } : {}),
    },
    rating: row.fsrs_rating, recallOutcome: row.recall_outcome, review: row.review, answerSequence: row.answer_sequence,
    } satisfies { evidence: Evidence; rating: MemoryObservation['rating']; recallOutcome: RecallOutcome | null; review: boolean; answerSequence: number };
    const criteria = bySource.get(row.id);
    if (!criteria) return [primary];
    // Linked evidence has its own identity and validity, but never a second recall observation.
    return [primary, ...criteria.map((criterion) => ({
      ...primary, rating: null, recallOutcome: null, review: false,
      evidence: { ...primary.evidence, id: criterion.id, administrationType: 'linked_criterion' as const,
        targetId: criterion.target_id, targetRevision: criterion.target_revision,
        level: criterion.assessed_level, perceivedDifficulty: null, verdict: criterion.met ? 'pass' as const : 'fail' as const },
    }))];
  });
}

export async function persistProjectLearning(client: Queryable, projectId: string, result: LearningResult): Promise<void> {
  const facts: LearningConcession[] = [
    ...result.concessions.targetStarted, ...result.concessions.targetAttempted, ...result.concessions.targetLearned,
    ...result.concessions.conceptLearned, ...result.concessions.accessGranted, ...result.concessions.relaxedUnlocks,
  ];
  for (const fact of facts) {
    const key = fact.type === 'RelaxedUnlock' ? fact.id : fact.type === 'AccessGranted' ? fact.requestId :
      fact.type === 'ConceptLearned' ? fact.conceptId : fact.targetId;
    await client.query(
      `INSERT INTO learning_concessions (project_id, fact_type, fact_key, fact) VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (project_id, fact_type, fact_key) DO NOTHING`, [projectId, fact.type, key, JSON.stringify(fact)],
    );
  }
}

/** The orientation a direct check meets on its target and revision, before the check is counted. Pretest answers and L1 checks meet none. */
export async function orientationMetByCheck(client: Queryable, input: { projectId: string; exerciseId: string; targetId: string; targetRevision: string; level: number; now: Date }): Promise<{ kind: 'direct' | 'inferred' | 'unverified'; status: PretestOrientation['status'] | null; orientationId: string | null } | null> {
  if (input.level < 2) return null;
  const pretest = await client.query(
    `SELECT 1 FROM exercise_administrations a JOIN assessment_runs r ON r.id = a.assessment_run_id WHERE a.id = $1 AND r.kind = 'pretest'`, [input.exerciseId]);
  if (pretest.rowCount) return null;
  const orientations = await readPretestOrientations(client, input.projectId, input.now);
  const covers = (orientation: PretestOrientation) => orientation.targetRevisions.some(({ targetId, revision }) => targetId === input.targetId && revision === input.targetRevision)
    || orientation.supportResponses.some(({ targetId, targetRevision }) => targetId === input.targetId && targetRevision === input.targetRevision);
  const direct = orientations.find((orientation) => orientation.origin === 'direct' && covers(orientation) && orientation.status !== 'unassessed');
  if (direct) return { kind: 'direct', status: direct.status, orientationId: direct.id };
  const inferred = orientations.find((orientation) => orientation.origin === 'inferred' && covers(orientation));
  if (inferred) return { kind: 'inferred', status: inferred.status, orientationId: inferred.id };
  const unassessed = orientations.find((orientation) => orientation.origin === 'direct' && orientation.status === 'unassessed' && covers(orientation));
  return { kind: 'unverified', status: unassessed ? 'unassessed' : null, orientationId: unassessed?.id ?? null };
}

/** Keeps the pairing of a direct check with the orientation it met: a pedagogical fact for Iterazione, independent of telemetry. */
export async function recordOrientationComparison(client: Queryable, input: { projectId: string; evidenceId: string; targetId: string; targetRevision: string; level: number; verdict: string; now: Date },
  met: NonNullable<Awaited<ReturnType<typeof orientationMetByCheck>>>): Promise<void> {
  await client.query(
    `INSERT INTO orientation_comparisons (evidence_id, project_id, target_id, target_revision, level, kind, orientation_status, orientation_id, observed_verdict, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) ON CONFLICT (evidence_id) DO NOTHING`,
    [input.evidenceId, input.projectId, input.targetId, input.targetRevision, input.level, met.kind, met.status, met.orientationId, input.verdict, input.now]);
}
