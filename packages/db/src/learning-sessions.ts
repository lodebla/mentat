import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { EndSessionRequest, NextNodeRequest } from '@mentat/contract';
import { atSubmission } from './self-assessment';
import {
  appendProjectEvent,
  buildExerciseView,
  completedReceipt,
  runCommand,
  storeCommand,
  lockAdministration,
  recordExerciseAnswer,
  type CommandOutcome,
} from './assessment';
import { calculateProjectLearning, isArchivedNode, persistProjectLearning, readPretestOrientations } from './learning-progress';
import { recordAssessmentNodeChoice } from './assessment-runs';
import { closePreparationSession, exerciseLeftBehind, moveChatToNode, readOpenQuestions, resumeTutorSession } from './tutor-conversation';
import { accountPlanDay } from './review-plan';

type Queryable = Pool | PoolClient;
type JsonObject = Record<string, unknown>;

interface LearningSessionRow {
  id: string;
  node_id: string;
  status: 'active' | 'suspended';
  kind: 'study' | 'review';
  activation_version: number;
  started_at: Date;
  activated_at: Date;
  suspended_at: Date | null;
}

/**
 * Locks the project's active session for a switch and finds its unanswered exercise: the session is left only once that exercise is
 * answered, or through the explicit «Non lo so» on that very exercise (`dontKnowExerciseId`).
 */
export async function lockActiveSessionForSwitch(
  client: PoolClient,
  projectId: string,
  dontKnowExerciseId: string | undefined,
  purpose: 'switch' | 'end' = 'switch',
): Promise<{ readonly conflict: CommandOutcome } | { readonly previous: { readonly id: string; readonly kind: 'study' | 'review'; readonly node_id: string } | null; readonly openExerciseId: string | null }> {
  const active = await client.query<{ id: string; kind: 'study' | 'review'; node_id: string }>(
    `SELECT id, kind, node_id FROM learning_sessions WHERE project_id = $1 AND status = 'active' FOR UPDATE`,
    [projectId],
  );
  const previous = active.rows[0] ?? null;
  if (!previous) return { previous: null, openExerciseId: null };
  const unanswered = await client.query<{ id: string }>(
    `SELECT id FROM exercise_administrations
     WHERE session_id = $1 AND evaluation_status = 'awaiting_answer'
     ORDER BY shown_at, id LIMIT 1`,
    [previous.id],
  );
  const open = unanswered.rows[0];
  if (open && dontKnowExerciseId !== open.id) {
    return {
      conflict: {
        kind: 'conflict',
        conflictType: 'exercise_answer_required',
        factId: open.id,
        message: purpose === 'end'
          ? 'Answer the open exercise or choose “Non lo so” before ending the session.'
          : 'Answer the open exercise or choose “Non lo so” before changing nodes.',
      },
    };
  }
  return { previous, openExerciseId: open?.id ?? null };
}

/**
 * «Rispondo “Non lo so” e cambio»: that explicit choice is the only thing recorded for the open exercise, in the same transaction as the
 * switch, and its evaluation does not delay the change.
 */
export async function answerDontKnowForSwitch(
  client: PoolClient,
  input: { readonly openExerciseId: string; readonly projectId: string; readonly accountId: string; readonly commandId: string; readonly now: Date },
): Promise<{ readonly conflict: CommandOutcome } | { readonly workId: string | null }> {
  const exercise = await lockAdministration(client, input.openExerciseId, input.projectId, input.accountId);
  if (!exercise || exercise.answer) {
    return { conflict: { kind: 'conflict', conflictType: 'exercise_answer_required', factId: input.openExerciseId, message: 'The open exercise changed: reopen the window and choose again.' } };
  }
  const round = await client.query<{ id: string }>(`SELECT id FROM exercise_clarifications WHERE exercise_id = $1 AND status IN ('pending', 'running')`, [input.openExerciseId]);
  if (round.rows[0]) {
    return { conflict: { kind: 'conflict', conflictType: 'clarification_in_progress', factId: round.rows[0].id, message: 'A clarification of this exercise is still being answered.' } };
  }
  // The answer belongs to the session left, the change to the session reached: they carry different causes, or erasing one would
  // take the facts of the other along (the cause is how an erasure finds the facts of a command). It is shaped like a command id
  // (version 7) because the event envelope accepts only those as `causedBy`: a facts history with another shape is refused (V03).
  const answerCause = createHash('sha256').update(`dont-know:${input.commandId}`).digest('hex').replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-7$3-8$4-$5');
  return { workId: (await recordExerciseAnswer(client, { exercise, projectId: input.projectId, accountId: input.accountId, commandId: answerCause, answer: { kind: 'dont_know' }, report: atSubmission(true, undefined, exercise.selection_decision?.selfAssessment)!, now: input.now })).workId };
}

/** Suspends the session being left; its continuity summary is requested once. */
export async function suspendLearningSession(client: PoolClient, sessionId: string, projectId: string, now: Date): Promise<void> {
  await client.query(
    `UPDATE learning_sessions SET status = 'suspended', suspended_at = $2
     WHERE id = $1 AND status = 'active'`,
    [sessionId, now],
  );
  await client.query("UPDATE waiting_practices SET status='discarded',closed_at=$2 WHERE session_id=$1 AND status='open'", [sessionId,now]);
  await client.query(
    'INSERT INTO continuity_summary_requests (session_id, project_id, requested_at) VALUES ($1, $2, $3) ON CONFLICT (session_id) DO NOTHING',
    [sessionId, projectId, now],
  );
}

/**
 * ONECHAT: whether the study chat an exercise was asked in has moved to another node than its target's since: an item prepared for the
 * node left is not administered in the chat any more (its panel shows the current node only), the request ends like an unavailable one.
 */
export async function chatLeftTargetNode(client: Queryable, input: { projectId: string; sessionId: string; targetId: string; workId: string }): Promise<boolean> {
  // Only a change of node after the request counts: an item asked for on a node (even for a target of another one) is shown there.
  const left = await client.query(
    `SELECT 1 FROM learning_sessions s, project_roadmaps r, jsonb_array_elements(r.proposal->'targets') target
     WHERE s.id = $2 AND s.kind = 'study' AND r.project_id = $1 AND r.status = 'approved' AND target->>'id' = $3
       AND target->>'conceptId' IS DISTINCT FROM s.node_id
       AND EXISTS (SELECT 1 FROM tutor_node_changes c, work_items w WHERE c.session_id = s.id AND w.id = $4 AND c.seq > w.accepted_seq)`,
    [input.projectId, input.sessionId, input.targetId, input.workId]);
  return left.rowCount !== 0;
}

export async function readProjectSessionFocus(client: Queryable, projectId: string): Promise<JsonObject> {
  const project = await client.query<{ activation_version: number }>(
    'SELECT activation_version FROM projects WHERE id = $1',
    [projectId],
  );
  const activationVersion = project.rows[0]?.activation_version;
  if (activationVersion === undefined) throw new Error('The project focus version could not be read.');

  // TUTORPREP: the preparation conversation is no session of the focus: it has no node and is read on its own (`snapshot.preparation`).
  const sessions = await client.query<LearningSessionRow>(
    `SELECT id, node_id, status, kind, activation_version, started_at, activated_at, suspended_at
     FROM learning_sessions WHERE project_id = $1 AND kind <> 'preparation' ORDER BY started_at, id`,
    [projectId],
  );
  const views = [];
  let activeSessionId: string | null = null;
  for (const session of sessions.rows) {
    if (session.status === 'active') activeSessionId = session.id;
    const administrations = await client.query<{ id: string }>(
      'SELECT id FROM exercise_administrations WHERE session_id = $1 ORDER BY shown_at, id',
      [session.id],
    );
    const activities = [];
    for (const administration of administrations.rows) {
      const view = await buildExerciseView(client, administration.id);
      if (!view) throw new Error('A session activity disappeared while reading its snapshot.');
      activities.push(view);
    }
    // Outcomes concluded on the suspended session do not move the focus: its node shows them as «da vedere» until it is resumed.
    // «After the suspension» follows the order of the facts, not the clock: the suspension is the first fact that left the session
    // after its latest activation, a switch to another session or «Metti in pausa» (`session_ended`, T19). While that fact is being
    // written (this read inside its transaction) nothing is to see yet.
    const suspendedOutcomes = session.status === 'suspended' ? (await client.query<{ id: string }>(
      `WITH suspension AS (
         SELECT min(seq) AS seq FROM project_events
         WHERE project_id = $2 AND ((event_type = 'session_switched' AND refs->>'previousSessionId' = $1::text)
                                 OR (event_type = 'session_ended' AND session_id = $1::uuid))
           AND seq > COALESCE((SELECT max(seq) FROM project_events
                               WHERE project_id = $2 AND event_type = 'session_switched' AND refs->>'sessionId' = $1::text), 0))
       SELECT a.id FROM exercise_administrations a, suspension
       WHERE a.session_id = $1::uuid AND EXISTS (
         SELECT 1 FROM project_events completed
         WHERE completed.project_id = $2 AND completed.event_type = 'exercise_evaluation_completed'
           AND completed.data->>'exerciseId' = a.id::text AND completed.seq > suspension.seq)
       ORDER BY a.shown_at, a.id`,
      [session.id, projectId],
    )).rows.map((row) => row.id) : [];
    const leftOutcomes = session.kind === 'study' ? (await client.query<{ id: string }>(
      // ONECHAT (decision of the orchestrator): an outcome of an exercise its chat left behind, not commented yet, is «da vedere» on that
      // node until the chat comes back there.
      `SELECT a.id FROM exercise_administrations a
       WHERE a.session_id = $1::uuid AND ${exerciseLeftBehind('a')}
         AND EXISTS (SELECT 1 FROM project_events completed WHERE completed.project_id = $2 AND completed.event_type = 'exercise_evaluation_completed'
           AND completed.data->>'exerciseId' = a.id::text)
         AND NOT EXISTS (SELECT 1 FROM tutor_turns t WHERE t.exercise_id = a.id AND t.trigger_key LIKE 'outcome:%' AND t.status = 'completed')
       ORDER BY a.shown_at, a.id`,
      [session.id, projectId],
    )).rows.map((row) => row.id) : [];
    const outcomesToSee = [...new Set([...suspendedOutcomes, ...leftOutcomes])];
    // ONECHAT: the nodes a chat touched, in order: where it started, then every change.
    const changes = await client.query<{ node_id: string; previous_node_id: string }>(
      'SELECT node_id, previous_node_id FROM tutor_node_changes WHERE session_id = $1 ORDER BY seq', [session.id]);
    views.push({
      sessionId: session.id,
      nodeId: session.node_id,
      ...(changes.rows.length ? { nodes: [changes.rows[0]!.previous_node_id, ...changes.rows.map((row) => row.node_id)] } : {}),
      status: session.status,
      kind: session.kind,
      activationVersion: session.activation_version,
      startedAt: session.started_at.toISOString(),
      activatedAt: session.activated_at.toISOString(),
      ...(session.suspended_at ? { suspendedAt: session.suspended_at.toISOString() } : {}),
      ...(outcomesToSee.length > 0 ? { outcomesToSee } : {}),
      activities,
    });
  }

  const learning = await calculateProjectLearning(client, projectId, new Date());
  const orientations = await readPretestOrientations(client, projectId, new Date());
  // A direct observation always prevails over an inference on the same node.
  const pretestClassification = (conceptId: string) => (orientations.find((entry) => entry.conceptId === conceptId && entry.origin === 'direct')
    ?? orientations.find((entry) => entry.conceptId === conceptId))?.status ?? null;
  const availability = learning?.projections.availability.map((item) => ({
    conceptId: item.conceptId, availability: item.availability, isOpen: item.isOpen,
    recommendation: item.recommendation,
    targetCount: learning.projections.concepts.find((concept) => concept.conceptId === item.conceptId)?.scope.targets.length ?? 0,
    learnedTargetCount: learning.projections.targets.filter((target) => target.scope.conceptId === item.conceptId && target.progress === 'learned').length,
    reconfirmTargetIds: learning.projections.targets.filter((target) => target.scope.conceptId === item.conceptId && target.needsVerification).map((target) => target.targetId),
    progress: learning.projections.concepts.find((concept) => concept.conceptId === item.conceptId)?.progress ?? 'unseen',
    prerequisites: item.prerequisites.map((prerequisite) => ({
      conceptId: prerequisite.conceptId, targetCount: prerequisite.targetCount,
      attemptedTargetCount: prerequisite.attemptedTargetCount, learnedTargetCount: prerequisite.learnedTargetCount,
      requiredLearnedTargetCount: prerequisite.requiredLearnedTargetCount, pretestClassification: pretestClassification(prerequisite.conceptId),
    })),
  })) ?? [];
  const access = learning?.concessions.accessGranted.map((grant) => ({
    conceptId: grant.conceptId, mode: grant.mode, requestId: grant.requestId, grantedAt: grant.grantedAt,
    reasons: learning.concessions.relaxedUnlocks.filter((unlock) => unlock.requestId === grant.requestId).map((unlock) => ({
      prerequisiteId: unlock.prerequisiteId, reason: unlock.reason, targetCount: unlock.targetCount,
      attemptedTargetCount: unlock.attemptedTargetCount, learnedTargetCount: unlock.learnedTargetCount,
      requiredLearnedTargetCount: unlock.requiredLearnedTargetCount,
    })),
  })) ?? [];
  return { projectId, activationVersion, activeSessionId, sessions: views, availability, access };
}

export function requestNextNode(
  pool: Pool,
  input: NextNodeRequest & { readonly accountId: string; readonly projectId: string; readonly now: Date },
): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, now, ...payload } = input;
  return runCommand(pool, { accountId, projectId, commandId, commandType: 'next_node', payload, now }, async (scope) => {
    const project = await scope.client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id=$1', [projectId]);
    const currentVersion = project.rows[0]!.activation_version;
    if (currentVersion !== input.expectedActivationVersion) return { kind: 'stale', currentVersion };
    const locked = await lockActiveSessionForSwitch(scope.client, projectId, input.dontKnowExerciseId);
    if ('conflict' in locked) return locked.conflict;
    if (!locked.previous) return { kind: 'invalid_request', message: 'No active learning session.' };
    const sessionId = locked.previous.id;
    const refs = { projectId, sessionId };
    const event = await appendProjectEvent(scope.client, {
      projectId, sessionId, type: 'next_node_requested', now, causedBy: commandId, refs, data: { activationVersion: currentVersion },
    });
    const receipt = completedReceipt(input, refs, event.seq);
    await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}

/**
 * ONECHAT (D13): the Tutor's `open_node` moves the active study chat to another node of the map, inside the commit of its turn (caller holds
 * the project lock; the turn's entry is written and the turn completed). Accepted only on a node the learner could open without
 * confirming: open already, or available (with reservation too), as a recommendation; a node blocked by its prerequisites, an archived
 * one, the chat's own node or an unanswered exercise refuse it, with the reason. `requestId` (a command id, version 7) names the access request.
 */
export async function moveChatByTutor(
  client: PoolClient,
  input: { readonly accountId: string; readonly projectId: string; readonly sessionId: string; readonly turnId: string; readonly nodeId: string; readonly requestId: string; readonly now: Date },
): Promise<{ readonly refused: string } | { readonly activationVersion: number; readonly nodeChangeId: string }> {
  const project = await client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id = $1', [input.projectId]);
  const currentVersion = project.rows[0]!.activation_version;
  if (await isArchivedNode(client, input.projectId, input.nodeId)) return { refused: 'node_archived' };
  const locked = await lockActiveSessionForSwitch(client, input.projectId, undefined);
  if ('conflict' in locked) return { refused: 'exercise_answer_required' };
  const chat = locked.previous;
  if (!chat || chat.id !== input.sessionId || chat.kind !== 'study') return { refused: 'session_not_active' };
  if (chat.node_id === input.nodeId) return { refused: 'session_already_active' };
  const currentLearning = await calculateProjectLearning(client, input.projectId, input.now);
  const alreadyOpen = currentLearning?.concessions.accessGranted.some((grant) => grant.conceptId === input.nodeId);
  const learning = alreadyOpen ? currentLearning : await calculateProjectLearning(client, input.projectId, input.now, { id: input.requestId, conceptId: input.nodeId, kind: 'recommendation' });
  if (learning && !alreadyOpen && !learning.accessRequest?.granted) return { refused: learning.accessRequest?.reason ?? 'access_denied' };
  if (learning) await persistProjectLearning(client, input.projectId, learning);
  await recordAssessmentNodeChoice(client, input.projectId, input.nodeId, input.now);
  const activationVersion = currentVersion + 1;
  // The version first, as for the learner's move: a deferred return the move starts carries the new version.
  await client.query('UPDATE projects SET activation_version = $2 WHERE id = $1', [input.projectId, activationVersion]);
  const nodeChangeId = await moveChatToNode(client, { projectId: input.projectId, sessionId: chat.id, fromNodeId: chat.node_id, toNodeId: input.nodeId, by: 'tutor', turnId: input.turnId, activationVersion, now: input.now });
  return { activationVersion, nodeChangeId };
}

/**
 * «Metti in pausa» (T19): the active session is left on purpose, like a node change with no destination. It is suspended with
 * everything it holds (activities, evaluations still running, queued messages, open questions) and stays resumable with
 * the same identities; the project has no active session afterwards. It records no evidence and no didactic completion: the only fact
 * is `session_ended`, whose data is the closure card. An unanswered exercise holds it, unless the learner chose «Non lo so» on it.
 */
export function endLearningSession(
  pool: Pool,
  input: EndSessionRequest & { readonly accountId: string; readonly projectId: string; readonly now: Date },
): Promise<CommandOutcome> {
  const { accountId, projectId, commandId, now, ...payload } = input;
  return runCommand(pool, { accountId, projectId, commandId, commandType: 'end_session', payload, now }, async (scope) => {
    const project = await scope.client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id = $1', [projectId]);
    const currentVersion = project.rows[0]!.activation_version;
    if (currentVersion !== input.expectedActivationVersion) return { kind: 'stale', currentVersion };
    const active = await scope.client.query<{ id: string; node_id: string }>(
      `SELECT id, node_id FROM learning_sessions WHERE project_id = $1 AND status = 'active' FOR UPDATE`, [projectId]);
    const session = active.rows[0];
    if (!session || session.id !== input.sessionId) {
      return { kind: 'conflict', conflictType: 'session_not_active', factId: input.sessionId, message: 'This session is no longer the active one: it was ended or left.' };
    }
    const locked = await lockActiveSessionForSwitch(scope.client, projectId, input.dontKnowExerciseId, 'end');
    if ('conflict' in locked) return locked.conflict;
    let dontKnowWorkId: string | null = null;
    if (locked.openExerciseId) {
      const answered = await answerDontKnowForSwitch(scope.client, { openExerciseId: locked.openExerciseId, projectId, accountId, commandId, now });
      if ('conflict' in answered) return answered.conflict;
      dontKnowWorkId = answered.workId;
    }
    const nextVersion = currentVersion + 1;
    await suspendLearningSession(scope.client, session.id, projectId, now);
    await scope.client.query('UPDATE projects SET activation_version = $2 WHERE id = $1', [projectId, nextVersion]);
    const closure = await readSessionClosure(scope.client, { accountId, projectId, sessionId: session.id, nodeId: session.node_id, activationVersion: nextVersion, now });
    const refs = { projectId, sessionId: session.id };
    const event = await appendProjectEvent(scope.client, {
      projectId, sessionId: session.id, type: 'session_ended', now, causedBy: commandId, refs, data: closure,
    });
    const receipt = completedReceipt(input, refs, event.seq);
    await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'completed', receipt, queueWorkId: dontKnowWorkId };
  });
}

/**
 * The closure card of a session just ended (read inside its transaction, after the suspension): the targets its activities addressed,
 * with their statement, whether they were learned in this session and whether an evaluation is still running; the Tutor's questions now open; and the
 * project's next planned review: one in today's plan, otherwise the earliest date the memory of a target of the roadmap schedules.
 */
async function readSessionClosure(
  client: PoolClient,
  input: { readonly accountId: string; readonly projectId: string; readonly sessionId: string; readonly nodeId: string; readonly activationVersion: number; readonly now: Date },
): Promise<JsonObject> {
  // «Learned» is what the session did: the target is learned now on evidence from one of its exercises (the concession that granted it).
  // A target learned earlier and only practiced here is addressed, not learned here.
  const addressed = await client.query<{ target_id: string; pending: boolean; learned_here: boolean }>(
    `SELECT a.target_id, bool_or(a.evaluation_status = 'pending') AS pending,
       EXISTS (SELECT 1 FROM learning_concessions c
               JOIN exercise_evidences e ON e.id::text = c.fact->>'evidenceId'
               JOIN exercise_administrations here ON here.id = e.exercise_id
               WHERE c.project_id = $2 AND c.fact->>'type' = 'TargetLearned' AND c.fact->>'targetId' = a.target_id
                 AND here.session_id = $1) AS learned_here
     FROM exercise_administrations a
     WHERE a.session_id = $1 GROUP BY a.target_id ORDER BY min(a.shown_at), a.target_id`, [input.sessionId, input.projectId]);
  const roadmap = await client.query<{ proposal: { targets: { id: string; revision: string; statement: string }[]; archivedTargets?: { target: { id: string; statement: string } }[] } }>(
    "SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'", [input.projectId]);
  const proposal = roadmap.rows[0]?.proposal;
  const learning = addressed.rows.length > 0 ? await calculateProjectLearning(client, input.projectId, input.now) : null;
  const targets = addressed.rows.map((row) => ({
    targetId: row.target_id,
    statement: proposal?.targets.find((target) => target.id === row.target_id)?.statement
      ?? proposal?.archivedTargets?.find((archived) => archived.target.id === row.target_id)?.target.statement ?? row.target_id,
    learned: row.learned_here && learning?.projections.targets.find((target) => target.targetId === row.target_id)?.progress === 'learned',
    evaluationPending: row.pending,
  }));

  const { planDay } = await accountPlanDay(client, input.accountId, input.now);
  const today = await client.query(
    `SELECT 1 FROM reviews r
     WHERE r.account_id = $1 AND r.project_id = $2 AND r.plan_day = $3::date AND r.mode = 'ordinary'
       AND (r.status = 'started' OR (r.status = 'proposed'
         AND r.plan_id = (SELECT id FROM review_plans WHERE account_id = $1 ORDER BY version DESC LIMIT 1)))
     LIMIT 1`, [input.accountId, input.projectId, planDay]);
  let nextReview: JsonObject | null = today.rowCount ? { kind: 'today' } : null;
  if (!nextReview) {
    const scheduled = await client.query<{ target_id: string; target_revision: string; due_at: string }>(
      `SELECT target_id, target_revision, memory->>'dueAt' AS due_at FROM target_memory_states
       WHERE project_id = $1 AND memory->>'status' = 'scheduled'`, [input.projectId]);
    const due = scheduled.rows
      .filter((row) => proposal?.targets.some((target) => target.id === row.target_id && target.revision === row.target_revision))
      .map((row) => row.due_at)
      .sort((left, right) => Date.parse(left) - Date.parse(right))[0];
    if (due) nextReview = { kind: 'scheduled', dueAt: due };
  }
  return {
    sessionId: input.sessionId,
    nodeId: input.nodeId,
    activationVersion: input.activationVersion,
    endedAt: input.now.toISOString(),
    targets,
    openQuestions: await readOpenQuestions(client, input.sessionId),
    nextReview,
  };
}

/**
 * `activate_session`, the one node change of the learner (ONECHAT, D15-D17). A study session is a chat whose node can change:
 * - `sessionId`: the suspended chat is resumed (its current node must be `nodeId`), the active session is suspended;
 * - `newChat`: the active session is suspended and a new chat starts on the node;
 * - neither, with a study chat active: that chat moves to the node (a section of its log starts there, `tutor_node_changes`);
 * - neither, with no study chat active (none, or a review): a new chat starts on the node. The client resumes instead the most recently
 *   suspended chat whose current node is that node (`suspendedStudySession`), so choosing a node never duplicates a chat.
 * The access rules are the same for all: activation version, archived node, access request, unanswered exercise («Non lo so»).
 */
export async function activateLearningSession(
  pool: Pool,
  input: {
    readonly accountId: string;
    readonly projectId: string;
    readonly commandId: string;
    readonly expectedActivationVersion: number;
    readonly nodeId: string;
    readonly sessionId?: string;
    readonly newChat?: boolean;
    readonly access?: 'recommendation' | 'learner_request';
    readonly dontKnowExerciseId?: string;
    readonly now: Date;
  },
): Promise<CommandOutcome> {
  const payload = {
    expectedActivationVersion: input.expectedActivationVersion,
    nodeId: input.nodeId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    ...(input.newChat ? { newChat: true } : {}),
    ...(input.access ? { access: input.access } : {}),
    ...(input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {}),
  };
  return runCommand(
    pool,
    {
      accountId: input.accountId,
      projectId: input.projectId,
      commandId: input.commandId,
      commandType: 'activate_session',
      payload,
      now: input.now,
    },
    async (scope) => {
      if (input.sessionId && input.newChat) return { kind: 'invalid_request', message: 'Resume a chat or start a new one, not both.' };
      const project = await scope.client.query<{ activation_version: number }>(
        'SELECT activation_version FROM projects WHERE id = $1 AND account_id = $2',
        [input.projectId, input.accountId],
      );
      const currentVersion = project.rows[0]?.activation_version;
      if (currentVersion === undefined) return { kind: 'not_found' };
      if (currentVersion !== input.expectedActivationVersion) return { kind: 'stale', currentVersion };
      if (await isArchivedNode(scope.client, input.projectId, input.nodeId)) {
        return { kind: 'conflict', conflictType: 'node_archived', factId: input.nodeId, message: 'This node was archived by a roadmap patch: its history stays readable, new activities are not possible.' };
      }
      await recordAssessmentNodeChoice(scope.client, input.projectId, input.nodeId, input.now);

      let destinationId = input.sessionId;
      let resumedFrom: Date | null | undefined;
      if (destinationId) {
        const destination = await scope.client.query<LearningSessionRow>(
          `SELECT id, node_id, status, kind, activation_version, started_at, activated_at, suspended_at
           FROM learning_sessions WHERE id = $1 AND project_id = $2 AND account_id = $3 FOR UPDATE`,
          [destinationId, input.projectId, input.accountId],
        );
        const session = destination.rows[0];
        if (!session) return { kind: 'not_found' };
        if (session.kind === 'review') {
          return { kind: 'conflict', conflictType: 'session_not_resumable', factId: session.id, message: 'A review session is reopened with start_review.' };
        }
        resumedFrom = session.suspended_at;
        if (session.node_id !== input.nodeId || session.status !== 'suspended') {
          return {
            kind: 'conflict',
            conflictType: 'session_not_resumable',
            factId: session.id,
            message: 'The requested session is not suspended on this node.',
          };
        }
      }

      // A node opened while the preparation conversation is still open (before the approval) ends that conversation.
      await closePreparationSession(scope.client, input.projectId, input.now);
      const locked = await lockActiveSessionForSwitch(scope.client, input.projectId, input.dontKnowExerciseId);
      if ('conflict' in locked) return locked.conflict;
      // The active study chat moves to the node, unless another chat was asked for (resumed or new).
      const moving = !destinationId && !input.newChat && locked.previous?.kind === 'study' ? locked.previous : null;
      if (moving && moving.node_id === input.nodeId) {
        return { kind: 'conflict', conflictType: 'session_already_active', factId: moving.id, message: 'The active chat is already on this node.' };
      }
      const previousSessionId = moving ? undefined : locked.previous?.id;
      if (destinationId && destinationId === previousSessionId) {
        return {
          kind: 'conflict',
          conflictType: 'session_already_active',
          factId: destinationId,
          message: 'The requested session is already active.',
        };
      }
      const openExerciseId = locked.openExerciseId;

      const currentLearning = await calculateProjectLearning(scope.client, input.projectId, input.now);
      const alreadyOpen = currentLearning?.concessions.accessGranted.some((grant) => grant.conceptId === input.nodeId);
      const learning = alreadyOpen ? currentLearning : await calculateProjectLearning(scope.client, input.projectId, input.now, {
        id: input.commandId, conceptId: input.nodeId, kind: input.access ?? 'recommendation',
      });
      if (learning && !alreadyOpen && !learning.accessRequest?.granted) {
        return {
          kind: 'conflict', conflictType: learning.accessRequest?.reason ?? 'access_denied',
          factId: input.projectId, message: 'The node cannot be opened with this access request.',
        };
      }
      if (learning) await persistProjectLearning(scope.client, input.projectId, learning);

      let dontKnowWorkId: string | null = null;
      if (openExerciseId) {
        const answered = await answerDontKnowForSwitch(scope.client, { openExerciseId, projectId: input.projectId, accountId: input.accountId, commandId: input.commandId, now: input.now });
        if ('conflict' in answered) return answered.conflict;
        dontKnowWorkId = answered.workId;
      }
      const nextVersion = currentVersion + 1;
      if (previousSessionId) await suspendLearningSession(scope.client, previousSessionId, input.projectId, input.now);

      if (moving) {
        destinationId = moving.id;
      } else if (destinationId) {
        await scope.client.query(
          `UPDATE learning_sessions
           SET status = 'active', activation_version = $2, activated_at = $3, suspended_at = NULL
           WHERE id = $1 AND project_id = $4 AND account_id = $5 AND status = 'suspended'`,
          [destinationId, nextVersion, input.now, input.projectId, input.accountId],
        );
      } else {
        destinationId = randomUUID();
        await scope.client.query(
          `INSERT INTO learning_sessions
             (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at)
           VALUES ($1, $2, $3, $4, 'active', $5, $6, $6)`,
          [destinationId, input.accountId, input.projectId, input.nodeId, nextVersion, input.now],
        );
      }
      await scope.client.query('UPDATE projects SET activation_version = $2 WHERE id = $1', [input.projectId, nextVersion]);
      // A move of the chat is not a start or a resumption of a session: its `session_switched` says so (`nodeChangeId`).
      let nodeChangeId: string | undefined;
      if (moving) {
        nodeChangeId = await moveChatToNode(scope.client, { projectId: input.projectId, sessionId: moving.id, fromNodeId: moving.node_id, toNodeId: input.nodeId, by: 'learner', activationVersion: nextVersion, now: input.now });
      } else if (resumedFrom !== undefined) {
        await resumeTutorSession(scope.client, { projectId: input.projectId, accountId: input.accountId, sessionId: destinationId, suspendedAt: resumedFrom, activationVersion: nextVersion, now: input.now });
      }

      const focus = await readProjectSessionFocus(scope.client, input.projectId);
      const event = await appendProjectEvent(scope.client, {
        projectId: input.projectId,
        sessionId: destinationId,
        type: 'session_switched',
        now: input.now,
        causedBy: input.commandId,
        refs: {
          projectId: input.projectId,
          sessionId: destinationId,
          ...(previousSessionId ? { previousSessionId } : {}),
          ...(nodeChangeId ? { nodeChangeId } : {}),
        },
        data: focus,
      });
      const receipt = completedReceipt(input, {
        projectId: input.projectId,
        sessionId: destinationId,
        ...(previousSessionId ? { previousSessionId } : {}),
      }, event.seq);
      await storeCommand(scope, receipt, event.seq, null);
      return { kind: 'completed', receipt, queueWorkId: dontKnowWorkId };
    },
  );
}
