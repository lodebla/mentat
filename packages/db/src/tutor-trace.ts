import type { Pool } from 'pg';
import type { TutorTrace, TutorTraceStep } from '@mentat/contract';
import { TECHNICAL_RETENTION_MS, operationalCode, redactSecrets } from '@mentat/engine';
import { inTesterSnapshot } from './tester-elo';
import { technicalContentExpired } from './technical-retention';

export type TutorTraceOutcome = { kind: 'ok'; trace: TutorTrace } | { kind: 'forbidden' } | { kind: 'not_found' };

/** A step as saved by the Tutor loop, structural and redacted; identity, credential and simulation are added when read. */
export type StoredTraceStep = Pick<TutorTraceStep, 'kind' | 'tool' | 'reason' | 'text'>;

interface AttemptRow {
  id: string; tutor_turn_id: string; attempt_number: number; status: string; partial_text: string | null; completed_at: Date | null;
  trace: StoredTraceStep[] | null; simulated: boolean; credential_kind: string | null; last_four: string | null; linked_at: Date | null;
  model_config_id: string | null; prompt_version: string | null;
  /** Expired by the retention's own rule (`technicalContentExpired`). */
  technical_expired: boolean;
}

/**
 * I21: the trace of the Tutor's turns of one session (prompt outline, tool calls with their structural arguments, refused arguments with
 * their reason, blocks of the code, corrections of the loop, size of the raw output), for the owner with the tester view enabled and on:
 * the same access as the operations view (I12). The saved trace holds no text of answers, solutions, criteria or code (the loop keeps
 * only structure and sizes); the only prose is the reply still streaming, the very text the learner already sees in the study, shown
 * only while its invocation runs. Secrets are redacted again here. Of the credential, only kind, last four characters and link date. A
 * technical log: an invocation that ended more than 90 days ago (or that the retention cleared) is no longer listed, and `expired` says so.
 */
export async function readTutorTrace(pool: Pool, input: { accountId: string; projectId: string; sessionId: string; now: Date }): Promise<TutorTraceOutcome> {
  const cutoff = new Date(input.now.getTime() - TECHNICAL_RETENTION_MS);
  const outcome = await inTesterSnapshot(pool, input.accountId, input.projectId, async (client): Promise<TutorTrace | null> => {
    const session = await client.query('SELECT 1 FROM learning_sessions WHERE id = $1 AND project_id = $2', [input.sessionId, input.projectId]);
    if (!session.rowCount) return null;
    const turns = await client.query<{ id: string; status: string; started_at: Date; completed_at: Date | null }>(
      'SELECT id, status, started_at, completed_at FROM tutor_turns WHERE session_id = $1 AND project_id = $2 ORDER BY ordinal, started_at, id', [input.sessionId, input.projectId]);
    const attempts = await client.query<AttemptRow>(
      `SELECT a.id, a.tutor_turn_id, a.attempt_number, a.status, a.partial_text, a.completed_at, a.trace, a.simulation_id IS NOT NULL AS simulated,
              c.kind AS credential_kind, c.last_four, c.linked_at, a.model_config_id, m.prompt_version, ${technicalContentExpired('a', '$3::timestamptz')} AS technical_expired
       FROM provider_attempts a JOIN tutor_turns t ON t.id = a.tutor_turn_id
       LEFT JOIN model_configurations m ON m.model_config_id = a.model_config_id
       LEFT JOIN secret_credentials c ON c.id = m.api_key_credential_id
       WHERE t.session_id = $1 AND t.project_id = $2 ORDER BY a.attempt_number, a.id`, [input.sessionId, input.projectId, cutoff]);
    let expired = false;
    const byTurn = new Map<string, TutorTraceStep[]>();
    const configurationOf = new Map<string, { modelConfigId: string | null; promptVersion: string | null }>();
    for (const attempt of attempts.rows) {
      // Expired as the retention clears it (or already cleared): no longer available.
      if (attempt.technical_expired) {
        expired = true;
        continue;
      }
      const identity = { providerAttemptId: attempt.id, attempt: attempt.attempt_number, ...(attempt.simulated ? { simulated: true as const } : {}) };
      if (!configurationOf.has(attempt.tutor_turn_id) && attempt.model_config_id) configurationOf.set(attempt.tutor_turn_id, { modelConfigId: attempt.model_config_id, promptVersion: attempt.prompt_version });
      const steps = byTurn.get(attempt.tutor_turn_id) ?? [];
      // Running: the reply streaming to the learner, as the study shows it; gone from the trace once the invocation ends.
      if (attempt.status === 'sending') {
        if (attempt.partial_text) steps.push({ kind: 'raw_output', reason: 'streaming', text: redactSecrets(attempt.partial_text), ...identity });
      } else {
        for (const stored of attempt.trace ?? []) {
          steps.push({
            kind: stored.kind, ...identity,
            ...(stored.tool ? { tool: stored.tool } : {}), ...(stored.reason ? { reason: stored.reason } : {}),
            ...(stored.text !== undefined ? { text: redactSecrets(stored.text) } : {}),
            ...(stored.kind === 'prompt' && attempt.credential_kind && attempt.last_four && attempt.linked_at
              ? { credential: { kind: attempt.credential_kind, last4: attempt.last_four.slice(-4), linkedAt: attempt.linked_at.toISOString() } } : {}),
          });
        }
      }
      if (steps.length) byTurn.set(attempt.tutor_turn_id, steps);
    }
    return {
      projectId: input.projectId, sessionId: input.sessionId, expired,
      turns: turns.rows.filter((turn) => byTurn.has(turn.id)).map((turn) => ({
        turnId: turn.id, status: operationalCode(turn.status) ?? 'technical_error', startedAt: turn.started_at.toISOString(),
        completedAt: turn.completed_at?.toISOString() ?? null, ...(configurationOf.get(turn.id) ?? { modelConfigId: null, promptVersion: null }), steps: byTurn.get(turn.id)!,
      })),
    };
  });
  if (outcome.kind !== 'ok') return outcome;
  return outcome.value === null ? { kind: 'not_found' } : { kind: 'ok', trace: outcome.value };
}
