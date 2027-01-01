import type { Pool } from 'pg';
import type { SetWebSearchRequest, WebResource, WebSearchIssue } from '@mentat/contract';
import { appendProjectEvent, completedReceipt, runCommand, storeCommand } from '@mentat/db';
import type { RoadmapProposalTarget, TargetExerciseState } from '@mentat/engine';
import type { WebSearchArgs } from '@mentat/llm';
import { searchWeb, validWebQuery } from './web-search';
import { approvedWords } from './public-search-terms';

export function webSearchOrigin(): string | null {
  const value = process.env.MENTAT_WEB_SEARCH_ORIGIN?.trim();
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.port && url.href === `${url.origin}/` && url.origin.length <= 512
    && /^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname) ? url.origin : null;
}

export function setWebSearch(pool: Pool, input: SetWebSearchRequest & { projectId: string; accountId: string; now: Date }) {
  const { projectId, accountId, commandId, now, ...payload } = input;
  const { provider, enabled, expectedVersion } = payload;
  return runCommand(pool, { projectId, accountId, commandId, now, commandType: 'set_web_search', payload }, async (scope) => {
    const conflict = { kind: 'conflict', conflictType: 'web_search_changed', factId: projectId, message: 'La preferenza o il motore è cambiato. Ricarica il progetto.' } as const;
    if (provider !== webSearchOrigin()) return conflict;
    const terms = enabled ? approvedWords(payload.publicTerms ?? '') : null;
    if (enabled && !terms) return { kind: 'invalid_request', message: 'Specifica le parole pubbliche autorizzate per la ricerca.' };
    const { client } = scope;
    const { rows } = await client.query<{ version: number }>('SELECT version FROM project_web_search WHERE project_id = $1', [projectId]);
    if ((rows[0]?.version ?? 0) !== expectedVersion) return conflict;
    const version = expectedVersion + 1;
    await client.query(`INSERT INTO project_web_search (project_id, provider, version, public_terms) VALUES ($1,$2,$3,$4)
      ON CONFLICT (project_id) DO UPDATE SET provider = EXCLUDED.provider, version = EXCLUDED.version, public_terms = EXCLUDED.public_terms`,
    [projectId, enabled ? provider : null, version, terms]);
    const refs = { projectId };
    const event = await appendProjectEvent(client, { projectId, now, causedBy: commandId, type: 'web_search_changed', refs, data: { provider, enabled, version } });
    const receipt = completedReceipt(input, refs, event.seq);
    await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}

export type WebRead = { webResources?: WebResource[]; webSearchIssue?: WebSearchIssue };

export async function searchForTurn(pool: Pool, input: {
  provider: string; version: number; turnId: string; projectId: string; now: Date; signal: AbortSignal;
  target: RoadmapProposalTarget | undefined; state: TargetExerciseState | undefined;
}, args: WebSearchArgs): Promise<WebRead> {
  const { target, state, signal, now, provider } = input;
  if (!target || !validWebQuery(args.query)) return { webSearchIssue: 'refused' };
  // Keep the grant stable until the search ends. If a writer already holds it, refuse this attempt:
  // waiting for an edit to roll back could send a late query on an old permission.
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const grant = await client.query<{ public_terms: string }>(`SELECT g.public_terms FROM project_web_search g JOIN projects p ON p.id = g.project_id
      JOIN tutor_turns t ON t.project_id = p.id AND t.account_id = p.account_id AND t.activation_version = p.activation_version
      JOIN learning_sessions s ON s.id = t.session_id AND s.status = 'active'
      JOIN accounts a ON a.id = t.account_id AND a.deactivated_at IS NULL AND NOT a.password_change_required
      WHERE g.project_id = $1 AND g.provider = $2 AND g.version = $3 AND t.id = $4 AND t.status = 'running' FOR SHARE OF g SKIP LOCKED`,
    [input.projectId, provider, input.version, input.turnId]);
    if (!grant.rowCount || provider !== webSearchOrigin()) return { webSearchIssue: 'refused' };
    // The Tutor selects words; it cannot supply the bytes sent to SearXNG, even from a short private note or a history read.
    const words = new Set(grant.rows[0]!.public_terms.split(' '));
    const selected = new Set(args.query.toLowerCase().split(/\s+/).filter(Boolean));
    for (const word of selected) if (!words.has(word)) return { webSearchIssue: 'refused' };
    const query = [...words].filter((word) => selected.has(word)).join(' ');
    if (!validWebQuery(query)) return { webSearchIssue: 'refused' };
    try {
      const webResources = await searchWeb({ endpoint: `${provider}/search`, query, type: args.type ?? 'any',
        language: args.language ?? 'it', recent: args.recent ?? false, now, signal, learningTarget: target.statement,
        level: state && state.nextLevel > 1 && state.lastOutcome?.outcome !== 'fail' ? 'advanced' : 'introductory' });
      return webResources.length ? { webResources } : { webSearchIssue: 'empty' };
    } catch {
      signal.throwIfAborted();
      return { webSearchIssue: 'unavailable' };
    }
  } finally {
    try { await client.query('ROLLBACK'); } finally { client.release(); }
  }
}
