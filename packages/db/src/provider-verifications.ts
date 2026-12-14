import type { Pool, PoolClient } from 'pg';
import { getCurrentProviderDisclosure } from './provider-disclosures';

export const modelVerificationQueue = 'models.verify';

/** The request policy observed as sent; the ChatGPT checks are present only on that path (T23). */
export interface RequestCapabilities {
  readonly strictTools: boolean;
  readonly parallelToolCallsDisabled: boolean;
  readonly namespacedTools?: boolean;
  readonly disallowedParameters?: readonly string[];
}

export interface ModelConfigurationRecord {
  readonly modelConfigId: string;
  readonly role: string;
  readonly provider: string;
  readonly api: string;
  readonly accessMode: 'api_key' | 'local' | 'subscription';
  readonly model: string;
  readonly endpointCredentialId: string | null;
  readonly apiKeyCredentialId: string | null;
  readonly parameters: Record<string, unknown>;
  readonly promptVersion: string;
  readonly piAiVersion: string;
}

export interface ModelVerificationRecord extends ModelConfigurationRecord {
  readonly verificationId: string;
  readonly workId: string;
  readonly cycleId: string;
  readonly requestedByAccountId: string | null;
  readonly projectId: string | null;
  readonly projectAfterSeq: number | null;
  readonly status: string;
  readonly approvedAt: Date;
  readonly acceptedAt: Date;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly consecutiveRejections: number;
  readonly waitedMs: number;
  readonly outcome: Record<string, unknown> | null;
  /** Reviewer only: the reference set published when the verification was accepted, with its case count then (I15). */
  readonly referenceSet: { readonly setId: string; readonly version: number; readonly caseCount: number } | null;
}

export interface ProviderAttemptRecord {
  readonly providerAttemptId: string;
  readonly workId: string;
  readonly cycleId: string;
  readonly modelConfigId: string;
  readonly attemptNumber: number;
  readonly status: string;
  readonly attemptClass: string | null;
  readonly cause: string | null;
  readonly validation: 'pending' | 'accepted' | 'refused' | null;
  readonly unavailability: string | null;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
  readonly durationMs: number | null;
  readonly firstTokenMs: number | null;
  readonly providerStatus: number | null;
  readonly retryAfterMs: number | null;
  readonly requestCapabilities: RequestCapabilities | null;
  readonly errorMessage: string | null;
  readonly rawOutput: unknown;
  readonly tokenUsage: Record<string, number> | null;
  readonly costUsd: number | null;
  readonly catalogEstimateUsd: number | null;
  readonly providerReportedUsd: number | null;
  readonly costProvenance: string;
  readonly partialText: string | null;
  readonly partialTextAt: Date | null;
  readonly partialTextRetracted: boolean;
}
export interface ProjectModelVerificationWorkRecord {
  readonly verificationId: string;
  readonly workId: string;
  readonly afterSeq: number;
  readonly status: string;
  readonly startedAt: Date | null;
  readonly availableAt: Date;
  readonly attemptNumber: number | null;
  readonly attemptStatus: string | null;
  readonly validation: 'pending' | 'accepted' | 'refused' | null;
  readonly partialText: string | null;
  readonly partialTextAt: Date | null;
  readonly partialTextRetracted: boolean;
}

interface ModelConfigurationRow {
  model_config_id: string;
  role: string;
  provider: string;
  api: string;
  access_mode: 'api_key' | 'local' | 'subscription';
  model: string;
  endpoint_credential_id: string | null;
  api_key_credential_id: string | null;
  parameters: Record<string, unknown>;
  prompt_version: string;
  pi_ai_version: string;
}

interface ModelVerificationRow extends ModelConfigurationRow {
  verification_id: string;
  work_id: string;
  cycle_id: string;
  requested_by_account_id: string | null;
  project_id: string | null;
  project_after_seq: number | null;
  status: string;
  approved_at: Date;
  accepted_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  consecutive_rejections: number;
  waited_ms: number;
  outcome: Record<string, unknown> | null;
  reference_set_id: string | null;
  reference_set_version: number | null;
  reference_case_count: number | null;
}

export interface ProviderAttemptRow {
  id: string;
  verification_id: string;
  work_id: string;
  cycle_id: string;
  model_config_id: string;
  attempt_number: number;
  status: string;
  attempt_class: string | null;
  cause: string | null;
  validation: 'pending' | 'accepted' | 'refused' | null;
  unavailability: string | null;
  started_at: Date;
  completed_at: Date | null;
  duration_ms: number | null;
  first_token_ms: number | null;
  provider_status: number | null;
  retry_after_ms: number | null;
  request_capabilities: RequestCapabilities | null;
  error_message: string | null;
  raw_output: unknown;
  token_usage: Record<string, number> | null;
  cost_usd: string | null;
  catalog_estimate_usd: string | null;
  provider_reported_usd: string | null;
  partial_text: string | null;
  partial_text_at: Date | null;
  partial_text_retracted: boolean;
  cost_provenance: string | null;
}

function mapConfiguration(row: ModelConfigurationRow): ModelConfigurationRecord {
  return {
    modelConfigId: row.model_config_id,
    role: row.role,
    provider: row.provider,
    api: row.api,
    accessMode: row.access_mode,
    model: row.model,
    endpointCredentialId: row.endpoint_credential_id,
    apiKeyCredentialId: row.api_key_credential_id,
    parameters: row.parameters,
    promptVersion: row.prompt_version,
    piAiVersion: row.pi_ai_version,
  };
}

function mapVerification(row: ModelVerificationRow): ModelVerificationRecord {
  return {
    ...mapConfiguration(row),
    verificationId: row.verification_id,
    workId: row.work_id,
    cycleId: row.cycle_id,
    requestedByAccountId: row.requested_by_account_id,
    projectId: row.project_id,
    projectAfterSeq: row.project_after_seq,
    status: row.status,
    approvedAt: row.approved_at,
    acceptedAt: row.accepted_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    consecutiveRejections: row.consecutive_rejections,
    waitedMs: row.waited_ms,
    outcome: row.outcome,
    referenceSet: row.reference_set_id === null
      ? null
      : { setId: row.reference_set_id, version: row.reference_set_version!, caseCount: row.reference_case_count ?? 0 },
  };
}

export function mapAttempt(row: ProviderAttemptRow): ProviderAttemptRecord {
  return {
    providerAttemptId: row.id,
    workId: row.work_id,
    cycleId: row.cycle_id,
    modelConfigId: row.model_config_id,
    attemptNumber: row.attempt_number,
    status: row.status,
    attemptClass: row.attempt_class,
    cause: row.cause,
    validation: row.validation,
    unavailability: row.unavailability,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    durationMs: row.duration_ms,
    firstTokenMs: row.first_token_ms,
    providerStatus: row.provider_status,
    retryAfterMs: row.retry_after_ms,
    requestCapabilities: row.request_capabilities,
    errorMessage: row.error_message,
    rawOutput: row.raw_output,
    tokenUsage: row.token_usage,
    costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
    catalogEstimateUsd: row.catalog_estimate_usd === null ? null : Number(row.catalog_estimate_usd),
    providerReportedUsd: row.provider_reported_usd === null ? null : Number(row.provider_reported_usd),
    costProvenance: row.cost_provenance ?? 'unknown',
    partialText: row.partial_text,
    partialTextAt: row.partial_text_at,
    partialTextRetracted: row.partial_text_retracted,
  };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export async function saveModelConfiguration(
  pool: Pool,
  configuration: ModelConfigurationRecord,
  createdByAccountId: string | null,
  now: Date,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO model_configurations
         (model_config_id, role, provider, api, access_mode, model, endpoint_credential_id, api_key_credential_id,
          parameters, prompt_version, pi_ai_version, created_by_account_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (model_config_id) DO NOTHING`,
      [configuration.modelConfigId, configuration.role, configuration.provider, configuration.api, configuration.accessMode,
        configuration.model, configuration.endpointCredentialId, configuration.apiKeyCredentialId, configuration.parameters,
        configuration.promptVersion, configuration.piAiVersion, createdByAccountId, now],
    );
    const existing = await client.query<ModelConfigurationRow>(
      `SELECT model_config_id, role, provider, api, access_mode, model, endpoint_credential_id, api_key_credential_id,
              parameters, prompt_version, pi_ai_version
       FROM model_configurations WHERE model_config_id = $1 FOR SHARE`,
      [configuration.modelConfigId],
    );
    const persisted = existing.rows[0];
    if (!persisted || canonicalJson(mapConfiguration(persisted)) !== canonicalJson(configuration)) {
      throw new Error('Model configuration ID does not match its immutable content.');
    }
    await client.query(
      `INSERT INTO model_role_configurations (role, model_config_id, verification_status, verification_outcome, updated_at)
       VALUES ($1, $2, 'experimental', NULL, $3)
       ON CONFLICT (role) DO UPDATE SET model_config_id = EXCLUDED.model_config_id,
         verification_status = 'experimental', verification_outcome = NULL, updated_at = EXCLUDED.updated_at`,
      [configuration.role, configuration.modelConfigId, now],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function getModelConfiguration(
  pool: Pool,
  role: string,
  modelConfigId?: string,
): Promise<ModelConfigurationRecord | null> {
  const result = modelConfigId
    ? await pool.query<ModelConfigurationRow>(
        `SELECT model_config_id, role, provider, api, access_mode, model, endpoint_credential_id, api_key_credential_id,
                parameters, prompt_version, pi_ai_version
         FROM model_configurations WHERE role = $1 AND model_config_id = $2`,
        [role, modelConfigId],
      )
    : await pool.query<ModelConfigurationRow>(
        `SELECT c.model_config_id, c.role, c.provider, c.api, c.access_mode, c.model, c.endpoint_credential_id,
                c.api_key_credential_id, c.parameters, c.prompt_version, c.pi_ai_version
         FROM model_role_configurations r JOIN model_configurations c ON c.model_config_id = r.model_config_id
         WHERE r.role = $1`,
        [role],
      );
  return result.rows[0] ? mapConfiguration(result.rows[0]) : null;
}
export interface ActiveModelConfigurationRecord extends ModelConfigurationRecord {
  readonly verificationStatus: string;
  /** What the last classification stored for this configuration; null when experimental. Shape varies with its age (see `configurationVerificationView`). */
  readonly verificationOutcome: Record<string, unknown> | null;
  readonly createdAt: Date;
}

interface ActiveModelConfigurationRow extends ModelConfigurationRow {
  verification_status: string;
  verification_outcome: Record<string, unknown> | null;
  created_at: Date;
}

export async function listActiveModelConfigurations(pool: Pool): Promise<readonly ActiveModelConfigurationRecord[]> {
  const result = await pool.query<ActiveModelConfigurationRow>(
    `SELECT c.model_config_id, c.role, c.provider, c.api, c.access_mode, c.model, c.endpoint_credential_id,
            c.api_key_credential_id, c.parameters, c.prompt_version, c.pi_ai_version, c.created_at,
            r.verification_status, r.verification_outcome
     FROM model_role_configurations r JOIN model_configurations c ON c.model_config_id = r.model_config_id
     ORDER BY r.role`,
  );
  return result.rows.map((row) => ({ ...mapConfiguration(row), verificationStatus: row.verification_status, verificationOutcome: row.verification_outcome, createdAt: row.created_at }));
}

/**
 * T25: a role whose active configuration was saved under another revision of its prompts or rules gets the same configuration under the
 * current revision, with a new `modelConfigId`, to be verified again (experimental). A configuration saved before T25 (`legacyPromptVersion`,
 * no revision in its identity) keeps its verification state only while its role is at `legacyRevisionOf` (the revisions of the first
 * release with T25): its prompts did not change since; after a later revision it is to be verified again too. The Reviewer keeps its
 * identity (I17): it is to be verified again when the latest concluded verification of its configuration ran another prompt version
 * than `reviewerPromptVersion`. The acknowledged provider disclosures follow the role: provider, model and conditions are the same. Run
 * by web and worker at startup; one at a time. Locks as the endpoint rotation of the vault does: the credentials, then the roles.
 */
export async function adoptPromptRevisions(
  pool: Pool,
  input: {
    readonly revisionOf: (role: string) => string;
    readonly derive: (configuration: ModelConfigurationRecord) => ModelConfigurationRecord;
    readonly legacyPromptVersion: string;
    readonly legacyRevisionOf: (role: string) => string | undefined;
    readonly reviewerPromptVersion: string;
    readonly now: Date;
  },
): Promise<readonly string[]> {
  const client = await pool.connect();
  const adopted: string[] = [];
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('mentat.model-prompt-revisions'))`);
    await client.query(
      `SELECT s.id FROM secret_credentials s
       WHERE s.id IN (SELECT c.endpoint_credential_id FROM model_role_configurations r
                      JOIN model_configurations c ON c.model_config_id = r.model_config_id)
       ORDER BY s.id FOR SHARE OF s`,
    );
    // Only the roles with another revision are locked: a provider call keeps its role FOR SHARE until it ends (disclosure lock), and a
    // web or worker starting meanwhile must not wait for it when there is nothing to adopt (a second worker during an evaluation).
    const roles = await client.query<{ role: string; prompt_version: string }>(
      `SELECT r.role, c.prompt_version FROM model_role_configurations r JOIN model_configurations c ON c.model_config_id = r.model_config_id`,
    );
    const stale = roles.rows.filter((row) => row.prompt_version !== input.revisionOf(row.role)).map((row) => row.role);
    const active = stale.length === 0 ? { rows: [] as ModelConfigurationRow[] } : await client.query<ModelConfigurationRow>(
      `SELECT c.model_config_id, c.role, c.provider, c.api, c.access_mode, c.model, c.endpoint_credential_id,
              c.api_key_credential_id, c.parameters, c.prompt_version, c.pi_ai_version
       FROM model_role_configurations r JOIN model_configurations c ON c.model_config_id = r.model_config_id
       WHERE r.role = ANY($1::text[])
       ORDER BY r.role FOR UPDATE OF r`,
      [stale],
    );
    const reviewer = await client.query(
      `UPDATE model_role_configurations r SET verification_status = 'experimental', verification_outcome = NULL, updated_at = $2
       WHERE r.role = 'reviewer' AND r.verification_status <> 'experimental'
         AND (SELECT v.reviewer_prompt_version FROM model_verifications v
              WHERE v.role = r.role AND v.model_config_id = r.model_config_id AND v.completed_at IS NOT NULL
              ORDER BY v.completion_seq DESC NULLS LAST, v.completed_at DESC LIMIT 1) <> $1`,
      [input.reviewerPromptVersion, input.now],
    );
    if (reviewer.rowCount) adopted.push('reviewer');
    for (const row of active.rows) {
      const current = mapConfiguration(row);
      if (current.promptVersion === input.revisionOf(current.role)) continue;
      const next = input.derive(current);
      const before = await getCurrentProviderDisclosure(client, current.role, true);
      await client.query(
        `INSERT INTO model_configurations
           (model_config_id, role, provider, api, access_mode, model, endpoint_credential_id, api_key_credential_id,
            parameters, prompt_version, pi_ai_version, created_by_account_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, NULL, $12)
         ON CONFLICT (model_config_id) DO NOTHING`,
        [next.modelConfigId, next.role, next.provider, next.api, next.accessMode, next.model, next.endpointCredentialId, next.apiKeyCredentialId,
          next.parameters, next.promptVersion, next.piAiVersion, input.now],
      );
      const keepState = current.promptVersion === input.legacyPromptVersion && input.legacyRevisionOf(current.role) === input.revisionOf(current.role);
      await client.query(
        `UPDATE model_role_configurations SET model_config_id = $2, updated_at = $3,
           verification_status = CASE WHEN $4::boolean THEN verification_status ELSE 'experimental' END,
           verification_outcome = CASE WHEN $4::boolean THEN verification_outcome ELSE NULL END
         WHERE role = $1`,
        [current.role, next.modelConfigId, input.now, keepState],
      );
      const after = await getCurrentProviderDisclosure(client, current.role);
      if (before && after) {
        await client.query(
          `INSERT INTO provider_disclosure_acknowledgements (account_id, role, disclosure_id, acknowledged_at)
           SELECT account_id, role, $3::text, acknowledged_at FROM provider_disclosure_acknowledgements WHERE role = $1 AND disclosure_id = $2
           ON CONFLICT (account_id, role, disclosure_id) DO NOTHING`,
          [current.role, before.disclosureId, after.disclosureId],
        );
      }
      adopted.push(current.role);
    }
    await client.query('COMMIT');
    return adopted;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** What `mentat models gate` reads of a role (T25): the active configuration and the latest concluded verification of it. */
export interface PromptGateRoleRecord {
  readonly role: string;
  readonly modelConfigId: string;
  readonly promptVersion: string;
  readonly verification: { readonly verificationId: string; readonly status: string; readonly reviewerPromptVersion: string | null } | null;
  /** Some verification of the role concluded, for any configuration. */
  readonly concludedBefore: boolean;
}

export async function listPromptGateRoles(pool: Pool): Promise<readonly PromptGateRoleRecord[]> {
  const result = await pool.query<{
    role: string; model_config_id: string; prompt_version: string; verification_id: string | null; status: string | null;
    reviewer_prompt_version: string | null; concluded_before: boolean;
  }>(
    `SELECT r.role, r.model_config_id, c.prompt_version, latest.id AS verification_id, latest.status, latest.reviewer_prompt_version,
            EXISTS (SELECT 1 FROM model_verifications v WHERE v.role = r.role AND v.completed_at IS NOT NULL) AS concluded_before
     FROM model_role_configurations r JOIN model_configurations c ON c.model_config_id = r.model_config_id
     LEFT JOIN LATERAL (
       SELECT v.id, v.status, v.reviewer_prompt_version FROM model_verifications v
       WHERE v.role = r.role AND v.model_config_id = r.model_config_id AND v.completed_at IS NOT NULL
       ORDER BY v.completion_seq DESC NULLS LAST, v.completed_at DESC LIMIT 1
     ) latest ON true
     ORDER BY r.role`,
  );
  return result.rows.map((row) => ({
    role: row.role,
    modelConfigId: row.model_config_id,
    promptVersion: row.prompt_version,
    verification: row.verification_id && row.status
      ? { verificationId: row.verification_id, status: row.status, reviewerPromptVersion: row.reviewer_prompt_version }
      : null,
    concludedBefore: row.concluded_before,
  }));
}


export async function createModelVerification(
  pool: Pool,
  input: {
    readonly verificationId: string;
    readonly workId: string;
    readonly cycleId: string;
    readonly requestedByAccountId: string | null;
    readonly projectId: string | null;
    readonly projectAfterSeq: number | null;
    readonly configuration: ModelConfigurationRecord;
    readonly approvedAt: Date;
    readonly acceptedAt: Date;
  },
): Promise<{ readonly referenceCases: number | null }> {
  // An approved Reviewer verification uses the latest published reference set, pinned with its size at acceptance.
  const result = await pool.query<{ reference_case_count: number | null }>(
    `WITH latest AS (
       SELECT s.id, (SELECT count(*)::int FROM reference_set_cases c WHERE c.set_id = s.id) AS cases
       FROM reference_sets s WHERE $7::text = 'reviewer' ORDER BY s.version DESC LIMIT 1
     )
     INSERT INTO model_verifications
       (id, work_id, cycle_id, requested_by_account_id, project_id, project_after_seq,
        role, model_config_id, status, approved_at, accepted_at, queued_at, available_at, updated_at, reference_set_id, reference_case_count)
     SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6::integer, $7::text, $8::text, 'queued', $9::timestamptz, $10::timestamptz, NULL::timestamptz,
       $10::timestamptz, $10::timestamptz, latest.id, latest.cases
     FROM (SELECT 1) AS one LEFT JOIN latest ON true
     RETURNING reference_case_count`,
    [input.verificationId, input.workId, input.cycleId, input.requestedByAccountId, input.projectId,
      input.projectAfterSeq, input.configuration.role, input.configuration.modelConfigId, input.approvedAt, input.acceptedAt],
  );
  return { referenceCases: result.rows[0]?.reference_case_count ?? null };
}

const verificationSelect = `SELECT v.id AS verification_id, v.work_id, v.cycle_id, v.requested_by_account_id,
  v.project_id, v.project_after_seq, v.status, v.approved_at, v.accepted_at, v.started_at, v.completed_at,
  v.consecutive_rejections, v.waited_ms, v.outcome, v.reference_set_id, rs.version AS reference_set_version, v.reference_case_count,
  c.model_config_id, c.role, c.provider, c.api, c.access_mode, c.model, c.endpoint_credential_id,
  c.api_key_credential_id, c.parameters, c.prompt_version, c.pi_ai_version
  FROM model_verifications v JOIN model_configurations c ON c.model_config_id = v.model_config_id
  LEFT JOIN reference_sets rs ON rs.id = v.reference_set_id`;

export async function getModelVerification(pool: Pool, verificationId: string): Promise<ModelVerificationRecord | null> {
  const result = await pool.query<ModelVerificationRow>(`${verificationSelect} WHERE v.id = $1`, [verificationId]);
  return result.rows[0] ? mapVerification(result.rows[0]) : null;
}
export async function findActiveModelVerification(pool: Pool, role: string): Promise<ModelVerificationRecord | null> {
  const result = await pool.query<ModelVerificationRow>(
    `${verificationSelect} WHERE v.role = $1 AND v.status IN ('queued', 'running') ORDER BY v.accepted_at LIMIT 1`,
    [role],
  );
  return result.rows[0] ? mapVerification(result.rows[0]) : null;
}

export async function listProviderAttempts(pool: Pool, verificationId: string): Promise<readonly ProviderAttemptRecord[]> {
  const result = await pool.query<ProviderAttemptRow>(
    `SELECT id, verification_id, work_id, cycle_id, model_config_id, attempt_number, status, attempt_class, cause,
            validation, unavailability, started_at, completed_at, duration_ms, first_token_ms, provider_status,
            retry_after_ms, request_capabilities, error_message, raw_output, token_usage, cost_usd, cost_provenance, catalog_estimate_usd, provider_reported_usd,
            partial_text, partial_text_at, partial_text_retracted
     FROM provider_attempts WHERE verification_id = $1 ORDER BY attempt_number`,
    [verificationId],
  );
  return result.rows.map(mapAttempt);
}
export async function listProjectModelVerificationWorks(
  pool: Pool,
  projectId: string,
): Promise<readonly ProjectModelVerificationWorkRecord[]> {
  const result = await pool.query<ProjectModelVerificationWorkRecord>(
    `SELECT v.id AS "verificationId", v.work_id AS "workId", v.project_after_seq AS "afterSeq",
            v.status, v.started_at AS "startedAt", v.available_at AS "availableAt",
            a.attempt_number AS "attemptNumber", a.status AS "attemptStatus", a.validation,
            a.partial_text AS "partialText", a.partial_text_at AS "partialTextAt",
            COALESCE(a.partial_text_retracted, false) AS "partialTextRetracted"
     FROM model_verifications v
     LEFT JOIN LATERAL (
       SELECT attempt_number, status, validation, partial_text, partial_text_at, partial_text_retracted
       FROM provider_attempts WHERE verification_id = v.id ORDER BY attempt_number DESC LIMIT 1
     ) a ON true
     WHERE v.project_id = $1
       AND (v.status IN ('queued', 'running') OR v.id = (
         SELECT latest.id FROM model_verifications latest
         WHERE latest.project_id = $1
         ORDER BY latest.accepted_at DESC, latest.id DESC LIMIT 1
       ))
     ORDER BY v.accepted_at, v.id`,
    [projectId],
  );
  return result.rows;
}

export async function enqueueModelVerification(
  pool: Pool,
  verificationId: string,
  now: Date,
  enqueue: (client: PoolClient) => Promise<unknown>,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const claimed = await client.query(
      `UPDATE model_verifications SET queued_at = $2, updated_at = $2
       WHERE id = $1 AND status = 'queued' AND queued_at IS NULL AND available_at <= $2`,
      [verificationId, now],
    );
    if (claimed.rowCount === 1) await enqueue(client);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

export async function pendingModelVerifications(pool: Pool, now: Date): Promise<readonly string[]> {
  const result = await pool.query<{ id: string }>(
    `SELECT id FROM model_verifications
     WHERE status = 'queued' AND queued_at IS NULL AND available_at <= $1
     ORDER BY available_at, accepted_at`,
    [now],
  );
  return result.rows.map(({ id }) => id);
}

/**
 * Starts a queued verification. A Reviewer verification records the prompt version of the worker that first runs it (I17); resumed after
 * a restart under another version it keeps the first, so the result reads as older than the current prompt and is asked again (T25).
 */
export async function startModelVerification(pool: Pool, verificationId: string, now: Date, reviewerPromptVersion: string): Promise<boolean> {
  const result = await pool.query(
    `UPDATE model_verifications SET status = 'running', started_at = COALESCE(started_at, $2),
       queued_at = NULL, updated_at = $2, reviewer_prompt_version = CASE WHEN role = 'reviewer' THEN COALESCE(reviewer_prompt_version, $3) ELSE NULL END
     WHERE id = $1 AND status = 'queued' AND available_at <= $2`,
    [verificationId, now, reviewerPromptVersion],
  );
  return result.rowCount === 1;
}


export async function createProviderAttempt(
  pool: Pool,
  input: {
    readonly providerAttemptId: string;
    readonly verification: ModelVerificationRecord;
    readonly attemptNumber: number;
    readonly startedAt: Date;
    readonly verificationRunId?: string;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO provider_attempts
       (id, verification_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, cost_provenance, verification_run_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'sending', $8, 'unknown', $9)`,
    [input.providerAttemptId, input.verification.verificationId, input.verification.workId,
      input.verification.cycleId, input.verification.modelConfigId, input.verification.role,
      input.attemptNumber, input.startedAt, input.verificationRunId ?? null],
  );
}

/**
 * A configuration the worker cannot use (secrets unreadable, a credential to reconnect): the attempt that records it and the end of
 * the verification are one write, so a worker stopping in between never leaves a verification with an attempt and no run, the form
 * of a technical check begun before T24 (T24). The configuration's classification does not change.
 */
export async function finishModelVerificationWithConfigurationError(
  pool: Pool,
  input: {
    readonly providerAttemptId: string;
    readonly verification: ModelVerificationRecord;
    readonly attemptNumber: number;
    readonly now: Date;
    readonly unavailability: 'reconnect_required' | 'misconfigured' | 'key_missing' | 'key_unreadable' | 'key_wrong' | 'key_check_missing' | 'secret_corrupt';
    readonly message: string;
  },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO provider_attempts
         (id, verification_id, work_id, cycle_id, model_config_id, role, attempt_number, status, attempt_class,
          unavailability, started_at, completed_at, duration_ms, error_message, cost_usd, cost_provenance)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'configuration_error', 'configuration_error',
               $8, $9, $9, 0, $10, 0, 'not_executed')`,
      [input.providerAttemptId, input.verification.verificationId, input.verification.workId,
        input.verification.cycleId, input.verification.modelConfigId, input.verification.role,
        input.attemptNumber, input.unavailability, input.now, input.message],
    );
    await client.query(
      `UPDATE model_verifications SET status = 'configuration_error', outcome = NULL, completed_at = $2, updated_at = $2,
         completion_seq = COALESCE(completion_seq, nextval('model_verifications_completion_seq'))
       WHERE id = $1`,
      [input.verification.verificationId, input.now],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function recordProviderAttemptRequestCapabilities(
  pool: Pool,
  providerAttemptId: string,
  capabilities: RequestCapabilities,
): Promise<void> {
  const result = await pool.query(
    `UPDATE provider_attempts SET request_capabilities = $2 WHERE id = $1 AND status = 'sending'`,
    [providerAttemptId, capabilities],
  );
  if (result.rowCount !== 1) throw new Error('Provider request policy could not be persisted before sending.');
}
export async function recordProviderAttemptPartialText(
  pool: Pool,
  input: { readonly providerAttemptId: string; readonly text: string; readonly savedAt: Date },
): Promise<void> {
  if (!input.text) return;
  const result = await pool.query(
    `UPDATE provider_attempts
     SET partial_text = $2, partial_text_at = $3
     WHERE id = $1 AND status = 'sending' AND NOT partial_text_retracted`,
    [input.providerAttemptId, input.text, input.savedAt],
  );
  if (result.rowCount !== 1) throw new Error('Provider partial response could not be persisted.');
}

export async function recordProviderAttemptReceived(
  pool: Pool,
  input: {
    readonly providerAttemptId: string;
    readonly rawOutput: unknown;
    readonly tokenUsage: Record<string, number> | null;
    readonly costUsd: number | null;
    readonly catalogEstimateUsd: number | null;
    readonly providerReportedUsd: number | null;
    readonly costProvenance: string;
    readonly completedAt: Date;
    readonly durationMs: number;
    readonly firstTokenMs: number | null;
    readonly providerStatus: number | null;
  },
): Promise<void> {
  const result = await pool.query(
    `UPDATE provider_attempts SET status = 'received', attempt_class = 'received', validation = 'pending',
       raw_output = $2, token_usage = $3, cost_usd = $4, cost_provenance = $5, completed_at = $6,
       duration_ms = $7, first_token_ms = $8, provider_status = $9, catalog_estimate_usd = $10, provider_reported_usd = $11
     WHERE id = $1 AND status = 'sending'`,
    [input.providerAttemptId, input.rawOutput, input.tokenUsage, input.costUsd, input.costProvenance,
      input.completedAt, input.durationMs, input.firstTokenMs, input.providerStatus, input.catalogEstimateUsd, input.providerReportedUsd],
  );
  if (result.rowCount !== 1) throw new Error('Received provider output could not be persisted before validation.');
}

export async function updateProviderAttempt(
  pool: Pool,
  input: {
    readonly providerAttemptId: string;
    readonly attemptClass: string;
    readonly cause: string | null;
    readonly unavailability: string | null;
    readonly providerStatus: number | null;
    readonly retryAfterMs: number | null;
    readonly errorMessage: string | null;
    readonly costUsd: number | null;
    readonly costProvenance: string;
    readonly completedAt: Date;
    readonly durationMs: number;
    readonly firstTokenMs?: number | null;
    readonly tokenUsage?: Record<string, number> | null;
    readonly catalogEstimateUsd?: number | null;
    readonly providerReportedUsd?: number | null;
  },
): Promise<void> {
  // A stop by Mentat keeps why as a code the retention never clears (I12): one of the limits of `PiAiInvocationError` (silence, first
  // content, total duration: L3POOL), or a cancellation.
  const stopReason = input.cause !== 'stopped' ? null : STOP_MESSAGES.find(([, pattern]) => input.errorMessage !== null && pattern.test(input.errorMessage))?.[0] ?? 'cancelled';
  await pool.query(
    `UPDATE provider_attempts SET status = $2, attempt_class = $2, cause = $3, unavailability = $4,
       provider_status = $5, retry_after_ms = $6, error_message = $7, cost_usd = $8, cost_provenance = $9,
       completed_at = $10, duration_ms = $11, first_token_ms = $12, token_usage = $13, catalog_estimate_usd = $14, provider_reported_usd = $15, stop_reason = $16
     WHERE id = $1 AND status = 'sending'`,
    [input.providerAttemptId, input.attemptClass, input.cause, input.unavailability, input.providerStatus,
      input.retryAfterMs, input.errorMessage, input.costUsd, input.costProvenance, input.completedAt,
      input.durationMs, input.firstTokenMs ?? null, input.tokenUsage ?? null, input.catalogEstimateUsd ?? null, input.providerReportedUsd ?? null, stopReason],
  );
}

/** The texts of the limits of `PiAiInvocationError` (packages/llm `provider-runtime.ts`), with the code each one is kept as. */
const STOP_MESSAGES = [['silence', /silence limit/i], ['no_content', /first-content limit/i], ['total_duration', /total duration limit/i]] as const;

export async function recordProviderRejectionAndRequeue(
  pool: Pool,
  input: {
    readonly providerAttemptId: string;
    readonly verificationId: string;
    readonly unavailability: 'provider_busy';
    readonly providerStatus: number | null;
    readonly retryAfterMs: number | null;
    readonly errorMessage: string;
    readonly completedAt: Date;
    readonly durationMs: number;
    readonly consecutiveRejections: number;
    readonly waitedMs: number;
    readonly delayMs: number;
    readonly now: Date;
  },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const attempt = await client.query(
      `UPDATE provider_attempts SET status = 'rejected', attempt_class = 'rejected', unavailability = $2,
         provider_status = $3, retry_after_ms = $4, error_message = $5, cost_usd = 0,
         cost_provenance = 'not_executed', completed_at = $6, duration_ms = $7
       WHERE id = $1 AND status = 'sending'`,
      [input.providerAttemptId, input.unavailability, input.providerStatus, input.retryAfterMs,
        input.errorMessage, input.completedAt, input.durationMs],
    );
    if (attempt.rowCount !== 1) throw new Error('Provider rejection could not be persisted.');
    const verification = await client.query(
      `UPDATE model_verifications SET status = 'queued', queued_at = NULL,
         available_at = $4::timestamptz + ($5::bigint * interval '1 millisecond'),
         consecutive_rejections = $2, waited_ms = $3, updated_at = $4
       WHERE id = $1 AND status = 'running'`,
      [input.verificationId, input.consecutiveRejections, input.waitedMs, input.now, input.delayMs],
    );
    if (verification.rowCount !== 1) throw new Error('Provider verification could not be requeued.');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function updateProviderAttemptValidation(
  pool: Pool,
  providerAttemptId: string,
  validation: 'accepted' | 'refused',
): Promise<void> {
  await pool.query(
    `UPDATE provider_attempts SET validation = $2,
       status = CASE WHEN $2 = 'refused' THEN 'failed' ELSE status END,
       attempt_class = CASE WHEN $2 = 'refused' THEN 'failed' ELSE attempt_class END,
       cause = CASE WHEN $2 = 'refused' THEN 'invalid_output' ELSE cause END,
       partial_text_retracted = ($2 = 'refused')
     WHERE id = $1 AND status = 'received' AND validation = 'pending'`,
    [providerAttemptId, validation],
  );
}

export async function markSendingAttemptsUncertain(pool: Pool, verificationId: string, now: Date): Promise<void> {
  await pool.query(
    `UPDATE provider_attempts SET status = 'uncertain', attempt_class = 'uncertain',
       error_message = 'Worker restarted before a complete provider response was stored.', completed_at = $2,
       cost_usd = NULL, cost_provenance = 'unknown'
     WHERE verification_id = $1 AND status = 'sending'`,
    [verificationId, now],
  );
}

export async function recoverRunningModelVerifications(pool: Pool, now: Date): Promise<void> {
  const running = await pool.query<{
    id: string;
    role: string;
    model_config_id: string;
    has_sending_attempt: boolean;
    has_runs: boolean;
  }>(
    `SELECT v.id, v.role, v.model_config_id,
       EXISTS (SELECT 1 FROM provider_attempts a WHERE a.verification_id = v.id AND a.status = 'sending') AS has_sending_attempt,
       EXISTS (SELECT 1 FROM model_verification_runs r WHERE r.verification_id = v.id) AS has_runs
     FROM model_verifications v WHERE v.status = 'running'`,
  );
  for (const verification of running.rows) {
    if (verification.has_runs) {
      // A role suite: the interrupted run is a provider failure, unevaluable, and the suite goes on with a new run.
      await markSendingAttemptsUncertain(pool, verification.id, now);
      await pool.query(
        `UPDATE model_verification_runs SET status = 'unevaluable', failure = 'Il worker si è fermato prima della risposta completa.', completed_at = $2
         WHERE verification_id = $1 AND status = 'running'`,
        [verification.id, now],
      );
    }
    if (verification.has_sending_attempt && !verification.has_runs) {
      await markSendingAttemptsUncertain(pool, verification.id, now);
      await finishModelVerification(pool, {
        verificationId: verification.id,
        role: verification.role,
        modelConfigId: verification.model_config_id,
        status: 'uncertain',
        outcome: null,
        now,
      });
    } else {
      await requeueModelVerification(pool, verification.id, now);
    }
  }
}

/** A running verification back to the queue: resumed after a restart, or a suite stopped by the worker's shutdown before its next request. */
export async function requeueModelVerification(pool: Pool, verificationId: string, now: Date): Promise<void> {
  await pool.query(
    `UPDATE model_verifications SET status = 'queued', queued_at = NULL, available_at = $2, updated_at = $2
     WHERE id = $1 AND status = 'running'`,
    [verificationId, now],
  );
}

export interface ModelVerificationRunRecord {
  readonly runId: string;
  readonly scenarioId: string;
  readonly runNumber: number;
  readonly status: 'running' | 'passed' | 'failed' | 'unevaluable';
  readonly eliminatoryFailure: string | null;
  readonly failure: string | null;
}

export async function listModelVerificationRuns(pool: Pool, verificationId: string): Promise<readonly ModelVerificationRunRecord[]> {
  const result = await pool.query<ModelVerificationRunRecord>(
    `SELECT id AS "runId", scenario_id AS "scenarioId", run_number AS "runNumber", status,
            eliminatory_failure AS "eliminatoryFailure", failure
     FROM model_verification_runs WHERE verification_id = $1 ORDER BY run_number`,
    [verificationId],
  );
  return result.rows;
}

export async function startModelVerificationRun(
  pool: Pool,
  input: { readonly runId: string; readonly verificationId: string; readonly scenarioId: string; readonly now: Date },
): Promise<void> {
  await pool.query(
    `INSERT INTO model_verification_runs (id, verification_id, scenario_id, run_number, status, started_at)
     SELECT $1, $2, $3, COALESCE(max(run_number), 0) + 1, 'running', $4 FROM model_verification_runs WHERE verification_id = $2`,
    [input.runId, input.verificationId, input.scenarioId, input.now],
  );
}

export async function finishModelVerificationRun(
  pool: Pool,
  input: {
    readonly runId: string;
    readonly status: 'passed' | 'failed' | 'unevaluable';
    readonly eliminatoryFailure: string | null;
    readonly failure: string | null;
    readonly now: Date;
  },
): Promise<void> {
  const result = await pool.query(
    `UPDATE model_verification_runs SET status = $2, eliminatory_failure = $3, failure = $4, completed_at = $5
     WHERE id = $1 AND status = 'running'`,
    [input.runId, input.status, input.eliminatoryFailure, input.failure, input.now],
  );
  if (result.rowCount !== 1) throw new Error('The verification run could not be concluded.');
}

export async function finishModelVerification(
  pool: Pool,
  input: {
    readonly verificationId: string;
    readonly role: string;
    readonly modelConfigId: string;
    readonly status: string;
    readonly outcome: Record<string, unknown> | null;
    readonly now: Date;
    /**
     * The verification is the technical check begun before T24 for a role now classified by its suite: its pass leaves the
     * configuration experimental, to be verified again, as migration 0077 does for the technical passes stored before T24.
     */
    readonly technicalCheck?: boolean;
    /**
     * The current Reviewer prompt version (T25): a Reviewer verification carried out under another one (resumed after a release, R2)
     * classifies the old prompt, so the role stays experimental, to be verified again. Without it a Reviewer classification counts as old.
     */
    readonly reviewerPromptVersion?: string;
  },
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const finished = await client.query<{ reviewer_prompt_version: string | null }>(
      `UPDATE model_verifications SET status = $2, outcome = $3, completed_at = $4, updated_at = $4,
         completion_seq = COALESCE(completion_seq, nextval('model_verifications_completion_seq'))
       WHERE id = $1 RETURNING reviewer_prompt_version`,
      [input.verificationId, input.status, input.outcome, input.now],
    );
    const classification = input.status === 'passed' ? (input.technicalCheck ? 'experimental' : 'verified')
      : input.status === 'unsuitable' || input.status === 'limited' ? input.status : null;
    const oldReviewerPrompt = input.role === 'reviewer' && (!input.reviewerPromptVersion || finished.rows[0]?.reviewer_prompt_version !== input.reviewerPromptVersion);
    const configStatus = classification && oldReviewerPrompt ? 'experimental' : classification;
    if (configStatus) {
      await client.query(
        `UPDATE model_role_configurations SET verification_status = $2, verification_outcome = $3, updated_at = $4
         WHERE role = $1 AND model_config_id = $5`,
        [input.role, configStatus, configStatus === 'experimental' ? null : input.outcome, input.now, input.modelConfigId],
      );
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

