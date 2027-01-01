import { Value } from '@sinclair/typebox/value';
import { ModelConfigurationRequestSchema, type ModelConfigurationRequest } from '@mentat/contract';
import { classifyProviderAttempt, costOfInvocation } from '@mentat/engine';
import {
  advanceContestationReply, getCurrentProviderDisclosure, getModelConfiguration, openContestationReplies, type OpenContestationReply, type ContestationReplyResult,
} from '@mentat/db';
import { contestationMessage, contestationRequest, createPiModelSession, invokePiAi, PiAiInvocationError, type PiModelSession } from '@mentat/llm';
import { modelCallLimits } from '../../../../packages/instance/src/limits';
import { observationForError, readProviderSecrets, storedUsage, usageForCost } from '../../../worker/src/provider-verifications';
import type { WebRuntime } from './runtime';

async function invoke(runtime: WebRuntime, session: PiModelSession, accessMode: ModelConfigurationRequest['accessMode'],
  saved: Parameters<typeof contestationRequest>[0]): Promise<ContestationReplyResult> {
  let response: Awaited<ReturnType<typeof invokePiAi>> | PiAiInvocationError;
  try {
    response = await invokePiAi({ ...session, ...contestationRequest(saved), ...modelCallLimits(), signal: runtime.backgroundWork.signal, now: () => runtime.clock.now() });
  } catch (error) {
    response = error instanceof PiAiInvocationError ? error : new PiAiInvocationError('provider_error', 'No usable response.');
  }
  const message = response instanceof PiAiInvocationError ? null : contestationMessage(response.message);
  const callStatus = response instanceof PiAiInvocationError ? classifyProviderAttempt(observationForError(response)).class : message ? 'received' : 'failed';
  const usage = usageForCost(response.observedUsage);
  const cost = costOfInvocation({
    attemptClass: callStatus, accessMode, ...(usage ? { usage } : {}), ...(session.catalogPrice ? { catalogPrice: session.catalogPrice } : {}),
    ...(response.providerReportedUsd === undefined ? {} : { providerReportedUsd: response.providerReportedUsd }),
  });
  return { message, callStatus, tokenUsage: storedUsage(response.observedUsage), costUsd: cost.usd, costProvenance: cost.provenance };
}

async function processReply(runtime: WebRuntime, reply: OpenContestationReply, source: 'command' | 'recovery'): Promise<void> {
  const pool = runtime.database.pool;
  if (reply.status === 'held') {
    await advanceContestationReply(pool, reply, runtime.clock.now(), { kind: 'start', modelConfigId: null });
    return;
  }
  // The attempt lock and endpoint authorization last through the call, never a project or learner lock.
  const owner = await runtime.tutorOwners.connect();
  try {
    await owner.query('BEGIN');
    const key = `contestation:${reply.id}`;
    if (source === 'recovery') {
      // A departing owner can still hold the lock after it saw a suspension. This may be the only wake-up.
      await owner.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
    } else {
      const lock = await owner.query<{ acquired: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired', [key]);
      if (!lock.rows[0]!.acquired) return;
    }
    const disclosure = reply.status === 'pending' ? await getCurrentProviderDisclosure(owner, 'tutor', true) : null;
    const record = disclosure && disclosure.verificationStatus !== 'unsuitable' ? await getModelConfiguration(pool, 'tutor', disclosure.modelConfigId) : null;
    let model: { session: PiModelSession; accessMode: ModelConfigurationRequest['accessMode']; id: string } | undefined;
    if (record) {
      const configuration = { role: record.role, provider: record.provider, api: record.api, accessMode: record.accessMode, model: record.model,
        endpointCredentialId: record.endpointCredentialId, apiKeyCredentialId: record.apiKeyCredentialId, parameters: record.parameters };
      if (Value.Check(ModelConfigurationRequestSchema, configuration)) {
        try {
          const secrets = await readProviderSecrets(runtime.vault, configuration, reply.account_id, () => runtime.clock.now());
          const session = createPiModelSession({ configuration, endpoint: secrets.endpoint, apiKey: secrets.apiKey });
          model = { session, accessMode: configuration.accessMode, id: record.modelConfigId };
        } catch (error) {
          console.error('Contestation Tutor unavailable:', error instanceof Error ? error.name : 'unknown');
        }
      }
    }
    const saved = await advanceContestationReply(pool, reply, runtime.clock.now(), { kind: 'start', modelConfigId: model?.id ?? null });
    if (!saved || !model) return;
    const result = await invoke(runtime, model.session, model.accessMode, saved);
    await advanceContestationReply(pool, reply, runtime.clock.now(), { kind: 'finish', result });
  } finally {
    await owner.query('ROLLBACK').catch(() => undefined);
    owner.release();
  }
}

/** Both a command replay and a restart may find the same committed request. Neither is permission to resend it. */
export async function resumeContestationReplies(runtime: WebRuntime, accountId?: string, exerciseId?: string): Promise<void> {
  for (const reply of await openContestationReplies(runtime.database.pool, accountId, exerciseId)) {
    void processReply(runtime, reply, exerciseId ? 'command' : 'recovery').catch((error: unknown) => console.error('Contestation reply failed:', error instanceof Error ? error.name : 'unknown'));
  }
}

export function scheduleContestationReplies(runtime: WebRuntime, accountId: string, exerciseId?: string): void {
  void resumeContestationReplies(runtime, accountId, exerciseId).catch((error: unknown) => {
    console.error('Contestation dispatch failed:', error instanceof Error ? error.name : 'unknown');
  });
}
