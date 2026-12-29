import { Value } from '@sinclair/typebox/value';
import { ModelConfigurationRequestSchema, type NotebookLessonRequest } from '@mentat/contract';
import { claimLessonAttempt, getCurrentProviderDisclosure, getModelConfiguration, lessonContext, lessonQuotes } from '@mentat/db';
import { classifyProviderAttempt, costOfInvocation } from '@mentat/engine';
import { acceptLesson, createPiModelSession, invokePiAi, lessonPrompt, PiAiInvocationError } from '@mentat/llm';
import { modelCallLimits } from '../../../../packages/instance/src/limits';
import { observationForError, readProviderSecrets, storedUsage, usageForCost } from '../../../worker/src/provider-verifications';
import { currentSessionTokenHash } from './auth';
import { errorResponse, jsonResponse } from './http';
import type { WebRuntime } from './runtime';

const problems = {
  lesson_context: 'Lo studio è cambiato o è in corso un esercizio. Torna al Notebook prima di riprovare.',
  lesson_source: 'Un brano non è più disponibile. Rimuovilo e scegli di nuovo il testo.',
  lesson_provider: 'Il modello del Tutor è cambiato o non è disponibile. Controlla il destinatario prima di riprovare.',
  lesson_busy: 'Il Tutor sta già preparando una lezione per questo progetto. Attendi prima di riprovare.',
  lesson_sent: 'Questa richiesta è già stata inviata. Per generare un’altra lezione serve una nuova conferma.',
  lesson_invalid: 'La lezione non supera i controlli sui brani e sulle domande. Riprova o scegli altri brani.',
  lesson_failed: 'Il Tutor non ha restituito la lezione. Controlla la connessione e riprova.',
};
function failure(error: keyof typeof problems, status = 409) {
  return errorResponse(error, problems[error], status);
}

/** A single, non-streaming response to the reader. No chat, background retry, persisted text or learning event. */
export async function generateLesson(runtime: WebRuntime, accountId: string, projectId: string, request: NotebookLessonRequest, http: Request): Promise<Response> {
  const pool = runtime.database.pool;
  const owner = await runtime.tutorOwners.connect();
  const now = () => runtime.clock.now();
  const signal = AbortSignal.any([http.signal, runtime.backgroundWork.signal]);
  const token = currentSessionTokenHash(http);
  // runCommand serializes changes on this row. Read in a fresh statement after any writer has committed.
  async function lockedContext() {
    await owner.query('SELECT 1 FROM projects WHERE id=$1 FOR SHARE', [projectId]);
    const issue = await lessonContext(owner, accountId, projectId, request);
    if (issue) return failure(issue);
    // A revocation does not take the project lock. Check the original session after any wait,
    // without borrowing a connection from writers that could be waiting for this same project.
    const authorized = await owner.query(`SELECT 1 FROM sessions s JOIN accounts a ON a.id=s.account_id
      WHERE s.token_hash=$1 AND s.account_id=$2 AND s.revoked_at IS NULL AND s.expires_at>$3
        AND a.deactivated_at IS NULL AND NOT a.password_change_required FOR SHARE OF s`, [token, accountId, now()]);
    return authorized.rowCount ? null : errorResponse('unauthorized', 'Accedi per continuare.', 401);
  }
  try {
    await owner.query('BEGIN');
    const lock = await owner.query<{ locked: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS locked', [`notebook-lesson:${projectId.toLowerCase()}`]);
    if (!lock.rows[0]!.locked) return failure('lesson_busy');
    const quotes = await lessonQuotes(owner, projectId, request);
    if (!quotes) return failure('lesson_source');
    // Lock just this disclosure, not the documents: another tab can still edit or remove a source while the call runs.
    const disclosure = await getCurrentProviderDisclosure(owner, 'tutor', true);
    if (!disclosure || request.disclosureId !== disclosure.disclosureId || disclosure.verificationStatus === 'unsuitable') return failure('lesson_provider');
    const record = await getModelConfiguration(pool, 'tutor', disclosure.modelConfigId);
    if (!record) return failure('lesson_provider');
    const { role, provider, api, accessMode, model, endpointCredentialId, apiKeyCredentialId, parameters } = record;
    const configuration = { role, provider, api, accessMode, model, endpointCredentialId, apiKeyCredentialId, parameters };
    if (!Value.Check(ModelConfigurationRequestSchema, configuration)) return failure('lesson_provider');
    const secrets = await readProviderSecrets(runtime.vault, configuration, accountId, now).catch(() => null);
    if (!secrets) return failure('lesson_provider');
    const session = createPiModelSession({ configuration, ...secrets });
    const problem = await lessonContext(owner, accountId, projectId, request);
    if (problem || signal.aborted) return failure(problem ?? 'lesson_context');
    const id = await claimLessonAttempt(pool, projectId, request.requestId, record.modelConfigId, now());
    if (!id) return failure('lesson_sent');
    // The durable claim can have waited behind a source removal. Only lock the project from the
    // last check to HTTP dispatch, never while waiting for the provider's response.
    await owner.query('SAVEPOINT dispatch');
    let releasing: Promise<unknown> | undefined;
    const unlock = () => releasing ??= owner.query('ROLLBACK TO SAVEPOINT dispatch');
    const changed = await lockedContext();
    if (changed || signal.aborted) {
      await unlock();
      await pool.query(`UPDATE provider_attempts SET status='rejected', attempt_class='rejected', cost_provenance='not_executed',
        cost_usd=0, completed_at=$2 WHERE id=$1 AND status='sending'`, [id, now()]);
      return changed ?? failure('lesson_context');
    }
    const result = await invokePiAi({
      ...session, ...lessonPrompt(quotes), ...modelCallLimits(), signal, now,
      fetch: async (...args) => {
        const [response] = await Promise.all([globalThis.fetch(...args), unlock()]);
        return response;
      },
    }).catch((error: unknown) => {
      if (!(error instanceof PiAiInvocationError)) throw error;
      return error;
    });
    await unlock(); // The provider can fail before calling fetch.
    const failed = result instanceof PiAiInvocationError;
    const output = failed ? null : acceptLesson(result.message.content.filter(part => part.type === 'toolCall'), quotes);
    const classification = classifyProviderAttempt(failed ? observationForError(result) : { kind: output ? 'output_received' : 'invalid_output' });
    const usage = usageForCost(result.observedUsage);
    const cost = costOfInvocation({ attemptClass: classification.class, accessMode, ...(usage ? { usage } : {}),
      ...(session.catalogPrice ? { catalogPrice: session.catalogPrice } : {}), ...(result.providerReportedUsd !== undefined ? { providerReportedUsd: result.providerReportedUsd } : {}) });
    const updated = await pool.query(
      `UPDATE provider_attempts SET status=$2, attempt_class=$2, cause=$3, validation=$4, completed_at=$5, duration_ms=$6,
       token_usage=$7, cost_usd=$8, cost_provenance=$9, provider_reported_usd=$10, provider_status=$11, unavailability=$12,
       first_token_ms=$13, stop_reason=$14, retry_after_ms=$15, request_capabilities=$16
       WHERE id=$1 AND status='sending'`,
      [id, classification.class, classification.cause ?? null, failed ? null : output ? 'accepted' : 'refused', now(), Math.round(result.durationMs ?? 0),
        storedUsage(result.observedUsage), cost.usd, cost.provenance, result.providerReportedUsd ?? null, failed ? result.status ?? null : result.response?.status ?? null,
        classification.unavailability ?? null, result.firstTokenMs === undefined ? null : Math.round(result.firstTokenMs), classification.stopReason ?? null,
        failed ? result.retryAfterMs ?? null : null, session.capabilities]);
    if (!updated.rowCount || signal.aborted) return failure('lesson_context');
    if (failed) return failure('lesson_failed', 503);
    if (!output) return failure('lesson_invalid', 422);
    const invalid = await lockedContext();
    return invalid ?? (signal.aborted ? failure('lesson_context') : jsonResponse(output));
  } finally {
    await owner.query('ROLLBACK').catch(() => undefined);
    owner.release();
  }
}
