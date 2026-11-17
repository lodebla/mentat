import { randomInt, randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { Tool } from '@earendil-works/pi-ai';
import { ModelConfigurationRequestSchema, type ModelConfigurationRequest } from '@mentat/contract';
import { ExerciseItemSchema, validateExerciseItem, classifyProviderAttempt, costOfInvocation, type ExerciseItem } from '@mentat/engine';
import { administerExerciseInTransaction, appendProjectEvent, calculateProjectLearning, releaseQueuedAfterUnavailableExercise, requestExercisePreparation, getModelConfiguration, listActiveModelConfigurations, recordProviderAttemptReceived, recordProviderAttemptRequestCapabilities, updateProviderAttempt, type DatabaseConnection, type ModelConfigurationRecord } from '@mentat/db';
import { createPiModelSession, invokePiAi, PiAiInvocationError } from '@mentat/llm';
import { readLimits } from '../../../packages/instance/src/limits';
import { readProjectSnapshot } from '../../web/src/lib/projects';
import { failureMessage, observationForError, readProviderSecrets, storedUsage, usageForCost, type WorkerCredentialVault } from './provider-verifications';

const feedbackSchema = Type.Object({ answer: Type.String(), assumptions: Type.Array(Type.String()), missingInformation: Type.Array(Type.String()), alternatives: Type.Array(Type.String()), cannotDetermine: Type.Boolean() }, { additionalProperties: false });
const decisionSchema = Type.Object({ decision: Type.Union([Type.Literal('keep'), Type.Literal('revise'), Type.Literal('hold')]), rationale: Type.String({ minLength: 1, pattern: '\\S' }), unresolvedSubstantialIssue: Type.Boolean(), item: ExerciseItemSchema }, { additionalProperties: false });
const draftSchema = Type.Object({ item: ExerciseItemSchema }, { additionalProperties: false });
const draftTool: Tool = { name: 'submit_exercise_draft', description: 'Submit one complete exercise draft.', parameters: draftSchema };
const solverTool: Tool = { name: 'submit_solver_feedback', description: 'Submit your independent answer and any ambiguities.', parameters: feedbackSchema };
const decisionTool: Tool = { name: 'submit_exercise_decision', description: 'Submit the final reasoned decision and item.', parameters: decisionSchema };
interface Work { id: string; account_id: string; project_id: string; command_id: string; target_id: string; target_revision: string; target_statement: string; level: number; roadmap_version: number; difficulty_band: string | null; unlock_ordinal: number | null; generator_config_id: string | null; solver_config_id: string | null }
interface Attempt { id: string; attempt_number: number; status: string; raw_output: unknown }

function argumentsOf(message: unknown, name: string): unknown {
  if (!message || typeof message !== 'object' || !('content' in message) || !Array.isArray(message.content)) return null;
  const calls: unknown[] = message.content.filter((entry: unknown) => entry !== null && typeof entry === 'object' && 'type' in entry && entry.type === 'toolCall');
  const call = calls[0];
  if (calls.length !== 1 || !call || typeof call !== 'object' || !('name' in call) || call.name !== name || !('arguments' in call)) return null;
  if (typeof call.arguments !== 'string') return call.arguments;
  try { return JSON.parse(call.arguments) as unknown; } catch { return null; }
}

function shuffle<T>(values: readonly T[]): T[] {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) { const j = randomInt(i + 1); [result[i], result[j]] = [result[j]!, result[i]!]; }
  return result;
}
function solverInput(item: ExerciseItem): unknown {
  const common = { type: item.type, prompt: item.prompt, ...(item.artifacts ? { artifacts: item.artifacts } : {}), ...(item.hints ? { hints: item.hints } : {}) };
  if (item.type === 'multiple_choice' || item.type === 'true_false') return { ...common, options: shuffle(item.options.map(({ id, text }) => ({ id, text }))) };
  if (item.type === 'matching') return { ...common, leftItems: item.leftItems.map(({ id, text }) => ({ id, text })), rightOptions: shuffle(item.rightOptions.map(({ id, text }) => ({ id, text }))) };
  if (item.type === 'completion') return { ...common, spaces: item.spaces.map(({ id, options }) => ({ id, ...(options ? { options: shuffle(options.map(({ id: optionId, text }) => ({ id: optionId, text }))) } : {}) })) };
  return common;
}

/** Reconcile durable availability, including unlocks caused while the worker was offline. */
export async function scheduleUnlockedExercisePools(database: DatabaseConnection, now: () => Date): Promise<void> {
  const projects = await database.pool.query<{ id: string; account_id: string }>(`SELECT p.id,p.account_id FROM projects p JOIN project_roadmaps r ON r.project_id=p.id JOIN accounts a ON a.id=p.account_id WHERE r.status='approved' AND p.status='ready' AND a.deactivated_at IS NULL AND COALESCE((SELECT transition FROM object_lifecycle_events l WHERE l.project_id=p.id AND l.object_type='project' AND l.object_id=p.id::text ORDER BY transition_order DESC LIMIT 1),'restored')<>'archived'`);
  for (const project of projects.rows) {
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      const eligible = await client.query('SELECT id FROM accounts WHERE id=$1 AND deactivated_at IS NULL FOR SHARE', [project.account_id]);
      if (!eligible.rowCount) { await client.query('COMMIT'); continue; }
      await client.query('SELECT id FROM projects WHERE id=$1 FOR UPDATE', [project.id]);
      const snapshot = await readProjectSnapshot(client, project.account_id, project.id);
      const learning = await calculateProjectLearning(client, project.id, now());
      if (snapshot?.roadmap?.status === 'approved' && !snapshot.archivedAt && learning) {
        const scheduled = await client.query<{ target_id: string; target_revision: string; level: number; unlock_ordinal: number }>('SELECT target_id,target_revision,level,unlock_ordinal FROM exercise_preparations WHERE project_id=$1 AND unlock_ordinal IS NOT NULL', [project.id]);
        const existing = new Set(scheduled.rows.map((entry) => JSON.stringify([entry.target_id, entry.target_revision, entry.level, entry.unlock_ordinal])));
        for (const target of snapshot.roadmap.proposal!.targets) {
          const availability = learning.projections.availability.find((entry) => entry.conceptId === target.conceptId)?.availability;
          if (availability !== 'available' && availability !== 'available_relaxed') continue;
          for (const level of [1, 2, 3] as const) {
            const count = level === 3 ? target.requiredLevel === 3 ? 2 : 0 : 3;
            for (let ordinal = 0; ordinal < count; ordinal++) {
              if (existing.has(JSON.stringify([target.id, target.revision, level, ordinal]))) continue;
              const workId = await requestExercisePreparation(client, { accountId: project.account_id, projectId: project.id, commandId: randomUUID(), now: now(), target, level, roadmapVersion: snapshot.roadmap.version, priority: 'background', unlockOrdinal: ordinal });
              if (!workId) continue;
              const next = await readProjectSnapshot(client, project.account_id, project.id);
              if (!next) throw new Error('Project unavailable');
              await appendProjectEvent(client, { projectId: project.id, type: 'exercise_preparation_accepted', now: now(), refs: { projectId: project.id, workId }, data: { ...next, asOfSeq: next.asOfSeq + 1 } });
            }
          }
        }
      }
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
}

export async function processExercisePreparation(database: DatabaseConnection, vault: WorkerCredentialVault, now: () => Date, workId: string): Promise<void> {
  const token = randomUUID();
  const claimed = await database.pool.query<Work>(`UPDATE work_items w SET status = 'running', lease_token = $2, started_at = COALESCE(started_at, $3), attempt_count = attempt_count + 1 FROM exercise_preparations p, accounts a WHERE w.id = $1 AND p.work_id = w.id AND a.id = w.account_id AND a.deactivated_at IS NULL AND w.status = 'accepted' AND p.status = 'pending' RETURNING w.id, w.account_id, w.project_id, w.command_id, p.target_id, p.target_revision, p.target_statement, p.level, p.roadmap_version, p.difficulty_band, p.unlock_ordinal, p.generator_config_id, p.solver_config_id`, [workId, token, now()]);
  const work = claimed.rows[0];
  if (!work) return;
  await database.pool.query(`UPDATE provider_attempts SET status = 'uncertain', attempt_class = 'uncertain', completed_at = $2, cost_provenance = 'unknown' WHERE exercise_preparation_work_id = $1 AND status = 'sending'`, [workId, now()]);
  let status: 'admitted' | 'hold' | 'failed' = 'failed';
  let failure: string | null = null;
  let admitted: ExerciseItem | null = null;
  try {
    const active = await listActiveModelConfigurations(database.pool);
    const generator = work.generator_config_id ? await getModelConfiguration(database.pool, 'exercise_generator', work.generator_config_id) : active.find((entry) => entry.role === 'exercise_generator' && entry.verificationStatus !== 'unsuitable');
    const solver = work.solver_config_id ? await getModelConfiguration(database.pool, 'solver', work.solver_config_id) : active.find((entry) => entry.role === 'solver' && entry.verificationStatus !== 'unsuitable');
    if (!generator || !solver || (generator.provider === solver.provider && generator.model === solver.model)) throw new Error('independent_models_required');
    await database.pool.query('UPDATE exercise_preparations SET generator_config_id = $2, solver_config_id = $3 WHERE work_id = $1', [workId, generator.modelConfigId, solver.modelConfigId]);
    const invoke = async (number: number, config: ModelConfigurationRecord, tool: Tool, input: unknown, systemPrompt: string): Promise<unknown> => {
      const existing = await database.pool.query<Attempt>('SELECT id, attempt_number, status, raw_output FROM provider_attempts WHERE exercise_preparation_work_id = $1 AND attempt_number = $2', [workId, number]);
      const saved = existing.rows[0];
      if (saved) {
        if (saved.status !== 'received') throw new Error(`invocation_${saved.status}`);
        return argumentsOf(saved.raw_output, tool.name);
      }
      const candidate = { role: config.role, provider: config.provider, api: config.api, accessMode: config.accessMode, model: config.model, endpointCredentialId: config.endpointCredentialId, apiKeyCredentialId: config.apiKeyCredentialId, parameters: config.parameters };
      if (!Value.Check(ModelConfigurationRequestSchema, candidate)) throw new Error('misconfigured');
      const configuration: ModelConfigurationRequest = candidate;
      const secrets = await readProviderSecrets(vault, configuration, work.account_id, now);
      const session = createPiModelSession({ configuration, endpoint: secrets.endpoint, apiKey: secrets.apiKey });
      const attemptId = randomUUID();
      const inserted = await database.pool.query(`INSERT INTO provider_attempts (id, exercise_preparation_work_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, cost_provenance) SELECT $1, w.id, w.id, $3, $4, $5, $6, 'sending', $7, 'unknown' FROM work_items w JOIN accounts a ON a.id = w.account_id WHERE w.id = $2 AND w.status = 'running' AND w.lease_token = $8 AND a.deactivated_at IS NULL`, [attemptId, workId, randomUUID(), config.modelConfigId, config.role, number, now(), token]);
      if (!inserted.rowCount) throw new Error('work_superseded');
      try {
        const response = await invokePiAi({ ...session, input: JSON.stringify(input), systemPrompt, tools: [tool], silenceTimeoutMs: readLimits().modelSilenceMs, now, onPayload: async (payload, model) => { const adjusted = session.onPayload(payload, model); await recordProviderAttemptRequestCapabilities(database.pool, attemptId, session.capabilities); return adjusted; } });
        const usage = usageForCost(response.observedUsage);
        const estimate = costOfInvocation({ attemptClass: 'received', accessMode: configuration.accessMode, ...(usage ? { usage } : {}), ...(session.catalogPrice ? { catalogPrice: session.catalogPrice } : {}) });
        const cost = response.providerReportedUsd === undefined ? estimate : costOfInvocation({ attemptClass: 'received', accessMode: configuration.accessMode, providerReportedUsd: response.providerReportedUsd });
        await recordProviderAttemptReceived(database.pool, { providerAttemptId: attemptId, rawOutput: response.message, tokenUsage: storedUsage(response.observedUsage), costUsd: cost.usd, catalogEstimateUsd: estimate.usd, providerReportedUsd: response.providerReportedUsd ?? null, costProvenance: cost.provenance, completedAt: now(), durationMs: Math.round(response.durationMs), firstTokenMs: response.firstTokenMs === undefined ? null : Math.round(response.firstTokenMs), providerStatus: response.response?.status ?? null });
        return argumentsOf(response.message, tool.name);
      } catch (error) {
        const classification = classifyProviderAttempt(observationForError(error));
        const observed = error instanceof PiAiInvocationError ? error.observedUsage : undefined;
        const reported = error instanceof PiAiInvocationError ? error.providerReportedUsd : undefined;
        const usage = usageForCost(observed);
        const estimate = costOfInvocation({ attemptClass: classification.class, accessMode: configuration.accessMode, ...(usage ? { usage } : {}), ...(session.catalogPrice ? { catalogPrice: session.catalogPrice } : {}) });
        const cost = reported === undefined ? estimate : costOfInvocation({ attemptClass: classification.class, accessMode: configuration.accessMode, providerReportedUsd: reported });
        await updateProviderAttempt(database.pool, { providerAttemptId: attemptId, attemptClass: classification.class, cause: classification.cause ?? null, unavailability: classification.unavailability ?? null, providerStatus: error instanceof PiAiInvocationError ? error.status ?? null : null, retryAfterMs: error instanceof PiAiInvocationError ? error.retryAfterMs ?? null : null, errorMessage: failureMessage(error), tokenUsage: storedUsage(observed), catalogEstimateUsd: estimate.usd, providerReportedUsd: reported ?? null, costUsd: cost.usd, costProvenance: cost.provenance, completedAt: now(), durationMs: error instanceof PiAiInvocationError ? Math.round(error.durationMs ?? 0) : 0 });
        throw error;
      }
    };
    const draftOutput = await invoke(1, generator, draftTool, { targetId: work.target_id, targetRevision: work.target_revision, statement: work.target_statement, level: work.level, itemId: workId, ...(work.difficulty_band ? { difficultyBand: work.difficulty_band } : {}) }, 'Create a self-contained exercise. Include all material needed to answer, but do not reveal the solution or private criteria in learner-facing text or materials. Use the supplied itemId, preserve target, revision, level and requested difficultyBand, set status to draft, and provide a positive estimated duration.');
    const draft = draftOutput && typeof draftOutput === 'object' && 'item' in draftOutput ? draftOutput.item : null;
    const initial = validateExerciseItem(draft);
    const draftValid = initial.valid && initial.item.knowledgeTarget === work.target_id && String(initial.item.targetRevision) === work.target_revision && initial.item.level === work.level && initial.item.status === 'draft' && (!work.difficulty_band || initial.item.difficultyBand === work.difficulty_band);
    await database.pool.query('UPDATE exercise_preparations SET draft = $2::jsonb, initial_checks = $3::jsonb WHERE work_id = $1', [workId, JSON.stringify(draft), JSON.stringify({ ...initial, matchesRequest: draftValid })]);
    await database.pool.query('UPDATE provider_attempts SET validation = $3 WHERE exercise_preparation_work_id = $1 AND attempt_number = $2 AND status = $4', [workId, 1, draftValid ? 'accepted' : 'refused', 'received']);
    if (!initial.valid || !draftValid) throw new Error('invalid_draft');
    const initialItem = initial.item;
    const existingInput = await database.pool.query<{ solver_input: unknown }>('SELECT solver_input FROM exercise_preparations WHERE work_id = $1', [workId]);
    const input = existingInput.rows[0]?.solver_input ?? solverInput(initialItem);
    await database.pool.query('UPDATE exercise_preparations SET solver_input = COALESCE(solver_input, $2::jsonb) WHERE work_id = $1', [workId, JSON.stringify(input)]);
    const feedback = await invoke(2, solver, solverTool, input, 'Solve this exercise independently. Report assumptions, missing information and alternative interpretations. Do not grade a learner.');
    await database.pool.query('UPDATE exercise_preparations SET solver_feedback = $2::jsonb WHERE work_id = $1', [workId, JSON.stringify(feedback)]);
    const feedbackValid = Value.Check(feedbackSchema, feedback);
    await database.pool.query('UPDATE provider_attempts SET validation = $2 WHERE exercise_preparation_work_id = $1 AND attempt_number = 2 AND status = $3', [workId, feedbackValid ? 'accepted' : 'refused', 'received']);
    if (!feedbackValid) throw new Error('invalid_solver_feedback');
    const decision = await invoke(3, generator, decisionTool, { draft: initialItem, solverInput: input, feedback }, 'Decide once: keep, revise or hold. Explain your decision. Preserve target, revision and level. Do not turn recall into recognition or disclose the answer in the question. If a substantial problem remains unresolved, choose hold.');
    await database.pool.query('UPDATE exercise_preparations SET decision = $2::jsonb WHERE work_id = $1', [workId, JSON.stringify(decision)]);
    const decisionValid = Value.Check(decisionSchema, decision);
    await database.pool.query('UPDATE provider_attempts SET validation = $2 WHERE exercise_preparation_work_id = $1 AND attempt_number = 3 AND status = $3', [workId, decisionValid ? 'accepted' : 'refused', 'received']);
    if (!decisionValid) throw new Error('invalid_decision');
    const finalItem = { ...decision.item, status: 'validated' as const };
    const checks = validateExerciseItem(finalItem);
    const matchesDraft = finalItem.knowledgeTarget === initialItem.knowledgeTarget && String(finalItem.targetRevision) === String(initialItem.targetRevision) && finalItem.level === initialItem.level && finalItem.itemId === initialItem.itemId && (!work.difficulty_band || finalItem.difficultyBand === work.difficulty_band) && !(initialItem.memoryMeasurement === 'recall' && finalItem.memoryMeasurement !== 'recall');
    await database.pool.query('UPDATE exercise_preparations SET final_item = $2::jsonb, final_checks = $3::jsonb WHERE work_id = $1', [workId, JSON.stringify(decision.item), JSON.stringify({ ...checks, matchesDraft })]);
    if (decision.decision === 'hold' || decision.unresolvedSubstantialIssue) status = 'hold';
    else {
      if (!checks.valid || !matchesDraft) throw new Error('invalid_final_item');
      admitted = finalItem; status = 'admitted';
    }
  } catch (error) { failure = failureMessage(error); }
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [work.project_id, work.account_id]);
    const current = await client.query<{ status: string; lease_token: string | null }>('SELECT status, lease_token FROM work_items WHERE id = $1 FOR UPDATE', [workId]);
    const account = await client.query('SELECT id FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR SHARE', [work.account_id]);
    const snapshot = account.rowCount ? await readProjectSnapshot(client, work.account_id, work.project_id) : null;
    if (!snapshot || current.rows[0]?.status !== 'running' || current.rows[0].lease_token !== token) { await client.query('ROLLBACK'); return; }
    if (snapshot.roadmap?.status !== 'approved' || snapshot.roadmap.version !== work.roadmap_version) { status = 'failed'; failure = 'roadmap_changed'; admitted = null; }
    if (admitted) {
      const duplicate = await client.query(`SELECT 1 FROM exercise_preparations WHERE project_id = $1 AND item_id = $2 AND status = 'admitted'`, [work.project_id, admitted.itemId]);
      if (duplicate.rowCount) { status = 'failed'; failure = 'duplicate_item_id'; admitted = null; }
    }
    await client.query('UPDATE exercise_preparations SET status = $2, item_id = $3, failure = $4, final_item = COALESCE($5::jsonb, final_item), completed_at = $6 WHERE work_id = $1', [workId, status, admitted?.itemId ?? null, failure, admitted ? JSON.stringify(admitted) : null, now()]);
    if (admitted) {
      const continuation = await client.query<{ administration_request: { accountId: string; projectId: string; commandId: string; targetId: string; level: 1 | 2 | 3; sessionId: string | null; conceptId?: string; tutorTurnId?: string; causedBy?: string | null } | null }>('SELECT administration_request FROM exercise_preparations WHERE work_id=$1', [workId]);
      const request = continuation.rows[0]?.administration_request;
      if (request) {
        const input = { ...request, now: now(), preparationCompleted: true };
        const result = await administerExerciseInTransaction({ client, ...input, commandType: 'administer_exercise', payload: { targetId: input.targetId, level: input.level } }, input, false);
        if (result.kind !== 'completed') throw new Error('Prepared exercise could not be administered');
      }
    } else {
      // The Tutor already introduced an exercise that cannot exist: nothing is administered and the held messages are delivered.
      const abandoned = await client.query<{ administration_request: { sessionId: string | null; tutorTurnId?: string } | null }>('SELECT administration_request FROM exercise_preparations WHERE work_id=$1', [workId]);
      const request = abandoned.rows[0]?.administration_request;
      if (request?.tutorTurnId && request.sessionId) await releaseQueuedAfterUnavailableExercise(client, request.sessionId, now());
    }
    const next = await readProjectSnapshot(client, work.account_id, work.project_id);
    if (!next) throw new Error('Project unavailable');
    const event = await appendProjectEvent(client, { projectId: work.project_id, type: status === 'failed' ? 'exercise_preparation_failed' : 'exercise_preparation_completed', now: now(), causedBy: work.unlock_ordinal === null ? work.command_id : undefined, refs: { projectId: work.project_id, workId }, data: { ...next, asOfSeq: next.asOfSeq + 1 } });
    await client.query('UPDATE work_items SET status = $2, completed_seq = $3, completed_at = $4, outcome = $5::jsonb WHERE id = $1', [workId, status === 'failed' ? 'failed' : 'completed', event.seq, now(), JSON.stringify({ status, ...(failure ? { reason: failure } : {}) })]);
    await client.query('COMMIT');
  } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; } finally { client.release(); }
}
