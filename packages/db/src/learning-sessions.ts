import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { NextNodeRequest } from '@mentat/contract';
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
import { resumeTutorSession } from './tutor-conversation';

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
): Promise<{ readonly conflict: CommandOutcome } | { readonly previous: { readonly id: string; readonly kind: 'study' | 'review' } | null; readonly openExerciseId: string | null }> {
  const active = await client.query<{ id: string; kind: 'study' | 'review' }>(
    `SELECT id, kind FROM learning_sessions WHERE project_id = $1 AND status = 'active' FOR UPDATE`,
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
        message: 'Answer the open exercise or choose “Non lo so” before changing nodes.',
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
  return { workId: (await recordExerciseAnswer(client, { exercise, projectId: input.projectId, accountId: input.accountId, commandId: answerCause, answer: { kind: 'dont_know' }, now: input.now })).workId };
}

/** Suspends the session being left; its continuity summary is requested once. */
export async function suspendLearningSession(client: PoolClient, sessionId: string, projectId: string, now: Date): Promise<void> {
  await client.query(
    `UPDATE learning_sessions SET status = 'suspended', suspended_at = $2
     WHERE id = $1 AND status = 'active'`,
    [sessionId, now],
  );
  await client.query(
    'INSERT INTO continuity_summary_requests (session_id, project_id, requested_at) VALUES ($1, $2, $3) ON CONFLICT (session_id) DO NOTHING',
    [sessionId, projectId, now],
  );
}

export async function readProjectSessionFocus(client: Queryable, projectId: string): Promise<JsonObject> {
  const project = await client.query<{ activation_version: number }>(
    'SELECT activation_version FROM projects WHERE id = $1',
    [projectId],
  );
  const activationVersion = project.rows[0]?.activation_version;
  if (activationVersion === undefined) throw new Error('The project focus version could not be read.');

  const sessions = await client.query<LearningSessionRow>(
    `SELECT id, node_id, status, kind, activation_version, started_at, activated_at, suspended_at
     FROM learning_sessions WHERE project_id = $1 ORDER BY started_at, id`,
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
    // «After the suspension» follows the order of the facts, not the clock: the suspension is the first switch that left the session
    // after its latest activation. While that switch is being written (this read inside its transaction) nothing is to see yet.
    const outcomesToSee = session.status === 'suspended' ? (await client.query<{ id: string }>(
      `WITH suspension AS (
         SELECT min(seq) AS seq FROM project_events
         WHERE project_id = $2 AND event_type = 'session_switched' AND refs->>'previousSessionId' = $1::text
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
    views.push({
      sessionId: session.id,
      nodeId: session.node_id,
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

export async function activateLearningSession(
  pool: Pool,
  input: {
    readonly accountId: string;
    readonly projectId: string;
    readonly commandId: string;
    readonly expectedActivationVersion: number;
    readonly nodeId: string;
    readonly sessionId?: string;
    readonly access?: 'recommendation' | 'learner_request';
    readonly dontKnowExerciseId?: string;
    readonly now: Date;
  },
): Promise<CommandOutcome> {
  const payload = {
    expectedActivationVersion: input.expectedActivationVersion,
    nodeId: input.nodeId,
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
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

      const locked = await lockActiveSessionForSwitch(scope.client, input.projectId, input.dontKnowExerciseId);
      if ('conflict' in locked) return locked.conflict;
      const previousSessionId = locked.previous?.id;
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

      if (destinationId) {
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
      if (resumedFrom !== undefined) {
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
