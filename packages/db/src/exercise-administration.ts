import { randomInt, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { EXERCISE_REQUEST_MESSAGE, type PracticeAnchor } from '@mentat/contract';
import { calculateEloPrediction, learnerClaimVerified, recordSelection, recordSelectionBlock, selectProductiveExercise, studyExerciseLevel, type Evidence, type ExerciseItem, type SelectionHelp } from '@mentat/engine';
import { appendProjectEvent, buildExerciseView, completedReceipt, runCommand, storeCommand, type CommandOutcome, type CommandScope } from './assessment';
import { sampleQuestion } from './self-assessment';
import { abandonedTrial } from './abandoned-trial';
import { readCurrentEloState } from './elo-state';
import { calculateProjectLearning, readEvidenceValidityEvents, readPretestVerifiedTargets, readProjectEvidence, readTargetMemory } from './learning-progress';
import { blockedPreparations, lastPreparationStopped, requestExercisePreparation } from './exercise-preparations';
import { readCoveredTargetIds } from './target-coverage';
import { checkPracticeAnchor } from './practice-anchor';
import { practiceConflict } from './practice-visibility';
import { chatTrialsBooked, exerciseLeftBehind, ownWords, readTakenMessages } from './tutor-conversation';

function shuffled<T>(values: readonly T[]): T[] {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [result[i], result[j]] = [result[j]!, result[i]!];
  }
  return result;
}

function shuffleItem(item: ExerciseItem): ExerciseItem {
  if (item.type === 'multiple_choice' || item.type === 'true_false') return { ...item, options: shuffled(item.options) };
  if (item.type === 'matching') return { ...item, leftItems: shuffled(item.leftItems), rightOptions: shuffled(item.rightOptions) };
  if (item.type === 'completion') return { ...item, spaces: item.spaces.map((space) => space.options ? { ...space, options: shuffled(space.options) } : space) };
  return item;
}

interface AdministrationInput {
  accountId: string; projectId: string; commandId: string; targetId: string; now: Date; testOut?: boolean;
  /**
   * The level a flow of its own chose: a pretest question, a planned review item, the continuation of a preparation (the level it was
   * prepared at). A study exercise has none: the code chooses it with `studyExerciseLevel`. A test-out is always at the required level.
   */
  level?: 1 | 2 | 3;
  /** Pretest or test-out run that owns this administration; never a learning session. */
  assessmentRunId?: string;
  pretestFollowUp?: true;
  /** What the Tutor's `exercise` action quoted from the learner; the code checks the quote, the Tutor's word is not a signal. */
  learnerRequest?: { kind: 'more_challenge' | 'consolidate' | 'less_load'; quote: string };
  /** The next planned item of a review session (V03): a ready item of the planned revision that fits the time left, never a preparation to wait for. */
  review?: { maxDurationSeconds: number; targetRevision: string };
  /**
   * TAUGHT: the learner says they already know the target, so a study exercise starts on it even if nothing covered it. `true`: the
   * learner's own command (the side panel's «Lo so già»); a quote: an assertion in the last learner message this turn takes.
   */
  alreadyKnown?: true | { quote: string };
  /** Accepted claim carried through preparation without persisting a second copy of the message. */
  claimOrigin?: 'panel' | 'tutor';
  /**
   * No learner caused this request: the Tutor's `exercise` in a turn that answers no learner's message (its return after an outcome).
   * Automatic work that failed or was held stops it, as it stops automatic requests; absent, it stops only what a learner's request started
   * (`requestExercisePreparation`).
   */
  unattended?: true;
  study?: PracticeAnchor;
}

/** The project's last exercise, as the selection reads it: Exercises never administers its item twice in a row. */
export async function readLastExercise(client: CommandScope['client'] | Pool, projectId: string): Promise<{ itemId: string; sequence: number } | null> {
  const previous = await client.query<{ item: ExerciseItem; seq: number | null }>(
    `SELECT a.item, (SELECT e.seq FROM project_events e WHERE e.project_id = a.project_id AND e.event_type = 'exercise_administered' AND e.refs->>'exerciseId' = a.id::text ORDER BY e.seq LIMIT 1) AS seq
     FROM exercise_administrations a WHERE a.project_id = $1 ORDER BY 2 DESC NULLS LAST, a.shown_at DESC LIMIT 1`, [projectId],
  );
  return previous.rows[0] ? { itemId: previous.rows[0].item.itemId, sequence: Number(previous.rows[0].seq ?? 0) } : null;
}

/** The level the next study exercise of each target of the approved roadmap is asked at, as `administerExercise` chooses it. */
export async function readStudyLevels(client: Pool | PoolClient, projectId: string, now: Date): Promise<Record<string, 1 | 2 | 3>> {
  const roadmap = await client.query<{ proposal: { targets: { id: string; revision: string; conceptId: string; requiredLevel: 1 | 2 | 3 }[] } }>(
    `SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId],
  );
  const targets = roadmap.rows[0]?.proposal.targets ?? [];
  if (targets.length === 0) return {};
  const evidence = await readProjectEvidence(client, projectId);
  const validityEvents = await readEvidenceValidityEvents(client, projectId);
  const verified = await readPretestVerifiedTargets(client, projectId, now);
  return Object.fromEntries(targets.map((target) => [target.id,
    studyExerciseLevel({ targetId: target.id, targetRevision: target.revision, requiredLevel: target.requiredLevel, evidence, validityEvents, now, pretestVerified: verified.has(target.id) })]));
}

type ContinuationIntent = Pick<AdministrationInput, 'assessmentRunId' | 'testOut' | 'learnerRequest'> & { sessionId: string | null };

function sameContinuation(a: ContinuationIntent, b: ContinuationIntent): boolean {
  return a.sessionId === b.sessionId && a.assessmentRunId === b.assessmentRunId && (a.testOut === true) === (b.testOut === true)
    && a.learnerRequest?.kind === b.learnerRequest?.kind && a.learnerRequest?.quote === b.learnerRequest?.quote;
}

export async function administerExercise(pool: Pool, input: AdministrationInput): Promise<CommandOutcome> {
  if (input.study && input.testOut) return { kind: 'invalid_request', message: 'A test-out is not a study trial.' };
  const payload = { targetId: input.targetId, ...(input.level === undefined ? {} : { level: input.level }), ...(input.testOut ? { testOut: true } : {}), ...(input.alreadyKnown === true ? { alreadyKnown: true } : {}),
    ...(input.study ? { study: input.study } : {}) };
  return runCommand(pool, { ...input, commandType: 'administer_exercise', payload }, async (scope) => {
    const activeTurn = await scope.client.query<{ id: string }>("SELECT id FROM tutor_turns WHERE project_id = $1 AND status IN ('accepted', 'running') LIMIT 1", [input.projectId]);
    if (activeTurn.rows[0]) return { kind: 'conflict', conflictType: 'tutor_turn_active', factId: activeTurn.rows[0].id, message: 'Wait for the tutor turn to finish before starting an exercise.' };
    if (input.study) {
      const anchored = await checkPracticeAnchor(scope.client, { accountId: input.accountId, projectId: input.projectId, targetId: input.targetId, anchor: input.study });
      if ('refusal' in anchored) return anchored.refusal;
      return administerExerciseInTransaction(scope, { ...input, sessionId: input.study.sessionId });
    }
    // The run can still be preparing a question or waiting between trials.
    if (input.testOut) {
      const run = await scope.client.query<{ id: string }>("SELECT id FROM assessment_runs WHERE project_id = $1 AND status = 'running'", [input.projectId]);
      if (run.rows[0]) return { kind: 'conflict', conflictType: 'assessment_running', factId: run.rows[0].id, message: 'Concludi prima la verifica in corso.' };
    }
    // A test-out has no session: an open sessionless trial is the one to answer, never to hide behind a second one.
    const openTrial = input.testOut
      ? await scope.client.query<{ id: string }>(`SELECT id FROM exercise_administrations a WHERE a.project_id = $1 AND a.session_id IS NULL AND a.evaluation_status IN ('awaiting_answer', 'pending') AND NOT ${abandonedTrial('a')} ORDER BY a.shown_at DESC, a.id DESC LIMIT 1`, [input.projectId])
      : null;
    if (openTrial?.rows[0]) return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: openTrial.rows[0].id, message: 'Answer the open trial before starting another.' };
    return administerExerciseInTransaction(scope, input);
  });
}

/**
 * `preparationCompleted`: the continuation of a preparation, which delivers what was admitted when it was asked for (the gate is not asked
 * again). `afterOutcome`: the decision an evaluated outcome takes for the next exercise (D28), which a failed or held preparation does not block.
 */
interface DecisionInput extends AdministrationInput { conceptId?: string; sessionId?: string | null; tutorTurnId?: string; preparationCompleted?: boolean; afterOutcome?: boolean }

/**
 * The explanations and artifacts the Tutor gave on the node of the target after each of its evidence, in any session. Only these count as help:
 * leaving, suspending or resuming a session says nothing about the learner's need.
 */
async function readHelpSinceEvidence(client: Pool | PoolClient, projectId: string, target: { id: string; revision: string; conceptId: string }, evidence: readonly Evidence[]): Promise<SelectionHelp[]> {
  const given = await client.query<{ seq: number; action: 'explain' | 'artifact'; at: Date | null }>(
    `SELECT e.seq, e.action, ev.occurred_at AS at FROM tutor_study_entries e
     JOIN learning_sessions s ON s.id = e.session_id
     LEFT JOIN project_events ev ON ev.project_id = e.project_id AND ev.seq = e.seq
     WHERE e.project_id = $1
       AND e.author = 'tutor' AND e.action IN ('explain', 'artifact') AND e.delivery_status = 'delivered' AND NOT e.interrupted
       AND CASE
         WHEN e.worked_example IS NOT NULL THEN (
           -- /example can itself be the source of another /example. Follow the point, not the chat section.
           WITH RECURSIVE source AS (
             SELECT id, rephrase_of, question_node_id, teach_back, node_id FROM tutor_entries WHERE id = e.rephrase_of
             UNION ALL
             SELECT p.id, p.rephrase_of, p.question_node_id, p.teach_back, p.node_id
               FROM tutor_entries p JOIN source ON p.id = source.rephrase_of
           )
           SELECT CASE WHEN teach_back->>'role' = 'socratic' THEN teach_back->>'conceptId'
                       ELSE COALESCE(question_node_id, node_id, s.node_id) END FROM source WHERE rephrase_of IS NULL
         )
         WHEN e.teach_back IS NULL THEN COALESCE(e.node_id, s.node_id)
         WHEN e.teach_back->>'role' = 'socratic' THEN e.teach_back->>'conceptId'
       END = $2
     ORDER BY e.seq`, [projectId, target.conceptId],
  );
  const help: SelectionHelp[] = [];
  for (const fact of evidence) {
    if (fact.targetId !== target.id || fact.targetRevision !== target.revision) continue;
    const after = given.rows.find((row) => fact.sequence > 0 ? Number(row.seq) > fact.sequence : row.at !== null && row.at.getTime() > Date.parse(fact.answeredAt));
    if (after) help.push({ targetId: target.id, kind: after.action, afterEvidenceId: fact.id });
  }
  return help;
}

/** Only what the learner wrote after the last exercise can carry a request to change difficulty: button labels are not claims. */
async function learnerMessagesSince(client: Pool | PoolClient, projectId: string, lastExercise: { sequence: number } | null) {
  const rows = await client.query<{ seq: number; text: string }>("SELECT seq, text FROM tutor_entries WHERE project_id = $1 AND author = 'learner' AND NOT from_notebook AND delivery_status = 'delivered' AND rephrase_of IS NULL AND teach_back IS NULL AND seq > $2 AND text <> $3 ORDER BY seq", [projectId, lastExercise?.sequence ?? 0, EXERCISE_REQUEST_MESSAGE]);
  return rows.rows.map((row) => ({ role: 'learner' as const, content: row.text, sequence: Number(row.seq) }));
}

/** TAUGHT: the learner says they already know the target: their own command, or their words as the Tutor quoted them. */
async function learnerClaimHolds(client: Pool | PoolClient, input: Pick<DecisionInput, 'sessionId' | 'tutorTurnId' | 'alreadyKnown'>, lastExercise: { sequence: number } | null): Promise<boolean> {
  if (input.alreadyKnown === undefined) return false;
  if (input.alreadyKnown === true) return true;
  if (!input.sessionId || !input.tutorTurnId) return false;
  const messages = ownWords(await readTakenMessages(client, input.sessionId, input.tutorTurnId));
  return learnerClaimVerified(input.alreadyKnown.quote, messages, lastExercise);
}

/** Reads only: target, session, level and the engine's selection for this request. */
async function decideAdministration(client: Pool | PoolClient, input: Omit<DecisionInput, 'accountId' | 'commandId'>) {
    const roadmap = await client.query<{ version: number; proposal: { targets: { id: string; revision: string; conceptId: string; statement: string; requiredLevel: 1 | 2 | 3 }[] } }>(
      `SELECT version, proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [input.projectId],
    );
    const target = roadmap.rows[0]?.proposal.targets.find((entry) => entry.id === input.targetId && (!input.conceptId || entry.conceptId === input.conceptId));
    if (!target) return { conflict: { kind: 'conflict', conflictType: 'target_unavailable', factId: input.projectId, message: 'An approved target is required.' } satisfies CommandOutcome };
    // A review administers the revision its plan named: a target revised since the start leaves the item undone.
    if (input.review && target.revision !== input.review.targetRevision) {
      return { conflict: { kind: 'conflict', conflictType: 'target_revision_changed', factId: input.projectId, message: 'The planned revision of this target is no longer current.' } satisfies CommandOutcome };
    }
    const session = await client.query<{ id: string; kind: 'study' | 'review' }>("SELECT id, kind FROM learning_sessions WHERE project_id = $1 AND status = 'active'", [input.projectId]);
    const sessionId = input.testOut ? null : input.sessionId === undefined ? session.rows[0]?.id ?? null : input.sessionId;
    const singleTestOut = input.testOut && !input.assessmentRunId && !input.preparationCompleted;
    const studyChat = singleTestOut && session.rows[0]?.kind === 'study' ? session.rows[0].id : sessionId;
    let booked: string[] = [];
    // A review session serves only its plan: any other administration waits for a study session.
    if (studyChat && !input.review) {
      const kind = studyChat === session.rows[0]?.id ? session.rows[0].kind : (await client.query<{ kind: string }>('SELECT kind FROM learning_sessions WHERE id = $1', [studyChat])).rows[0]?.kind;
      if (kind === 'review') {
        return { conflict: { kind: 'conflict', conflictType: 'review_in_progress', factId: studyChat, message: 'Il ripasso propone solo gli esercizi del suo piano: riprendi una sessione di studio per altri esercizi.' } satisfies CommandOutcome };
      }
      if (kind === 'study' && !input.assessmentRunId) {
        const open = await client.query<{ id: string }>(
          `SELECT a.id FROM exercise_administrations a WHERE a.project_id = $2 AND (a.session_id = $1 OR (a.session_id IS NULL AND NOT ${abandonedTrial('a')}))
           AND (a.evaluation_status IN ('awaiting_answer', 'pending') OR (a.evaluation_status = 'evaluated' AND a.difficulty_status = 'pending'))
           AND NOT ${exerciseLeftBehind('a')} LIMIT 1`, [studyChat, input.projectId]);
        if (open.rows[0]) return { conflict: { kind: 'conflict', conflictType: 'exercise_answer_required', factId: open.rows[0].id, message: 'Concludi la prova in corso prima di iniziarne un’altra.' } satisfies CommandOutcome };
        if (!input.preparationCompleted) {
          const practice = await practiceConflict(client, studyChat, !!input.study);
          if (practice) return { conflict: practice };
        }
      }
    }
    if (singleTestOut || (studyChat && !input.review && !input.assessmentRunId && !input.preparationCompleted)) {
      const trials = await chatTrialsBooked(client, input.projectId, studyChat);
      const elsewhere = trials.find((trial) => trial.targetId !== target.id);
      if (elsewhere) return { conflict: bookingConflict(elsewhere.workId) };
      booked = trials.map((trial) => trial.workId);
    }
    const evidence = await readProjectEvidence(client, input.projectId);
    const validityEvents = await readEvidenceValidityEvents(client, input.projectId);
    // The code chooses the level of a study exercise (side panel, offer, the Tutor's action): one step above the highest valid pass.
    const level = input.testOut ? target.requiredLevel
      : input.level ?? studyExerciseLevel({ targetId: target.id, targetRevision: target.revision, requiredLevel: target.requiredLevel, evidence, validityEvents, now: input.now,
        pretestVerified: (await readPretestVerifiedTargets(client, input.projectId, input.now)).has(target.id) });
    // Practice material, like a retired item, can explain past evidence but must never be selected.
    const poolItems = await client.query<{ final_item: ExerciseItem; retired: boolean; probe: boolean }>(
      `SELECT p.final_item, x.work_id IS NULL OR EXISTS (SELECT 1 FROM exercise_item_retirements r WHERE r.project_id = p.project_id AND r.item_id = p.item_id) AS retired, p.purpose = 'pretest_probe' AS probe
       FROM exercise_preparations p LEFT JOIN assessment_pool x ON x.work_id = p.work_id
       WHERE p.project_id = $1 AND p.status = 'admitted' AND p.final_item IS NOT NULL`, [input.projectId],
    );
    const lastExercise = await readLastExercise(client, input.projectId);
    // TAUGHT, one gate for every origin of a study exercise (side panel, the Tutor's action): its target is covered (explained by the
    // Tutor, passed, verified in the pretest), or the learner says they already know it. Pretest, test-out and review are not gated.
    const study = !input.testOut && input.assessmentRunId === undefined && !input.review && !input.preparationCompleted;
    const needsClaim = study && !(await readCoveredTargetIds(client, input.projectId, input.now)).has(target.id);
    if (needsClaim && !await learnerClaimHolds(client, input, lastExercise)) {
      return { conflict: { kind: 'conflict', conflictType: 'target_not_covered', factId: input.projectId, message: 'Prima la spiegazione: questo obiettivo non è ancora stato spiegato.' } satisfies CommandOutcome };
    }
    const seen = await client.query<{ item_id: string }>('SELECT DISTINCT item->>\'itemId\' AS item_id FROM exercise_administrations WHERE project_id = $1', [input.projectId]);
    const learnerMessages = input.learnerRequest ? await learnerMessagesSince(client, input.projectId, lastExercise) : [];
    const ratingState = await readCurrentEloState(client, { projectId: input.projectId, targetId: target.id, targetRevision: target.revision, level });
    const memory = await readTargetMemory(client, input.projectId, target.id, target.revision);
    const learning = await calculateProjectLearning(client, input.projectId, input.now);
    const progress = learning?.projections.targets.find((entry) => entry.targetId === target.id);
    const reviewDue = memory?.status === 'scheduled' && Date.parse(memory.dueAt) <= input.now.getTime();
    // A pretest question (a run that is not a test-out) is a probe, starting easy; it may wait for its preparation, unlike a review. A failed
    // or held probe preparation blocks only within its run: an explicit restart prepares the probe again.
    const pretest = input.assessmentRunId !== undefined && !input.testOut;
    const probe = pretest ? { runId: input.assessmentRunId! } : undefined;
    const targetNeedsEvidence = !progress || progress.progress !== 'learned' || progress.needsVerification || reviewDue;
    const blocked = await blockedPreparations(client, { projectId: input.projectId, targetId: target.id, targetRevision: target.revision, level, ...(probe ? { probe } : {}) }, !input.unattended);
    // Only an ordinary study exercise, asked for now or after its preparation, may ask the last question again for its missing points.
    const completion = !input.testOut && input.assessmentRunId === undefined && !input.review;
    const decision = selectProductiveExercise({ targetId: target.id, targetRevision: target.revision, level, source: input.review ? 'review' : input.conceptId ? 'tutor_study' : 'code_selected', now: input.now,
      ...(input.review ? { maxDurationSeconds: input.review.maxDurationSeconds } : {}), ...(pretest ? { pretest } : {}), ...(completion ? { completion } : {}),
      items: poolItems.rows.map(({ final_item, retired, probe }) => ({ item: retired ? { ...final_item, status: 'retired' as const } : final_item, poolItemVersion: String(final_item.version), ...(probe ? { probe } : {}) })), evidence, validityEvents, learnerMessages, learnerRequest: input.learnerRequest ?? null,
      lastExercise, seenItemIds: seen.rows.map((row) => row.item_id), helpSinceEvidence: await readHelpSinceEvidence(client, input.projectId, target, evidence), memory, eloRating: ratingState?.rating ?? null,
      targetNeedsEvidence, blockedPreparations: input.afterOutcome ? { ...blocked, interactive: false } : blocked });
    const claimOrigin = needsClaim ? input.alreadyKnown === true ? 'panel' : 'tutor' : input.claimOrigin;
    return { roadmapVersion: roadmap.rows[0]!.version, target, sessionId, level, ratingState, decision, probe, targetNeedsEvidence, claimOrigin, booked };
}

function bookingConflict(workId: string): Extract<CommandOutcome, { kind: 'conflict' }> {
  return { kind: 'conflict', conflictType: 'exercise_preparation_in_progress', factId: workId, message: 'Sto già preparando una prova per questa chat.' };
}

type Decided = Extract<Awaited<ReturnType<typeof decideAdministration>>, { decision: unknown }>;

async function bookingNotJoined(client: PoolClient, input: AdministrationInput, decided: Decided): Promise<Extract<CommandOutcome, { kind: 'conflict' }> | undefined> {
  const { booked, decision, target, level, roadmapVersion } = decided;
  if (booked.length === 0) return undefined;
  const joined = decision.status === 'preparation_required' && decision.preparation
    ? await requestExercisePreparation(client, { ...input, target, level, roadmapVersion, priority: decision.preparation.priority, difficultyBand: decision.preparation.difficultyBand, dryRun: true })
    : null;
  const other = booked.find((workId) => workId !== joined);
  return other ? bookingConflict(other) : undefined;
}

/**
 * D28: after an evaluated outcome the code wants the next study exercise of its target as the side panel would ask for it now (the same gate,
 * level and selection). When no item is ready at that level and the last preparation of it ended in `hold` or failed, the outcome
 * requests it once, past that preparation: each outcome is worth one automatic attempt, if the target still needs evidence. The attempt
 * only adds an item to the pool: it is background work (the pool's slot, the stop of a target under review at request and at admission,
 * E18), which a learner asking for that exercise takes over as interactive; an administration conflict of the moment (a review session
 * running) does not concern it. Automatic work that failed is not retried on its own, so a failure of this attempt asks nothing more until
 * the next outcome (the Tutor's return after it stops there too); it never stops a learner's request, which starts one interactive
 * preparation of its own. Caller holds the project lock (the evaluation's commit). Returns the new preparation, if any.
 */
export async function requestPreparationAfterOutcome(client: PoolClient, input: { accountId: string; projectId: string; targetId: string; now: Date }): Promise<string | null> {
  // Most outcomes meet no stopped preparation of their target: the selection is not run for them.
  const stopped = await client.query("SELECT 1 FROM exercise_preparations WHERE project_id = $1 AND target_id = $2 AND purpose = 'study' AND status IN ('hold', 'failed') LIMIT 1",
    [input.projectId, input.targetId]);
  if (!stopped.rowCount) return null;
  const decided = await decideAdministration(client, { projectId: input.projectId, targetId: input.targetId, sessionId: null, now: input.now, afterOutcome: true });
  if (decided.conflict || !decided.targetNeedsEvidence) return null;
  const { target, level, roadmapVersion } = decided;
  const decision = decided.decision;
  if (decision.status !== 'preparation_required') return null;
  if (!await lastPreparationStopped(client, { projectId: input.projectId, targetId: target.id, targetRevision: target.revision, level })) return null;
  const workId = await requestExercisePreparation(client, { accountId: input.accountId, projectId: input.projectId, commandId: randomUUID(), now: input.now, target, level, roadmapVersion,
    priority: 'background', difficultyBand: decision.preparation.difficultyBand, afterOutcome: true });
  if (!workId) return null;
  await appendProjectEvent(client, { projectId: input.projectId, type: 'exercise_preparation_requested', now: input.now, causedBy: null, refs: { workId },
    data: { workId, targetId: target.id, level, status: 'pending' } });
  return workId;
}

/**
 * Reads only: whether a review would serve this planned item now, within `maxDurationSeconds`, as `administerExerciseInTransaction` decides
 * it (a review never waits for a preparation). What «Prossimo ripasso» will present is read with it (FIXV05).
 */
export async function reviewItemServable(client: Pool | PoolClient, input: Omit<AdministrationInput, 'accountId' | 'commandId' | 'review'> & { sessionId: string; maxDurationSeconds: number; targetRevision: string }): Promise<boolean> {
  const { maxDurationSeconds, targetRevision, ...request } = input;
  const decided = await decideAdministration(client, { ...request, review: { maxDurationSeconds, targetRevision } });
  return !decided.conflict && decided.decision.status === 'selected';
}

/**
 * Whether the continuation held by a pending preparation belongs to another intent than `input`: `free` (no continuation, or the same intent),
 * `take_over` (the run that held it was stopped: its continuation is dead and is replaced), `refused` (a flow that still waits for it).
 * The commit asks it under the lock; the probe asks it first, so a Tutor action that would be refused is told so before it is accepted.
 */
async function preparationHeldForAnotherIntent(client: CommandScope['client'], workId: string, input: ContinuationIntent, lock: boolean): Promise<'free' | 'take_over' | 'refused'> {
  const holder = await client.query<{ administration_request: ContinuationIntent | null }>(`SELECT administration_request FROM exercise_preparations WHERE work_id=$1${lock ? ' FOR UPDATE' : ''}`, [workId]);
  const held = holder.rows[0]?.administration_request;
  if (!held || sameContinuation(held, input)) return 'free';
  const heldRunId = held.assessmentRunId ?? null;
  const dead = heldRunId !== null && (await client.query("SELECT 1 FROM assessment_runs WHERE id=$1 AND status='running'", [heldRunId])).rowCount === 0;
  return dead ? 'take_over' : 'refused';
}

async function nextQuestion(client: PoolClient, projectId: string) {
  const { rows } = await client.query<{ prior: number | null }>(
    `SELECT CASE WHEN p.score_predictions THEN (
       SELECT count(*)::int FROM exercise_administrations a
       WHERE a.project_id = p.id AND a.selection_decision ? 'selfAssessment' AND (a.assessment_run_id IS NULL OR a.test_out)
     ) END AS prior FROM projects p WHERE p.id = $1`, [projectId]);
  const { prior } = rows[0]!;
  return prior === null ? 'difficulty' : sampleQuestion(prior);
}

/**
 * Caller holds the project lock. The Tutor passes storeReceipt=false to preserve its accepted receipt.
 * `tutorTurnId`: the Tutor turn whose `exercise` action started this administration; its outcome or failure starts the next Tutor turn.
 * `causedBy` null: no learner command caused it.
 */
export async function administerExerciseInTransaction(scope: CommandScope, input: AdministrationInput & { conceptId?: string; sessionId?: string | null; preparationCompleted?: boolean; tutorTurnId?: string; causedBy?: string | null }, storeReceipt = true): Promise<CommandOutcome> {
    const causedBy = input.causedBy === undefined ? input.commandId : input.causedBy;
    const decided = await decideAdministration(scope.client, input);
    if (decided.conflict) return decided.conflict;
    const booking = await bookingNotJoined(scope.client, input, decided);
    if (booking) return booking;
    const { roadmapVersion, target, sessionId, level, ratingState, decision, probe, claimOrigin } = decided;
    // A review never waits for a preparation: without a ready item that fits, the planned item is left undone.
    if (input.review && decision.status !== 'selected') {
      return { kind: 'conflict', conflictType: 'exercise_unavailable', factId: input.projectId, message: 'Nessun esercizio pronto entra nel tempo rimasto del ripasso.' };
    }
    let preparationWorkId: string | null = null;
    if (decision.status !== 'blocked' && decision.preparation && !input.preparationCompleted) {
      preparationWorkId = await requestExercisePreparation(scope.client, { ...input, target, level, roadmapVersion, priority: decision.preparation.priority, difficultyBand: decision.preparation.difficultyBand, ...(probe ? { probe } : {}) });
      if (preparationWorkId) {
        // The shared preparation keeps one continuation. Another running flow already owns it with another intent (an ordinary request, a
        // test-out, a learner's quoted request, another assessment run): accepting here would never deliver what this flow asked for.
        // A stopped run's continuation is dead and is replaced.
        let takeOver = false;
        if (decision.status === 'preparation_required') {
          const held = await preparationHeldForAnotherIntent(scope.client, preparationWorkId, { ...input, sessionId }, true);
          if (held === 'refused') return { kind: 'conflict', conflictType: 'exercise_preparation_in_progress', factId: preparationWorkId, message: 'Lo stesso esercizio è già in preparazione per un’altra richiesta: riprova quando sarà pronto.' };
          takeOver = held === 'take_over';
        }
        const event = await appendProjectEvent(scope.client, { projectId: input.projectId, sessionId, type: 'exercise_preparation_requested', now: input.now, causedBy, refs: { workId: preparationWorkId }, data: { workId: preparationWorkId, targetId: target.id, level, status: 'pending' } });
        if (decision.status === 'preparation_required') {
          await scope.client.query(`UPDATE exercise_preparations SET administration_request=${takeOver ? '$2::jsonb' : 'COALESCE(administration_request,$2::jsonb)'} WHERE work_id=$1`, [preparationWorkId, JSON.stringify({ accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, targetId: target.id, level, sessionId, ...(input.assessmentRunId ? { assessmentRunId: input.assessmentRunId } : {}),
            // A test-out stays one when the worker administers the prepared item: the reading counts its pass as demonstrated knowledge.
            ...(input.testOut ? { testOut: true } : {}),
            ...(claimOrigin ? { claimOrigin } : {}),
            pretestFollowUp: input.pretestFollowUp,
            // The quoted request travels with the continuation: the worker selects again when the item is ready, and the code checks the quote again then.
            ...(input.learnerRequest ? { learnerRequest: input.learnerRequest } : {}),
            ...(input.tutorTurnId ? { tutorTurnId: input.tutorTurnId, conceptId: input.conceptId, causedBy } : {}) })]);
          const receipt = { status: 'accepted', commandId: input.commandId, projectId: input.projectId, workId: preparationWorkId, refs: { workId: preparationWorkId }, seq: event.seq, acceptedAt: input.now.toISOString() };
          if (storeReceipt) await storeCommand(scope, receipt, event.seq, preparationWorkId);
          return { kind: 'accepted', receipt, queueWorkId: preparationWorkId };
        }
      }
    }
    // The continuation of a preparation selects again; a block it meets is a decision of its own, kept as the Tutor's probe keeps it.
    if (decision.status === 'blocked' && input.preparationCompleted && input.tutorTurnId && sessionId) await storeSelectionBlock(scope.client, { projectId: input.projectId, sessionId, tutorTurnId: input.tutorTurnId, now: input.now }, target, level, decision, false);
    if (decision.status !== 'selected') {
      return { kind: 'conflict', conflictType: 'exercise_unavailable', factId: input.projectId, message: decision.status === 'blocked' && decision.reason === 'no_new_item'
        ? 'Nessun nuovo esercizio: il target ha già le evidenze richieste a questo livello. Si passa ad altro.'
        : 'Verifica non disponibile. Prepara un nuovo esercizio oppure continua con la chat.' };
    }
    const item = shuffleItem(decision.candidate);
    const exerciseId = randomUUID();
    const completes = decision.completes ?? null;
    // Asked right after the solution was shown, the missing points are no fresh measure: no score to predict, no rating to update.
    const selfAssessment = probe || completes ? 'difficulty' : await nextQuestion(scope.client, input.projectId);
    const prediction = completes ? null : calculateEloPrediction({ predictionId: randomUUID(), predictedAt: input.now.toISOString(), item,
      difficultyBand: item.difficultyBand === 'hard' ? 'difficult' : item.difficultyBand, ...(ratingState ? { ratingState } : {}) });
    await scope.client.query(
      `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, snapshot_id, shown_at, selection_decision, elo_prediction, session_id, target_statement, assessment_run_id, tutor_turn_id, test_out, completes)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16::jsonb)`,
      [exerciseId, input.accountId, input.projectId, JSON.stringify(item), target.id, target.revision, item.snapshotId ?? null, input.now, JSON.stringify({ ...recordSelection(decision), selfAssessment, claimOrigin, pretestFollowUp: input.pretestFollowUp }), prediction && JSON.stringify(prediction), sessionId, target.statement, input.assessmentRunId ?? null, input.tutorTurnId ?? null, input.testOut === true, completes && JSON.stringify(completes)],
    );
    const view = await buildExerciseView(scope.client, exerciseId);
    if (!view) throw new Error('Administration disappeared');
    const event = await appendProjectEvent(scope.client, { projectId: input.projectId, sessionId, type: 'exercise_administered', now: input.now, causedBy, refs: { exerciseId }, data: view });
    const receipt = completedReceipt(input, { exerciseId }, event.seq);
    if (storeReceipt) await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
}

type BlockedDecision = Extract<Awaited<ReturnType<typeof decideAdministration>>['decision'], { status: 'blocked' }>;

/**
 * Keeps the decision of a block as a fact of its own (no administration holds it), once per turn and reason. Caller holds the project lock:
 * an erase that ran before the lock was taken has already changed what the decision was computed from, one that comes after redacts the row.
 * With `requireCurrentTurn` the row is kept only if the Tutor turn that asked is still the one the project waits for.
 */
async function storeSelectionBlock(client: CommandScope['client'], input: { projectId: string; sessionId: string; tutorTurnId?: string | undefined; now: Date }, target: { id: string; revision: string }, level: 1 | 2 | 3, decision: BlockedDecision, requireCurrentTurn: boolean): Promise<void> {
  if (requireCurrentTurn && input.tutorTurnId) {
    const current = await client.query(
      `SELECT 1 FROM tutor_turns t JOIN projects p ON p.id = t.project_id JOIN learning_sessions s ON s.id = t.session_id
       WHERE t.id = $1 AND t.status IN ('accepted', 'running') AND p.activation_version = t.activation_version AND s.status = 'active'`, [input.tutorTurnId]);
    if (!current.rowCount) return;
  }
  await client.query(
    `INSERT INTO exercise_selection_blocks (id, project_id, session_id, tutor_turn_id, target_id, target_revision, level, reason, decision, decided_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10) ON CONFLICT (tutor_turn_id, target_id, target_revision, level, reason) WHERE tutor_turn_id IS NOT NULL DO NOTHING`,
    [randomUUID(), input.projectId, input.sessionId, input.tutorTurnId ?? null, target.id, target.revision, level, decision.reason, JSON.stringify(recordSelectionBlock(decision)), input.now],
  );
}

/**
 * Whether an `exercise` action on this target and level would administer an item (now or after the interactive preparation it
 * starts). Runs the real selection: no item, work or event is left behind. A block is the one thing it keeps, as the decision it took
 * (`exercise_selection_blocks`): the refused exercise has no administration to hold it. The decision is computed and kept under the lock
 * of the project, the one an erase takes, and only while the Tutor turn that asked is still current.
 */
export async function probeExerciseAdministration(pool: Pool, input: Omit<AdministrationInput, 'commandId'> & { conceptId: string; sessionId: string; tutorTurnId?: string }): Promise<{ available: true } | { available: false; reason: string }> {
  const client = await pool.connect();
  try {
    // Most probes end without a block and write nothing: they read without a lock. A block is decided again under the lock, which is what it keeps.
    const first = await probeDecision(client, input);
    if (!first.blocked) return first.outcome;
    await client.query('BEGIN');
    try {
      await client.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [input.projectId]);
      const locked = await probeDecision(client, input);
      if (locked.blocked) await storeSelectionBlock(client, input, locked.blocked.target, locked.blocked.level, locked.blocked.decision, true);
      await client.query('COMMIT');
      return locked.outcome;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

async function probeDecision(client: CommandScope['client'], input: Omit<AdministrationInput, 'commandId'> & { conceptId: string; sessionId: string }): Promise<{ outcome: { available: true } | { available: false; reason: string }; blocked?: { decision: BlockedDecision; target: { id: string; revision: string }; level: 1 | 2 | 3 } }> {
  const commandId = randomUUID();
  const decided = await decideAdministration(client, input);
  if (decided.conflict) return { outcome: { available: false, reason: decided.conflict.conflictType } };
  if (await bookingNotJoined(client, { ...input, commandId }, decided)) return { outcome: { available: false, reason: 'exercise_preparation_in_progress' } };
  const { decision, target, level, roadmapVersion } = decided;
  if (decision.status === 'selected') return { outcome: { available: true } };
  if (decision.status === 'preparation_required' && decision.preparation) {
    const workId = await requestExercisePreparation(client, { ...input, commandId, target, level, roadmapVersion, priority: decision.preparation.priority, difficultyBand: decision.preparation.difficultyBand, dryRun: true });
    // A preparation already held for another intent would refuse this action at the commit: the Tutor hears it now and may choose another one.
    if (workId && workId !== 'dry-run' && await preparationHeldForAnotherIntent(client, workId, input, false) === 'refused') return { outcome: { available: false, reason: 'exercise_preparation_in_progress' } };
    if (workId) return { outcome: { available: true } };
  }
  if (decision.status === 'blocked') return { outcome: { available: false, reason: decision.reason }, blocked: { decision, target, level } };
  return { outcome: { available: false, reason: 'verification_unavailable' } };
}
