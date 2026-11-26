import type { Pool, PoolClient } from 'pg';
import type { TutorTrace, TutorTraceStep } from '@mentat/contract';
import { TECHNICAL_RETENTION_MS, hideTexts, operationalCode, redactSecrets } from '@mentat/engine';
import { inTesterSnapshot } from './tester-elo';

export type TutorTraceOutcome = { kind: 'ok'; trace: TutorTrace } | { kind: 'forbidden' } | { kind: 'not_found' };

/** What the trace says instead of a solution or a criterion before the answer, and instead of an answer. */
export const HIDDEN_BEFORE_ANSWER = '[nascosto fino alla risposta]';
export const HIDDEN_ANSWER = '[risposta del learner]';

/** A step as saved by the Tutor loop, already redacted; identity, credential and simulation are added when read. */
export type StoredTraceStep = Pick<TutorTraceStep, 'kind' | 'tool' | 'reason' | 'text'>;

function strings(value: unknown, into: string[] = []): string[] {
  if (typeof value === 'string') into.push(value);
  else if (Array.isArray(value)) for (const entry of value) strings(entry, into);
  else if (value && typeof value === 'object') for (const entry of Object.values(value)) strings(entry, into);
  return into;
}

/** The parts of an item that are its solution: the reference answer, the solution, the criteria of the evaluation. */
function solutionTexts(item: unknown): string[] {
  if (!item || typeof item !== 'object') return [];
  const fields = item as { referenceAnswer?: unknown; solution?: unknown; explanation?: unknown; acceptedAnswers?: unknown; evaluation?: { criteria?: { text?: unknown }[] } };
  return [
    ...strings(fields.referenceAnswer), ...strings(fields.solution), ...strings(fields.explanation), ...strings(fields.acceptedAnswers),
    ...(Array.isArray(fields.evaluation?.criteria) ? fields.evaluation.criteria.flatMap((criterion) => strings(criterion?.text)) : []),
  ];
}

/**
 * The texts no technical surface may show for the project: the solutions and criteria of every item not answered yet (in the pool or
 * administered), even when the model's material carried them, and the learner's answers, never copied into a technical log.
 */
async function hiddenTexts(client: PoolClient, projectId: string): Promise<{ solutions: string[]; answers: string[] }> {
  const items = await client.query<{ item: unknown }>(
    `SELECT item FROM (
       SELECT p.final_item AS item, p.item_id FROM exercise_preparations p WHERE p.project_id = $1 AND p.final_item IS NOT NULL
       UNION ALL SELECT x.item, x.item->>'itemId' FROM exercise_administrations x WHERE x.project_id = $1) i
     WHERE NOT EXISTS (SELECT 1 FROM exercise_administrations a WHERE a.project_id = $1 AND a.answer IS NOT NULL AND a.item->>'itemId' = i.item_id)`, [projectId]);
  const answers = await client.query<{ answer: unknown }>('SELECT answer FROM exercise_administrations WHERE project_id = $1 AND answer IS NOT NULL', [projectId]);
  return { solutions: items.rows.flatMap((row) => solutionTexts(row.item)), answers: answers.rows.flatMap((row) => strings(row.answer)) };
}

interface AttemptRow {
  id: string; tutor_turn_id: string; attempt_number: number; completed_at: Date | null; trace: StoredTraceStep[] | null; simulated: boolean;
  credential_kind: string | null; last_four: string | null; linked_at: Date | null;
}

/**
 * I21: the trace of the Tutor's turns of one session (prompt outline, tool calls, refused arguments with their reason, blocks of the code,
 * corrections of the loop, raw output), for the owner with the tester view enabled and on: the same access as the operations view (I12).
 * Saved redacted by the loop and redacted again here, before it leaves the server; solutions and criteria of the items not answered yet
 * and the learner's answers are hidden. Of the credential, only kind, last four characters and link date. A technical log: an
 * invocation that ended more than 90 days ago (or that the retention cleared) is no longer listed, and `expired` says so.
 */
export async function readTutorTrace(pool: Pool, input: { accountId: string; projectId: string; sessionId: string; now: Date }): Promise<TutorTraceOutcome> {
  const cutoff = new Date(input.now.getTime() - TECHNICAL_RETENTION_MS);
  const outcome = await inTesterSnapshot(pool, input.accountId, input.projectId, async (client): Promise<TutorTrace | null> => {
    const session = await client.query('SELECT 1 FROM learning_sessions WHERE id = $1 AND project_id = $2', [input.sessionId, input.projectId]);
    if (!session.rowCount) return null;
    const turns = await client.query<{ id: string; status: string; started_at: Date; completed_at: Date | null }>(
      'SELECT id, status, started_at, completed_at FROM tutor_turns WHERE session_id = $1 AND project_id = $2 ORDER BY ordinal, started_at, id', [input.sessionId, input.projectId]);
    const attempts = await client.query<AttemptRow>(
      `SELECT a.id, a.tutor_turn_id, a.attempt_number, a.completed_at, a.trace, a.simulation_id IS NOT NULL AS simulated,
              c.kind AS credential_kind, c.last_four, c.linked_at
       FROM provider_attempts a JOIN tutor_turns t ON t.id = a.tutor_turn_id
       LEFT JOIN model_configurations m ON m.model_config_id = a.model_config_id
       LEFT JOIN secret_credentials c ON c.id = m.api_key_credential_id
       WHERE t.session_id = $1 AND t.project_id = $2 ORDER BY a.attempt_number, a.id`, [input.sessionId, input.projectId]);
    const hidden = await hiddenTexts(client, input.projectId);
    let expired = false;
    const byTurn = new Map<string, TutorTraceStep[]>();
    for (const attempt of attempts.rows) {
      // Older than 90 days, cleared by the retention or not yet: no longer available. A running invocation has no trace yet.
      if (attempt.completed_at !== null && attempt.completed_at <= cutoff) {
        expired = true;
        continue;
      }
      if (attempt.trace === null) continue;
      const steps = byTurn.get(attempt.tutor_turn_id) ?? [];
      for (const stored of attempt.trace) {
        const text = stored.text === undefined ? undefined
          : hideTexts(hideTexts(redactSecrets(stored.text), hidden.solutions, HIDDEN_BEFORE_ANSWER), hidden.answers, HIDDEN_ANSWER);
        steps.push({
          kind: stored.kind, providerAttemptId: attempt.id, attempt: attempt.attempt_number,
          ...(stored.tool ? { tool: stored.tool } : {}), ...(stored.reason ? { reason: stored.reason } : {}), ...(text !== undefined ? { text } : {}),
          ...(stored.kind === 'prompt' && attempt.credential_kind && attempt.last_four && attempt.linked_at
            ? { credential: { kind: attempt.credential_kind, last4: attempt.last_four.slice(-4), linkedAt: attempt.linked_at.toISOString() } } : {}),
          ...(attempt.simulated ? { simulated: true as const } : {}),
        });
      }
      byTurn.set(attempt.tutor_turn_id, steps);
    }
    return {
      projectId: input.projectId, sessionId: input.sessionId, expired,
      turns: turns.rows.filter((turn) => byTurn.has(turn.id)).map((turn) => ({
        turnId: turn.id, status: operationalCode(turn.status) ?? 'technical_error', startedAt: turn.started_at.toISOString(),
        completedAt: turn.completed_at?.toISOString() ?? null, steps: byTurn.get(turn.id)!,
      })),
    };
  });
  if (outcome.kind !== 'ok') return outcome;
  return outcome.value === null ? { kind: 'not_found' } : { kind: 'ok', trace: outcome.value };
}
