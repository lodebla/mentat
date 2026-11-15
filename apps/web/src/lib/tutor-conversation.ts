import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { ModelConfigurationRequestSchema, type ModelConfigurationRequest } from '@mentat/contract';
import { appendProjectEvent, getModelConfiguration, listActiveModelConfigurations, readConversation } from '@mentat/db';
import { costOfInvocation } from '@mentat/engine';
import { createPiModelSession, runTutorAgent } from '@mentat/llm';
import { readProviderSecrets } from '../../../worker/src/provider-verifications';
import type { WebRuntime } from './runtime';

export async function processTutorTurn(runtime: WebRuntime, turnId: string): Promise<void> {
  const pool = runtime.database.pool;
  const claim = await pool.query<{ project_id: string; session_id: string; account_id: string; activation_version: number; node_id: string }>(
    `UPDATE tutor_turns t SET status = 'running' FROM learning_sessions s
     WHERE t.id = $1 AND t.status = 'accepted' AND s.id = t.session_id
     RETURNING t.project_id, t.session_id, t.account_id, t.activation_version, s.node_id`, [turnId],
  );
  const turn = claim.rows[0];
  if (!turn) return;
  let attemptId: string | undefined;
  try {
    const active = (await listActiveModelConfigurations(pool)).find((entry) => entry.role === 'tutor');
    if (!active || active.verificationStatus === 'unsuitable') throw new Error('Tutor model is not available.');
    const record = await getModelConfiguration(pool, 'tutor', active.modelConfigId);
    if (!record) throw new Error('Tutor configuration not found.');
    const configuration = { role: record.role, provider: record.provider, api: record.api, accessMode: record.accessMode, model: record.model, endpointCredentialId: record.endpointCredentialId, apiKeyCredentialId: record.apiKeyCredentialId, parameters: record.parameters };
    if (!Value.Check(ModelConfigurationRequestSchema, configuration)) throw new Error('Invalid tutor model configuration.');
    const modelConfiguration = configuration as ModelConfigurationRequest;
    const secrets = await readProviderSecrets(runtime.vault, modelConfiguration, turn.account_id, () => runtime.clock.now());
    const session = createPiModelSession({ configuration: modelConfiguration, endpoint: secrets.endpoint, apiKey: secrets.apiKey });
    const conversation = await readConversation(pool, turn.project_id);
    const prior = await pool.query<{ action: string }>("SELECT action FROM tutor_entries WHERE session_id = $1 AND author = 'tutor' ORDER BY seq DESC", [turn.session_id]);
    let consecutiveExplains = 0;
    for (const entry of prior.rows) { if (entry.action !== 'explain') break; consecutiveExplains++; }
    attemptId = randomUUID();
    await pool.query("INSERT INTO provider_attempts (id, tutor_turn_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, cost_provenance) VALUES ($1,$2,$2,$2,$3,'tutor',1,'sending',$4,'unknown')", [attemptId, turnId, record.modelConfigId, runtime.clock.now()]);
    const start = performance.now();
    const action = await runTutorAgent({ session, context: conversation, conceptId: turn.node_id, consecutiveExplains, onMessage: async (message) => {
      const usage = message.usage;
      const tokenUsage = usage ? { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite } : undefined;
      const cost = costOfInvocation({ attemptClass: 'received', accessMode: modelConfiguration.accessMode, ...(tokenUsage ? { usage: tokenUsage } : {}), ...(session.catalogPrice ? { catalogPrice: session.catalogPrice } : {}) });
      await pool.query("UPDATE provider_attempts SET status='received', attempt_class='received', completed_at=$2, duration_ms=$3, token_usage=$4::jsonb, cost_usd=$5, cost_provenance=$6 WHERE id=$1", [attemptId, runtime.clock.now(), Math.round(performance.now() - start), JSON.stringify(tokenUsage ?? null), cost.usd, cost.provenance]);
    } });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const focus = await client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id=$1 FOR UPDATE', [turn.project_id]);
      const stillActive = await client.query("SELECT 1 FROM learning_sessions WHERE id=$1 AND status='active'", [turn.session_id]);
      if (focus.rows[0]?.activation_version !== turn.activation_version || !stillActive.rowCount) {
        await client.query("UPDATE tutor_turns SET status='failed', completed_at=$2 WHERE id=$1", [turnId, runtime.clock.now()]);
        await client.query('COMMIT');
        return;
      }
      const seq = await client.query<{ seq: number }>('SELECT (COALESCE(max(seq),0)+1)::int AS seq FROM project_events WHERE project_id=$1', [turn.project_id]);
      const entryId = randomUUID();
      const options = action.action === 'ask' && 'response' in action.args && action.args.response.kind === 'choice' ? action.args.response.options : null;
      await client.query("INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text, action, options) VALUES ($1,$2,$3,$4,$5,'tutor',$6,$7,$8::jsonb)", [entryId, turn.session_id, turn.project_id, turnId, seq.rows[0]!.seq, action.args.presentation.message, action.action, options === null ? null : JSON.stringify(options)]);
      await client.query("UPDATE tutor_turns SET status='completed', completed_at=$2 WHERE id=$1", [turnId, runtime.clock.now()]);
      await appendProjectEvent(client, { projectId: turn.project_id, sessionId: turn.session_id, type: 'conversation_updated', now: runtime.clock.now(), refs: { projectId: turn.project_id, sessionId: turn.session_id, turnId, entryId }, data: await readConversation(client, turn.project_id) });
      await client.query('COMMIT');
    } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  } catch (error) {
    console.error('Tutor turn failed:', error);
    if (attemptId) await pool.query("UPDATE provider_attempts SET status='failed', attempt_class='failed', completed_at=$2 WHERE id=$1 AND status='sending'", [attemptId, runtime.clock.now()]);
    await pool.query("UPDATE tutor_turns SET status='failed', completed_at=$2 WHERE id=$1 AND status='running'", [turnId, runtime.clock.now()]);
  }
}
