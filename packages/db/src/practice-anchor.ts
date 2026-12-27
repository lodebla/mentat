import type { Pool, PoolClient } from 'pg';
import type { PracticeAnchor } from '@mentat/contract';
import { abandonedTrial } from './abandoned-trial';
import type { CommandOutcome } from './assessment';
import { isArchivedNode } from './learning-progress';
import { chatTrialBooked, exerciseLeftBehind, latestSectionTurn } from './tutor-conversation';

type Queryable = Pool | PoolClient;
export interface AnchoredTarget { readonly id: string; readonly revision: string; readonly conceptId: string; readonly statement: string }

/** An open trial of the project's own exercises (graded): its item is never shown, scored or solved as practice meanwhile. */
export const OPEN_TRIAL = (a: string) => `(${a}.evaluation_status IN ('awaiting_answer', 'pending') AND NOT ${abandonedTrial(a)})`;

export function trialBlocks(project: string, session: string): string {
  return `(EXISTS (SELECT 1 FROM exercise_administrations a WHERE a.project_id = ${project} AND (a.session_id IS NULL OR a.session_id = ${session})
      AND (${OPEN_TRIAL('a')} OR (a.evaluation_status = 'evaluated' AND a.difficulty_status = 'pending')) AND NOT ${exerciseLeftBehind('a')})
    OR EXISTS (SELECT 1 FROM assessment_runs r WHERE r.project_id = ${project} AND r.status = 'running'))`;
}

function conflict(conflictType: string, factId: string, message: string): { refusal: CommandOutcome } {
  return { refusal: { kind: 'conflict', conflictType, factId, message } };
}

export async function studyTrialConflict(client: Queryable, projectId: string, sessionId: string | null) {
  const booked = await chatTrialBooked(client, projectId, sessionId);
  if (booked) return conflict('exercise_preparation_in_progress', booked, 'Sto già preparando una prova per questa chat.');
  const blocked = await client.query<{ blocked: boolean }>(`SELECT ${trialBlocks('$1::uuid', '$2::uuid')} AS blocked`, [projectId, sessionId]);
  if (blocked.rows[0]!.blocked) return conflict('exercise_answer_required', sessionId ?? projectId, 'Concludi la prova in corso prima di iniziare altro.');
}

export async function checkPracticeAnchor(client: Queryable, input: { accountId: string; projectId: string; targetId: string; anchor: PracticeAnchor }): Promise<{ target: AnchoredTarget } | { refusal: CommandOutcome }> {
  const { accountId, projectId, targetId, anchor } = input;
  const found = await client.query<{ status: string; kind: string; node_id: string | null; activation_version: number; targets: { id: string; revision: string | number; conceptId: string; statement: string }[] | null }>(
    `SELECT s.status, s.kind, s.node_id, p.activation_version, r.proposal->'targets' AS targets
     FROM learning_sessions s JOIN projects p ON p.id = s.project_id LEFT JOIN project_roadmaps r ON r.project_id = p.id AND r.status = 'approved'
     WHERE s.id = $1 AND s.project_id = $2 AND p.account_id = $3`, [anchor.sessionId, projectId, accountId]);
  const chat = found.rows[0];
  if (!chat) return { refusal: { kind: 'not_found' } };
  const stale = { refusal: { kind: 'stale', currentVersion: chat.activation_version } as const };
  if (chat.activation_version !== anchor.expectedActivationVersion || chat.status !== 'active' || chat.kind !== 'study') return stale;
  const turn = await latestSectionTurn(client, anchor.sessionId);
  if (turn && (turn.status === 'accepted' || turn.status === 'running')) return conflict('tutor_turn_active', turn.id, 'Il Tutor sta rispondendo: riprova appena ha finito.');
  if (turn?.id !== anchor.turnId || turn.status === 'failed') return stale;
  const target = chat.targets?.find((entry) => entry.id === targetId);
  if (!target || target.conceptId !== chat.node_id) return conflict('target_unavailable', projectId, 'Scegli un obiettivo del punto che stai studiando.');
  if (String(target.revision) !== anchor.targetRevision) return stale;
  if (await isArchivedNode(client, projectId, target.conceptId)) return conflict('node_archived', projectId, 'Questo punto è stato archiviato.');
  const blocked = await studyTrialConflict(client, projectId, anchor.sessionId);
  if (blocked) return blocked;
  return { target: { id: target.id, revision: String(target.revision), conceptId: target.conceptId, statement: target.statement } };
}
