import { Value } from '@sinclair/typebox/value';
import { ModelConfigurationRequestSchema, type ModelConfigurationRequest } from '@mentat/contract';
import { claimExerciseClarification, finishExerciseClarification, getCurrentProviderDisclosure, getModelConfiguration, isProviderDisclosureAcknowledged } from '@mentat/db';
import { createPiModelSession, runClarificationTutor } from '@mentat/llm';
import { readProviderSecrets } from '../../../worker/src/provider-verifications';
import { readLimits } from '../../../../packages/instance/src/limits';
import type { WebRuntime } from './runtime';

type ClarificationFailure = 'provider_disclosure_required' | 'misconfigured' | 'provider_failed';

class ClarificationUnavailable extends Error {
  constructor(readonly reason: ClarificationFailure) { super(reason); }
}

/**
 * Runs one «La domanda non è chiara» round: the Tutor model explains the text of the item once, then the
 * same administration is published again with the draft intact. A failure closes only this round.
 */
export async function processExerciseClarification(runtime: WebRuntime, clarificationId: string): Promise<void> {
  const pool = runtime.database.pool;
  const round = await claimExerciseClarification(pool, clarificationId);
  if (!round) return;
  let result: { explanation: string } | { failure: ClarificationFailure };
  // The disclosure the learner accepted selects the configuration, and a shared lock on it keeps that configuration
  // and its endpoint unchanged until the model has answered: an administrator cannot redirect the request meanwhile.
  const authorization = await pool.connect();
  try {
    await authorization.query('BEGIN');
    const disclosure = await getCurrentProviderDisclosure(authorization, 'tutor', true);
    if (!disclosure || !await isProviderDisclosureAcknowledged(authorization, round.accountId, 'tutor', disclosure.disclosureId)) throw new ClarificationUnavailable('provider_disclosure_required');
    if (disclosure.verificationStatus === 'unsuitable') throw new ClarificationUnavailable('misconfigured');
    const record = await getModelConfiguration(pool, 'tutor', disclosure.modelConfigId);
    if (!record) throw new ClarificationUnavailable('misconfigured');
    const configuration = { role: record.role, provider: record.provider, api: record.api, accessMode: record.accessMode, model: record.model, endpointCredentialId: record.endpointCredentialId, apiKeyCredentialId: record.apiKeyCredentialId, parameters: record.parameters };
    if (!Value.Check(ModelConfigurationRequestSchema, configuration)) throw new ClarificationUnavailable('misconfigured');
    const secrets = await readProviderSecrets(runtime.vault, configuration as ModelConfigurationRequest, round.accountId, () => runtime.clock.now());
    const session = createPiModelSession({ configuration: configuration as ModelConfigurationRequest, endpoint: secrets.endpoint, apiKey: secrets.apiKey });
    const limits = readLimits();
    const explanation = await runClarificationTutor({
      session,
      context: { esercizio: round.exercise, domandaDelLearner: round.question, chiarimentiPrecedenti: round.previousRounds },
      silenceTimeoutMs: limits.modelSilenceMs,
      correctionLimit: limits.tutorCorrections,
    });
    result = { explanation };
  } catch (error) {
    if (!(error instanceof ClarificationUnavailable)) console.error('Exercise clarification failed:', error instanceof Error ? error.name : 'unknown');
    result = { failure: error instanceof ClarificationUnavailable ? error.reason : 'provider_failed' };
  } finally {
    await authorization.query('ROLLBACK').catch(() => undefined);
    authorization.release();
  }
  await finishExerciseClarification(pool, clarificationId, result, runtime.clock.now());
}
