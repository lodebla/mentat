import { randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

/** Returns the stable, database-backed identity used as OpenAI's agent host ID. */
export async function getOrCreateChatGPTAgentHostId(pool: Pool): Promise<string> {
  const inserted = await pool.query<{ chatgpt_agent_host_id: string }>(
    `INSERT INTO instance_identity (singleton, chatgpt_agent_host_id)
     VALUES (true, $1)
     ON CONFLICT (singleton) DO NOTHING
     RETURNING chatgpt_agent_host_id`,
    [randomUUID()],
  );
  if (inserted.rows[0]) return inserted.rows[0].chatgpt_agent_host_id;

  const existing = await pool.query<{ chatgpt_agent_host_id: string }>(
    'SELECT chatgpt_agent_host_id FROM instance_identity WHERE singleton = true',
  );
  const agentHostId = existing.rows[0]?.chatgpt_agent_host_id;
  if (!agentHostId) throw new Error('The ChatGPT agent host identity could not be initialized.');
  return agentHostId;
}
