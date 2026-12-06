import type { Pool } from 'pg';

export type PersonalProviderState = 'not_connected' | 'unknown' | 'available' | 'provider_busy' | 'quota_exhausted' | 'reconnect_required'
  | 'key_missing' | 'key_unreadable' | 'key_wrong' | 'key_check_missing' | 'secret_corrupt';

interface ProviderAttemptStatusRow {
  role: string;
  status: string;
  attempt_class: string | null;
  unavailability: string | null;
  completed_at: Date | null;
  retry_after_ms: number | null;
}

export interface PersonalProviderStatusRecord {
  readonly state: PersonalProviderState;
  readonly observedAt: Date | null;
  readonly retryAt: Date | null;
}

/**
 * The state of the ChatGPT link that serves the account's calls. `linkOwnerAccountId` is the account that holds it
 * (`CredentialVault.oauthCredentialOwner`): the account itself, the administrator when the instance extends providers, or none.
 * The outcomes read are always the account's own calls.
 */
export async function getPersonalProviderStatus(pool: Pool, accountId: string, now: Date, linkOwnerAccountId: string | null): Promise<PersonalProviderStatusRecord> {
  const linked = linkOwnerAccountId === null ? null : await pool.query<{ linked_at: Date }>(
    `SELECT linked_at FROM secret_credentials
     WHERE owner_kind = 'account' AND account_id = $1 AND kind = 'provider_oauth' AND provider = 'openai'
     ORDER BY linked_at DESC LIMIT 1`,
    [linkOwnerAccountId],
  );
  const linkedAt = linked?.rows[0]?.linked_at;
  if (!linkedAt) return { state: 'not_connected', observedAt: null, retryAt: null };

  const latest = await pool.query<ProviderAttemptStatusRow>(
    `WITH account_attempts AS (
       SELECT pa.role, pa.status, pa.attempt_class, pa.unavailability, pa.completed_at, pa.retry_after_ms
       FROM provider_attempts pa
       JOIN model_verifications mv ON mv.id = pa.verification_id
       JOIN model_role_configurations active_role
         ON active_role.role = mv.role AND active_role.model_config_id = pa.model_config_id
       JOIN model_configurations mc
         ON mc.model_config_id = pa.model_config_id AND mc.access_mode = 'subscription'
       WHERE mv.requested_by_account_id = $1
       UNION ALL
       SELECT pa.role, pa.status, pa.attempt_class, pa.unavailability, pa.completed_at, pa.retry_after_ms
       FROM provider_attempts pa
       JOIN exercise_evaluation_runs er ON er.id = pa.evaluation_run_id
       JOIN exercise_administrations ea ON ea.id = er.exercise_id
       JOIN model_role_configurations active_role
         ON active_role.role = pa.role AND active_role.model_config_id = pa.model_config_id
       JOIN model_configurations mc
         ON mc.model_config_id = pa.model_config_id AND mc.access_mode = 'subscription'
       WHERE ea.account_id = $1
       UNION ALL
       SELECT pa.role, pa.status, pa.attempt_class, pa.unavailability, pa.completed_at, pa.retry_after_ms
       FROM provider_attempts pa
       JOIN work_items w ON w.id = pa.performance_proposal_work_id
       JOIN model_role_configurations active_role
         ON active_role.role = pa.role AND active_role.model_config_id = pa.model_config_id
       JOIN model_configurations mc
         ON mc.model_config_id = pa.model_config_id AND mc.access_mode = 'subscription'
       WHERE w.account_id = $1
       UNION ALL
       SELECT pa.role, pa.status, pa.attempt_class, pa.unavailability, pa.completed_at, pa.retry_after_ms
       FROM provider_attempts pa
       JOIN work_items w ON w.id = pa.roadmap_generation_work_id
       JOIN model_role_configurations active_role
         ON active_role.role = pa.role AND active_role.model_config_id = pa.model_config_id
       JOIN model_configurations mc
         ON mc.model_config_id = pa.model_config_id AND mc.access_mode = 'subscription'
       WHERE w.account_id = $1
       UNION ALL
       SELECT pa.role, pa.status, pa.attempt_class, pa.unavailability, pa.completed_at, pa.retry_after_ms
       FROM provider_attempts pa
       JOIN tutor_turns t ON t.id = pa.tutor_turn_id
       JOIN model_role_configurations active_role
         ON active_role.role = pa.role AND active_role.model_config_id = pa.model_config_id
       JOIN model_configurations mc
         ON mc.model_config_id = pa.model_config_id AND mc.access_mode = 'subscription'
       WHERE t.account_id = $1
     )
     SELECT role, status, attempt_class, unavailability, completed_at, retry_after_ms
     FROM account_attempts
     ORDER BY completed_at DESC NULLS LAST
     LIMIT 1`,
    [accountId],
  );
  const attempt = latest.rows[0];
  if (!attempt || (attempt.completed_at && linkedAt > attempt.completed_at)) {
    return { state: 'unknown', observedAt: null, retryAt: null };
  }

  const state: PersonalProviderState = attempt.unavailability === 'provider_busy' || attempt.unavailability === 'quota_exhausted' || attempt.unavailability === 'reconnect_required'
    || attempt.unavailability === 'key_missing' || attempt.unavailability === 'key_unreadable' || attempt.unavailability === 'key_wrong'
    || attempt.unavailability === 'key_check_missing' || attempt.unavailability === 'secret_corrupt'
    ? attempt.unavailability
    : attempt.attempt_class === 'received' ? 'available' : 'unknown';
  const retryAtMs = attempt.completed_at && attempt.retry_after_ms !== null
    ? attempt.completed_at.getTime() + attempt.retry_after_ms
    : null;
  const retryAt = (state === 'provider_busy' || state === 'quota_exhausted') && retryAtMs !== null && retryAtMs > now.getTime()
    ? new Date(retryAtMs)
    : null;
  return { state, observedAt: attempt.completed_at, retryAt };
}
