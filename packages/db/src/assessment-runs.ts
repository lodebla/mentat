import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { decideExplainAgain, pretestBaseTarget, pretestProbeTarget, pretestQuestionLimit, selectPretestConcept, type PretestOrientation, type RoadmapStructure } from '@mentat/engine';
import { appendProjectEvent, completedReceipt, runCommand, storeCommand, type CommandOutcome, type CommandScope } from './assessment';
import { administerExerciseInTransaction } from './exercise-administration';
import { calculateProjectLearning, readEvidenceValidity, readEvidenceValidityEvents, readPretestOrientations, readProjectEvidence } from './learning-progress';
import { studyTrialConflict } from './practice-anchor';
import { practiceConflict } from './practice-visibility';

type Queryable = Pool | PoolClient;
type JsonObject = Record<string, unknown>;

export const explainAgainLabel = 'Spiegami di nuovo questo';

type RunKind = 'pretest' | 'test_out';
interface RunRow {
  id: string; project_id: string; kind: RunKind; concept_id: string | null; status: 'running' | 'concluded';
  started_at: Date; concluded_at: Date | null; conclusion_reason: 'exhausted' | 'limit' | 'stopped' | null;
  proposal: { conceptId: string; reason: string } | null; selected_concept_id: string | null; selected_at: Date | null;
  /** A pretest's maximum of answers, fixed when it starts (`pretestQuestionLimit`): a finished run keeps its own. Null for a test-out. */
  question_limit: number | null;
}
interface RunAdministration {
  id: string; target_id: string; target_revision: string; level: 1 | 2 | 3;
  evaluation_status: 'awaiting_answer' | 'pending' | 'evaluated' | 'error'; answered: boolean; outcome: string | null;
  evidence_id: string | null; after_clarification: boolean | null;
  follow_up: boolean;
}
interface ApprovedRoadmap extends RoadmapStructure {
  readonly concepts: readonly (RoadmapStructure['concepts'][number] & { readonly title: string })[];
  readonly targets: readonly (RoadmapStructure['targets'][number] & { readonly statement: string })[];
}

async function approvedRoadmap(client: Queryable, projectId: string): Promise<{ version: number; proposal: ApprovedRoadmap } | null> {
  const roadmap = await client.query<{ version: number; proposal: ApprovedRoadmap }>(
    `SELECT version, proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId],
  );
  return roadmap.rows[0] ?? null;
}

async function latestRun(client: Queryable, projectId: string, kind: RunKind): Promise<RunRow | null> {
  const run = await client.query<RunRow>(
    'SELECT * FROM assessment_runs WHERE project_id = $1 AND kind = $2 ORDER BY ordinal DESC LIMIT 1', [projectId, kind],
  );
  return run.rows[0] ?? null;
}

async function runAdministrations(client: Queryable, runId: string): Promise<RunAdministration[]> {
  const rows = await client.query<RunAdministration>(
    `SELECT a.id, a.target_id, a.target_revision, (a.item->>'level')::int AS level, a.evaluation_status, a.answer IS NOT NULL AS answered,
            COALESCE(a.selection_decision->>'pretestFollowUp' = 'true', false) AS follow_up,
            e.outcome, e.id AS evidence_id, e.after_clarification
     FROM exercise_administrations a LEFT JOIN exercise_evidences e ON e.exercise_id = a.id
     WHERE a.assessment_run_id = $1
     ORDER BY (SELECT min(p.seq) FROM project_events p WHERE p.project_id = a.project_id AND p.event_type = 'exercise_administered' AND p.refs->>'exerciseId' = a.id::text), a.id`, [runId],
  );
  return rows.rows;
}

/** Targets whose preparation for this run is still pending or ended without an item. */
async function runPreparations(client: Queryable, runId: string): Promise<{ target_id: string; status: string; work_id: string }[]> {
  const rows = await client.query<{ target_id: string; status: string; work_id: string }>(
    `SELECT target_id, status, work_id FROM exercise_preparations WHERE administration_request->>'assessmentRunId' = $1`, [runId],
  );
  return rows.rows;
}

function sortedTargets(roadmap: ApprovedRoadmap, conceptId: string): ApprovedRoadmap['targets'][number][] {
  return roadmap.targets.filter((target) => target.conceptId === conceptId).sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

interface ProbeProgress {
  asked: Set<string>;
  passed: string[];
  followUp: ApprovedRoadmap['targets'][number] | null;
}

function nextTarget(run: RunRow, roadmap: ApprovedRoadmap, { asked, passed, followUp }: ProbeProgress): ApprovedRoadmap['targets'][number] | null {
  if (run.kind === 'test_out') return sortedTargets(roadmap, run.concept_id!).find((target) => !asked.has(target.id)) ?? null;
  if (followUp && !asked.has(followUp.id)) return followUp;
  const askedConcepts = new Set(roadmap.targets.filter((target) => asked.has(target.id)).map(({ conceptId }) => conceptId));
  const oriented = roadmap.concepts.filter((concept) => !pretestProbeTarget(roadmap, concept.id) || askedConcepts.has(concept.id)).map(({ id }) => id);
  const conceptId = selectPretestConcept(roadmap, oriented, passed);
  return conceptId ? pretestProbeTarget(roadmap, conceptId) : null;
}

async function readRunProgress(client: Queryable, run: RunRow, roadmap: ApprovedRoadmap) {
  const administrations = await runAdministrations(client, run.id);
  const preparations = await runPreparations(client, run.id);
  const open = administrations.find((entry) => entry.evaluation_status === 'awaiting_answer' || entry.evaluation_status === 'pending') ?? null;
  const preparing = preparations.find((entry) => entry.status === 'pending') ?? null;
  const asked = [...administrations.map(({ target_id }) => target_id),
    ...preparations.filter((entry) => entry.status !== 'pending' && entry.status !== 'admitted').map(({ target_id }) => target_id)];
  if (preparing) asked.push(preparing.target_id);
  const answered = administrations.filter(({ answered }) => answered).length;
  const progress: ProbeProgress = { asked: new Set(asked), passed: [], followUp: null };
  if (run.kind === 'pretest' && administrations.length) {
    const targets = new Map(roadmap.targets.map((target) => [target.id, target]));
    const validity = await readEvidenceValidity(client, run.project_id);
    for (const entry of administrations) {
      const target = targets.get(entry.target_id);
      if (!target || entry.follow_up) continue;
      if (entry.after_clarification || target.revision !== String(entry.target_revision) || !entry.evidence_id
        || (validity.get(entry.evidence_id) ?? 'active') !== 'active') continue;
      if (entry.outcome === 'pass') progress.passed.push(target.id);
      else if (entry.outcome === 'partial' || entry.outcome === 'fail') progress.followUp = pretestBaseTarget(roadmap.targets, target);
    }
  }
  return { administrations, open, preparing, answered, ...progress };
}

/** Per-target labels: a direct answer on the target wins, then the node's direct or inferred orientation. */
function targetClassifications(roadmap: ApprovedRoadmap, orientations: readonly PretestOrientation[]): Record<string, PretestOrientation['status']> {
  const result: Record<string, PretestOrientation['status']> = {};
  for (const target of roadmap.targets) {
    const forConcept = orientations.filter((orientation) => orientation.conceptId === target.conceptId);
    const direct = forConcept.find((orientation) => orientation.origin === 'direct');
    const answers = direct?.supportResponses.filter((response) => response.targetId === target.id && response.targetRevision === target.revision) ?? [];
    const inferred = forConcept.find((orientation) => orientation.origin === 'inferred'
      && orientation.targetRevisions.some((ref) => ref.targetId === target.id && ref.revision === target.revision));
    if (answers.some(({ verdict }) => verdict === 'partial' || verdict === 'fail')) result[target.id] = 'needs_check';
    else if (answers.some(({ verdict }) => verdict === 'pass')) result[target.id] = 'verified_l2';
    else if (inferred) result[target.id] = 'presumed_known';
    else if (direct) result[target.id] = 'unassessed';
  }
  return result;
}

/**
 * «Spiegami di nuovo questo» before the next trial the code chose, with no trial open (callers ask only then): the engine decides on the
 * project's valid evidence of the target and level as of `now`. A pretest asks at level 2 and counts its own probes; a test-out asks at the
 * required level and, as every other flow, ignores pretest answers.
 */
async function explainAgainOffer(client: Queryable, projectId: string, kind: RunKind, target: { id: string; revision: string; requiredLevel: 1 | 2 | 3 }, now: Date) {
  const level = kind === 'pretest' ? 2 : target.requiredLevel;
  const decision = decideExplainAgain({
    targetId: target.id, targetRevision: target.revision, level, now, source: 'code_selected', trialOpen: false, pretest: kind === 'pretest',
    evidence: await readProjectEvidence(client, projectId), validityEvents: await readEvidenceValidityEvents(client, projectId),
  });
  return decision.offer ? { label: explainAgainLabel, targetId: target.id, targetRevision: target.revision, level } : null;
}
async function proposeNode(client: Queryable, projectId: string, roadmap: ApprovedRoadmap, orientations: readonly PretestOrientation[]): Promise<{ conceptId: string; reason: string } | null> {
  const learning = await calculateProjectLearning(client, projectId, new Date());
  const titles = new Map(roadmap.concepts.map((concept) => [concept.id, concept.title]));
  const candidates = roadmap.concepts.map(({ id }) => id).filter((conceptId) => {
    const availability = learning?.projections.availability.find((entry) => entry.conceptId === conceptId);
    const progress = learning?.projections.concepts.find((entry) => entry.conceptId === conceptId)?.progress;
    return availability && availability.availability !== 'locked' && progress !== 'learned';
  });
  const status = (conceptId: string) => orientations.find((orientation) => orientation.conceptId === conceptId && orientation.origin === 'direct')?.status
    ?? orientations.find((orientation) => orientation.conceptId === conceptId)?.status;
  const needsCheck = candidates.find((conceptId) => status(conceptId) === 'needs_check');
  if (needsCheck) {
    const missed = orientations.find((entry) => entry.conceptId === needsCheck && entry.origin === 'direct')!.supportResponses
      .find(({ verdict }) => verdict === 'partial' || verdict === 'fail')!;
    const gap = roadmap.targets.find((target) => target.id === missed.targetId)!;
    return { conceptId: needsCheck, reason: `Riparti da questo obiettivo: «${gap.statement}».` };
  }
  const unverified = candidates.find((conceptId) => status(conceptId) !== 'verified_l2' && status(conceptId) !== 'presumed_known');
  if (unverified) return { conceptId: unverified, reason: `«${titles.get(unverified)}» è disponibile e il pretest non lo ha verificato: è il primo passo utile.` };
  const first = candidates[0];
  return first ? { conceptId: first, reason: `Il pretest ha orientato i nodi disponibili; «${titles.get(first)}» è il primo da consolidare.` } : null;
}

export async function readPretestView(client: Queryable, projectId: string, now: Date): Promise<JsonObject | null> {
  const offer = await client.query<{ offered_at: Date; choice: 'start' | 'skip' | null; chosen_at: Date | null }>(
    'SELECT offered_at, choice, chosen_at FROM project_pretest_offers WHERE project_id = $1', [projectId],
  );
  const offered = offer.rows[0];
  const roadmap = await approvedRoadmap(client, projectId);
  if (!offered || !roadmap) return null;
  const run = await latestRun(client, projectId, 'pretest');
  const orientations = await readPretestOrientations(client, projectId, now);
  const limit = pretestQuestionLimit(roadmap.proposal);
  const base = {
    // The real maximum of short questions on this roadmap.
    offer: { message: limit === 1 ? 'Vuoi orientarti con un pretest? È una sola domanda breve. Puoi fermarti quando vuoi.'
      : `Vuoi orientarti con un pretest? Sono al massimo ${limit} domande brevi. Se serve, una seconda domanda verifica le basi. Puoi fermarti quando vuoi.`,
      actions: ['Inizia', 'Salta, scelgo io'], at: offered.offered_at.toISOString() },
    choice: offered.choice, limit,
    classifications: targetClassifications(roadmap.proposal, orientations), orientations,
  };
  if (!run) return { ...base, status: offered.choice === 'skip' ? 'skipped' : 'offered', runId: null, answered: 0, currentExerciseId: null,
    currentTargetId: null, preparing: false, conclusionReason: null, proposal: null, selectedConceptId: null, explainAgain: null };
  const progress = await readRunProgress(client, run, roadmap.proposal);
  const last = run.status === 'running' ? progress.administrations.at(-1) ?? null : null;
  // A pretest that ends by itself (a wrong foundation, no node left, the limit) keeps its last question: the learner still reads its outcome.
  const shown = last ?? (run.conclusion_reason !== 'stopped' ? progress.administrations.at(-1) ?? null : null);
  const upcoming = run.status === 'running' && !progress.open && !progress.preparing ? nextTarget(run, roadmap.proposal, progress) : null;
  // A run counts against the limit it started with, never one computed again on a later roadmap.
  return { ...base, limit: run.question_limit ?? limit, status: run.status, runId: run.id, answered: progress.answered,
    currentExerciseId: shown?.id ?? null, currentTargetId: progress.preparing?.target_id ?? last?.target_id ?? null, preparing: Boolean(progress.preparing),
    conclusionReason: run.conclusion_reason, proposal: run.proposal, selectedConceptId: run.selected_concept_id,
    explainAgain: upcoming ? await explainAgainOffer(client, projectId, 'pretest', upcoming, now) : null };
}

export async function readTestOutView(client: Queryable, projectId: string, now: Date): Promise<JsonObject | null> {
  const run = await latestRun(client, projectId, 'test_out');
  const roadmap = await approvedRoadmap(client, projectId);
  if (!run || !roadmap) return null;
  const progress = await readRunProgress(client, run, roadmap.proposal);
  const upcoming = run.status === 'running' && !progress.open && !progress.preparing ? nextTarget(run, roadmap.proposal, progress) : null;
  const last = run.conclusion_reason === 'stopped' ? null : progress.administrations.at(-1);
  // LEARNQA: a target shows the trial on its current revision only; a result after a clarification or contested is shown as excluded.
  const validity = await readEvidenceValidity(client, projectId);
  return {
    runId: run.id, conceptId: run.concept_id, status: run.status, conclusionReason: run.conclusion_reason,
    currentExerciseId: last?.id ?? null, preparing: Boolean(progress.preparing),
    targets: sortedTargets(roadmap.proposal, run.concept_id!).map((target) => {
      const administration = progress.administrations.filter(({ target_id, target_revision }) => target_id === target.id && String(target_revision) === target.revision).at(-1);
      const excluded = administration?.evidence_id && (administration.after_clarification || (validity.get(administration.evidence_id) ?? 'active') !== 'active');
      return { targetId: target.id, targetRevision: target.revision, requiredLevel: target.requiredLevel,
        exerciseId: administration?.id ?? null, outcome: excluded ? 'excluded' : administration?.outcome ?? null };
    }),
    explainAgain: upcoming ? await explainAgainOffer(client, projectId, 'test_out', upcoming, now) : null,
  };
}

async function appendRunEvent(client: Queryable, projectId: string, type: string, now: Date, causedBy: string | null, refs: Record<string, string>): Promise<number> {
  const data = type.startsWith('test_out') ? await readTestOutView(client, projectId, now) : await readPretestView(client, projectId, now);
  const event = await appendProjectEvent(client, { projectId, type, now, causedBy, refs, data: data ?? {} });
  return event.seq;
}

/** Called once, in the approval transaction: the single automatic pretest offer of the project. */
export async function offerPretestInTransaction(client: Queryable, projectId: string, now: Date, causedBy: string): Promise<void> {
  const inserted = await client.query('INSERT INTO project_pretest_offers (project_id, offered_at) VALUES ($1, $2) ON CONFLICT DO NOTHING', [projectId, now]);
  if (inserted.rowCount) await appendRunEvent(client, projectId, 'pretest_offered', now, causedBy, { projectId });
}

async function conclude(client: Queryable, run: RunRow, reason: 'exhausted' | 'limit' | 'stopped', now: Date, causedBy: string | null): Promise<number> {
  const roadmap = await approvedRoadmap(client, run.project_id);
  const proposal = run.kind === 'pretest' && roadmap ? await proposeNode(client, run.project_id, roadmap.proposal, await readPretestOrientations(client, run.project_id, now)) : null;
  await client.query(`UPDATE assessment_runs SET status = 'concluded', concluded_at = $2, conclusion_reason = $3, proposal = $4::jsonb WHERE id = $1`,
    [run.id, now, reason, proposal ? JSON.stringify(proposal) : null]);
  return appendRunEvent(client, run.project_id, run.kind === 'pretest' ? 'pretest_concluded' : 'test_out_concluded', now, causedBy, { projectId: run.project_id, runId: run.id });
}

/**
 * Ask the next question of a running run, or conclude it when nothing is left (or the pretest limit is reached).
 * A fresh run stops before a third trial that deserves «Spiegami di nuovo questo»: the offer is shown with no trial open,
 * and the learner's next request (ignoring it) administers the trial.
 */
async function advance(scope: CommandScope, run: RunRow, eventType: string, stopAtOffer = false): Promise<CommandOutcome> {
  const roadmap = await approvedRoadmap(scope.client, scope.projectId);
  if (!roadmap) return { kind: 'conflict', conflictType: 'roadmap_not_approved', factId: scope.projectId, message: 'Approva la roadmap prima.' };
  const progress = await readRunProgress(scope.client, run, roadmap.proposal);
  if (progress.open || progress.preparing) {
    return { kind: 'conflict', conflictType: 'assessment_question_open', factId: progress.open?.id ?? progress.preparing!.work_id, message: 'Rispondi alla domanda aperta prima di proseguire.' };
  }
  // The limit ends a pretest only while concepts remain to ask: asking every concept is an exhausted run.
  const atLimit = run.kind === 'pretest' && progress.answered >= (run.question_limit ?? 0);
  for (;;) {
    const next = nextTarget(run, roadmap.proposal, progress);
    const target = atLimit ? null : next;
    if (!target) {
      const reason = next ? 'limit' : 'exhausted';
      const seq = await conclude(scope.client, run, reason, scope.now, scope.commandId);
      const receipt = completedReceipt(scope, { projectId: scope.projectId, runId: run.id }, seq);
      await storeCommand(scope, receipt, seq, null);
      return { kind: 'completed', receipt, queueWorkId: null };
    }
    if (stopAtOffer && await explainAgainOffer(scope.client, scope.projectId, run.kind, target, scope.now)) {
      const seq = await appendRunEvent(scope.client, scope.projectId, eventType, scope.now, scope.commandId, { projectId: scope.projectId, runId: run.id });
      const receipt = completedReceipt(scope, { projectId: scope.projectId, runId: run.id }, seq);
      await storeCommand(scope, receipt, seq, null);
      return { kind: 'completed', receipt, queueWorkId: null };
    }
    const outcome = await administerExerciseInTransaction(scope, {
      accountId: scope.accountId, projectId: scope.projectId, commandId: scope.commandId, targetId: target.id, now: scope.now,
      level: run.kind === 'pretest' ? 2 : target.requiredLevel, testOut: run.kind === 'test_out', sessionId: null, assessmentRunId: run.id,
      ...(target.id === progress.followUp?.id ? { pretestFollowUp: true } : {}),
    }, false);
    if (outcome.kind === 'conflict' && outcome.conflictType === 'exercise_unavailable') { progress.asked.add(target.id); continue; }
    if (outcome.kind !== 'completed' && outcome.kind !== 'accepted') return outcome;
    const seq = await appendRunEvent(scope.client, scope.projectId, eventType, scope.now, scope.commandId, { projectId: scope.projectId, runId: run.id });
    const receipt = { ...outcome.receipt, seq, refs: { ...(outcome.receipt.refs as Record<string, string>), runId: run.id } };
    await storeCommand(scope, receipt, seq, outcome.queueWorkId);
    return { ...outcome, receipt };
  }
}

async function runningRun(client: PoolClient, projectId: string): Promise<RunRow | null> {
  const run = await client.query<RunRow>(`SELECT * FROM assessment_runs WHERE project_id = $1 AND status = 'running' FOR UPDATE`, [projectId]);
  return run.rows[0] ?? null;
}

async function createRun(scope: CommandScope, kind: RunKind, conceptId: string | null, questionLimit: number | null): Promise<RunRow> {
  const run = await scope.client.query<RunRow>(
    `INSERT INTO assessment_runs (id, project_id, kind, concept_id, status, started_at, question_limit) VALUES ($1, $2, $3, $4, 'running', $5, $6) RETURNING *`,
    [randomUUID(), scope.projectId, kind, conceptId, scope.now, questionLimit],
  );
  return run.rows[0]!;
}

async function runStartConflict({ client, projectId }: CommandScope, kind: RunKind) {
  const active = await client.query<{ id: string }>("SELECT id FROM learning_sessions WHERE project_id = $1 AND kind = 'study' AND status = 'active'", [projectId]);
  const sessionId = active.rows[0]?.id ?? null;
  // Outside a chat the pretest has its own short questions: it never waits for a single test-out being prepared.
  if (!sessionId && kind === 'pretest') return;
  const trial = await studyTrialConflict(client, projectId, sessionId);
  return trial?.refusal ?? (sessionId ? practiceConflict(client, sessionId, false) : undefined);
}

export async function choosePretest(pool: Pool, input: { accountId: string; projectId: string; commandId: string; choice: 'start' | 'skip' | 'next'; now: Date }): Promise<CommandOutcome> {
  return runCommand(pool, { ...input, commandType: 'choose_pretest', payload: { choice: input.choice } }, async (scope) => {
    const offer = await scope.client.query<{ choice: string | null }>('SELECT choice FROM project_pretest_offers WHERE project_id = $1 FOR UPDATE', [input.projectId]);
    if (!offer.rows[0]) return { kind: 'conflict', conflictType: 'pretest_not_offered', factId: input.projectId, message: 'Il pretest è disponibile dopo l’approvazione della roadmap.' };
    const running = await runningRun(scope.client, input.projectId);
    if (input.choice === 'skip') {
      if (offer.rows[0].choice !== null || running) return { kind: 'conflict', conflictType: 'pretest_already_chosen', factId: input.projectId, message: 'La proposta iniziale del pretest ha già una scelta.' };
      await scope.client.query(`UPDATE project_pretest_offers SET choice = 'skip', chosen_at = $2 WHERE project_id = $1`, [input.projectId, input.now]);
      const seq = await appendRunEvent(scope.client, input.projectId, 'pretest_skipped', input.now, input.commandId, { projectId: input.projectId });
      const receipt = completedReceipt(input, { projectId: input.projectId }, seq);
      await storeCommand(scope, receipt, seq, null);
      return { kind: 'completed', receipt, queueWorkId: null };
    }
    if (input.choice === 'next') {
      if (running?.kind !== 'pretest') return { kind: 'conflict', conflictType: 'pretest_not_running', factId: input.projectId, message: 'Nessun pretest in corso.' };
      return advance(scope, running, 'pretest_question_requested');
    }
    if (running) return { kind: 'conflict', conflictType: 'assessment_running', factId: running.id, message: 'Concludi prima la verifica in corso.' };
    const blocked = await runStartConflict(scope, 'pretest');
    if (blocked) return blocked;
    if (offer.rows[0].choice === null) await scope.client.query(`UPDATE project_pretest_offers SET choice = 'start', chosen_at = $2 WHERE project_id = $1`, [input.projectId, input.now]);
    const roadmap = await approvedRoadmap(scope.client, input.projectId);
    return advance(scope, await createRun(scope, 'pretest', null, roadmap ? pretestQuestionLimit(roadmap.proposal) : 0), 'pretest_started', true);
  });
}

export async function stopPretest(pool: Pool, input: { accountId: string; projectId: string; commandId: string; now: Date }): Promise<CommandOutcome> {
  return runCommand(pool, { ...input, commandType: 'stop_pretest', payload: {} }, async (scope) => {
    const running = await runningRun(scope.client, input.projectId);
    if (running?.kind !== 'pretest') return { kind: 'conflict', conflictType: 'pretest_not_running', factId: input.projectId, message: 'Nessun pretest in corso.' };
    const seq = await conclude(scope.client, running, 'stopped', input.now, input.commandId);
    const receipt = completedReceipt(input, { projectId: input.projectId, runId: running.id }, seq);
    await storeCommand(scope, receipt, seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}

/** Explicit test-out of one node: real Esercizi trials at each target's requiredLevel, without a learning session. */
export async function requestTestOut(pool: Pool, input: { accountId: string; projectId: string; commandId: string; conceptId: string; next?: boolean; now: Date }): Promise<CommandOutcome> {
  return runCommand(pool, { ...input, commandType: 'request_test_out', payload: { conceptId: input.conceptId, ...(input.next ? { next: true } : {}) } }, async (scope) => {
    const roadmap = await approvedRoadmap(scope.client, input.projectId);
    if (!roadmap || sortedTargets(roadmap.proposal, input.conceptId).length === 0) {
      return { kind: 'conflict', conflictType: 'target_unavailable', factId: input.projectId, message: 'Scegli un nodo della roadmap approvata con almeno un obiettivo.' };
    }
    const running = await runningRun(scope.client, input.projectId);
    if (input.next) {
      if (running?.kind !== 'test_out' || running.concept_id !== input.conceptId) return { kind: 'conflict', conflictType: 'test_out_not_running', factId: input.projectId, message: 'Nessun test-out in corso su questo nodo.' };
      return advance(scope, running, 'test_out_question_requested');
    }
    if (running) return { kind: 'conflict', conflictType: 'assessment_running', factId: running.id, message: 'Concludi prima la verifica in corso.' };
    const blocked = await runStartConflict(scope, 'test_out');
    if (blocked) return blocked;
    return advance(scope, await createRun(scope, 'test_out', input.conceptId, null), 'test_out_started', true);
  });
}

/**
 * Once the run's question is settled (evaluated, failed, or its preparation ended without a trial): conclude the run when no question is
 * left (or the pretest limit is reached). When the run goes on and its next trial deserves «Spiegami di nuovo questo», the offer is
 * recorded as a fact before that trial is administered.
 */
async function settleAssessmentRun(client: PoolClient, run: RunRow | undefined, now: Date): Promise<void> {
  if (!run) return;
  const roadmap = await approvedRoadmap(client, run.project_id);
  if (!roadmap) return;
  const progress = await readRunProgress(client, run, roadmap.proposal);
  if (progress.open || progress.preparing) return;
  const upcoming = nextTarget(run, roadmap.proposal, progress);
  if (!upcoming || (run.kind === 'pretest' && progress.answered >= (run.question_limit ?? 0))) {
    await conclude(client, run, upcoming ? 'limit' : 'exhausted', now, null);
  } else if (await explainAgainOffer(client, run.project_id, run.kind, upcoming, now)) {
    await appendRunEvent(client, run.project_id, run.kind === 'pretest' ? 'pretest_explain_again_offered' : 'test_out_explain_again_offered', now, null,
      { projectId: run.project_id, runId: run.id });
  }
}

/** After an evaluation of a run's question commits or fails. */
export async function settleAssessmentRunAfterEvaluation(client: PoolClient, exerciseId: string, now: Date): Promise<void> {
  const found = await client.query<RunRow>(
    `SELECT r.* FROM assessment_runs r JOIN exercise_administrations a ON a.assessment_run_id = r.id WHERE a.id = $1 AND r.status = 'running' FOR UPDATE OF r`, [exerciseId],
  );
  await settleAssessmentRun(client, found.rows[0], now);
}

/** After the preparation a run's question waited for ended without administering it (no item, or a refused selection). */
export async function settleAssessmentRunAfterPreparation(client: PoolClient, runId: string, now: Date): Promise<void> {
  const found = await client.query<RunRow>(`SELECT * FROM assessment_runs WHERE id = $1 AND status = 'running' FOR UPDATE`, [runId]);
  await settleAssessmentRun(client, found.rows[0], now);
}

/** A preparation continuation administers only while its run is still running. */
export async function assessmentRunIsRunning(client: Queryable, runId: string): Promise<boolean> {
  const run = await client.query(`SELECT 1 FROM assessment_runs WHERE id = $1 AND status = 'running'`, [runId]);
  return run.rowCount === 1;
}

/** The learner's effective choice after a pretest: recorded on the first node opened after the conclusion. */
export async function recordAssessmentNodeChoice(client: Queryable, projectId: string, conceptId: string, now: Date): Promise<void> {
  await client.query(
    `UPDATE assessment_runs SET selected_concept_id = $2, selected_at = $3
     WHERE id = (SELECT id FROM assessment_runs WHERE project_id = $1 AND kind = 'pretest' ORDER BY ordinal DESC LIMIT 1)
       AND status = 'concluded' AND selected_concept_id IS NULL`, [projectId, conceptId, now],
  );
}
