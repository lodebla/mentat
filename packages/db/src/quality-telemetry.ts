import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { qualityRecords, TECHNICAL_RETENTION_MS, type CalibrationCase, type QualityFacts, type QualityItem, type QualityRecord, type QualityTarget } from '@mentat/engine';
import { authorizedAccounts, lockContents, type AuthorizedAccount, type ContentTelemetryContext } from './content-telemetry';
import { readCalibrationCases } from './tester-elo';
import { requestedOpeningsAfterErrors } from './tester-pool';

/**
 * The Quality level of the telemetry (§16.9; I14). A periodic work of the worker reads the facts already saved (answers with their
 * verdict, contestations, unlocks with reserve, targets learned, reports of artifacts, «Riformula» choices, model verifications, retired
 * items once their replacement settled) and prepares aggregates without texts, only for accounts whose Quality is authorized now (choice
 * completed, instance and learner, never minors or test accounts) and only for facts produced after those decisions. Every fact is
 * considered once: what was counted, sent or withdrawn never leaves again.
 *
 * A target leaves as its slug only while its project is not sensitive. The producers mark a project sensitive when they record a private
 * repository (G06, G07, G08), an attachment (G13) or an item generated with a personal context (migration 0065); this work adds the projects
 * in doubt. The mark is never removed, so the passage to the pseudonym is irreversible, also after the source is removed. Pseudonyms are
 * random, drawn once per installation and target (or item), with the correspondence only in this database.
 */
export type QualityTelemetryContext = ContentTelemetryContext;

/** Facts per kind and run: a backlog is drained over the following runs. */
const PREPARATION_BATCH = 200;

/** The decisions lock: a preference save takes it alone, a sending holds it shared from its consent check to the end of its request. */
export const TELEMETRY_DECISIONS_LOCK = 'mentat.telemetry.decisions';

/** A project whose facts may be prepared now (alias `p`): not archived, and no import still waiting for its producer's classification. */
const PREPARABLE_PROJECT = `
  COALESCE((SELECT l.transition FROM object_lifecycle_events l
            WHERE l.project_id = p.id AND l.object_type = 'project' AND l.object_id = p.id::text
            ORDER BY l.transition_order DESC LIMIT 1), 'restored') <> 'archived'
  AND NOT EXISTS (SELECT 1 FROM repository_imports wi WHERE wi.project_id = p.id AND wi.status IN ('accepted', 'running') AND NOT (wi.is_private OR wi.private))`;

const ARCHIVED_PROJECT = `(SELECT l.transition FROM object_lifecycle_events l
  WHERE l.project_id = k.project_id AND l.object_type = 'project' AND l.object_id = k.project_id::text ORDER BY l.transition_order DESC LIMIT 1) = 'archived'`;

/**
 * In doubt (alias `p`), the pseudonym: an import that ended without the producer's final classification (failed, cancelled, waiting for a
 * reference or a redirect), or an admitted item whose preparation did not record that no personal context reached it.
 */
const PROJECT_IN_DOUBT = `
  EXISTS (SELECT 1 FROM repository_imports di WHERE di.project_id = p.id AND di.status IN ('failed', 'cancelled', 'awaiting_reference', 'redirect_required'))
  OR EXISTS (SELECT 1 FROM exercise_preparations dp WHERE dp.project_id = p.id AND dp.status = 'admitted' AND dp.provenance->>'private' IS DISTINCT FROM 'false')`;

type SourceKind = 'evidence' | 'contestation' | 'rephrase' | 'unlock' | 'learned' | 'artifact_report' | 'verification' | 'retirement';

interface Fact {
  readonly kind: SourceKind;
  readonly sourceId: string;
  readonly accountId: string;
  readonly projectId: string | null;
  readonly seq: number;
}

/** The facts of one account and project, collected before they are aggregated. */
type GroupFacts = { -readonly [Kind in keyof QualityFacts]: QualityFacts[Kind][number][] };

interface ItemRow { item_id: string; level: number; band: string | null; type: string }

function covered(alias: string, seqColumn: string): string {
  return `JOIN unnest($1::uuid[], $2::bigint[]) AS c(account_id, since) ON c.account_id = p.account_id AND ${alias}.${seqColumn} > c.since`;
}

function notConsidered(kind: SourceKind, id: string): string {
  return `NOT EXISTS (SELECT 1 FROM quality_telemetry_sources qs WHERE qs.source_kind = '${kind}' AND qs.source_id = ${id})`;
}

async function readFacts(client: PoolClient, accounts: ReadonlyMap<string, AuthorizedAccount>) {
  const ids = [...accounts.keys()];
  const parameters = [ids, ids.map((id) => String(accounts.get(id)!.since)), PREPARATION_BATCH];
  const item = `x.item->>'itemId' AS item_id, (x.item->>'level')::int AS level, x.item->>'difficultyBand' AS band, COALESCE(x.item->>'type', 'unknown') AS type`;
  const [evidences, contestations, rephrases, concessions, reports, verifications, retirements] = await Promise.all([
    client.query<{ id: string; project_id: string; account_id: string; seq: string; exercise_id: string; target_id: string; target_revision: string; outcome: 'pass' | 'partial' | 'fail'; recall_outcome: string | null } & ItemRow>(
      `SELECT v.id, v.project_id, p.account_id, v.content_seq AS seq, x.id AS exercise_id, v.target_id, v.target_revision, v.outcome, v.recall_outcome, ${item}
       FROM exercise_evidences v JOIN exercise_administrations x ON x.id = v.exercise_id JOIN projects p ON p.id = v.project_id ${covered('v', 'content_seq')}
       WHERE ${notConsidered('evidence', 'v.id::text')} AND ${PREPARABLE_PROJECT}
       ORDER BY v.content_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; target_id: string; target_revision: string } & ItemRow>(
      `SELECT k.event_id AS id, k.project_id, p.account_id, k.content_seq AS seq, x.target_id, x.target_revision, ${item}
       FROM evidence_contestations k JOIN exercise_administrations x ON x.id = k.exercise_id JOIN projects p ON p.id = k.project_id ${covered('k', 'content_seq')}
       WHERE ${notConsidered('contestation', 'k.event_id::text')} AND ${PREPARABLE_PROJECT}
       ORDER BY k.content_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; choice: string }>(
      `SELECT e.id, e.project_id, p.account_id, e.content_seq AS seq, e.rephrase_choice AS choice
       FROM tutor_entries e JOIN projects p ON p.id = e.project_id ${covered('e', 'content_seq')}
       WHERE e.rephrase_choice IS NOT NULL AND ${notConsidered('rephrase', 'e.id::text')} AND ${PREPARABLE_PROJECT}
       ORDER BY e.content_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; fact_type: 'RelaxedUnlock' | 'TargetLearned'; fact: { reason?: string; targetId?: string; targetRevision?: string; scope?: { prerequisiteTargetRevisions?: { targetId: string; revision: string }[] } } }>(
      `SELECT lc.project_id || ':' || lc.fact_type || ':' || lc.fact_key AS id, lc.project_id, p.account_id, lc.quality_seq AS seq, lc.fact_type, lc.fact
       FROM learning_concessions lc JOIN projects p ON p.id = lc.project_id ${covered('lc', 'quality_seq')}
       WHERE lc.fact_type IN ('RelaxedUnlock', 'TargetLearned')
         AND NOT EXISTS (SELECT 1 FROM quality_telemetry_sources qs WHERE qs.source_kind IN ('unlock', 'learned') AND qs.source_id = lc.project_id || ':' || lc.fact_type || ':' || lc.fact_key)
         AND ${PREPARABLE_PROJECT}
       ORDER BY lc.quality_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; artifact_type: string; reason: string }>(
      `SELECT ev.id, ev.project_id, p.account_id, ev.quality_seq AS seq,
              COALESCE((SELECT a.type FROM static_artifacts a WHERE a.id = ev.chart_id), 'tutor_block') AS artifact_type, ev.value->>'reason' AS reason
       FROM artifact_events ev JOIN projects p ON p.id = ev.project_id ${covered('ev', 'quality_seq')}
       WHERE ev.kind = 'report' AND ${notConsidered('artifact_report', 'ev.id::text')} AND ${PREPARABLE_PROJECT}
       ORDER BY ev.quality_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string | null; account_id: string; seq: string; role: string; status: string }>(
      `SELECT mv.id, mv.project_id, mv.requested_by_account_id AS account_id, mv.quality_seq AS seq, mv.role, mv.status
       FROM model_verifications mv
       JOIN unnest($1::uuid[], $2::bigint[]) AS c(account_id, since) ON c.account_id = mv.requested_by_account_id AND mv.quality_seq > c.since
       WHERE mv.status NOT IN ('queued', 'running') AND ${notConsidered('verification', 'mv.id::text')}
         AND (mv.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id = mv.project_id AND p.account_id = mv.requested_by_account_id AND ${PREPARABLE_PROJECT}))
       ORDER BY mv.quality_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; item_id: string; reason: string; target_id: string; target_revision: string; level: number;
      band: string | null; type: string | null; replacement_status: string | null; replacement_decision: string | null; stops: string }>(
      `SELECT r.project_id || ':' || r.item_id AS id, r.project_id, p.account_id, r.quality_seq AS seq, r.item_id, r.reason, r.target_id, r.target_revision, r.level,
              ip.final_item->>'difficultyBand' AS band, ip.final_item->>'type' AS type, rp.status AS replacement_status, rp.decision->>'decision' AS replacement_decision,
              (SELECT count(*) FROM target_reviews tr WHERE tr.project_id = r.project_id AND tr.target_id = r.target_id AND tr.target_revision = r.target_revision AND tr.level = r.level) AS stops
       FROM exercise_item_retirements r JOIN projects p ON p.id = r.project_id ${covered('r', 'quality_seq')}
       LEFT JOIN exercise_preparations ip ON ip.work_id = r.work_id
       LEFT JOIN LATERAL (SELECT ep.status, ep.decision FROM exercise_preparations ep JOIN work_items w ON w.id = ep.work_id
                          WHERE ep.project_id = r.project_id AND ep.replaces_item_id = r.item_id ORDER BY w.accepted_seq DESC LIMIT 1) rp ON true
       WHERE (rp.status IS NULL OR rp.status <> 'pending') AND ${notConsidered('retirement', `r.project_id || ':' || r.item_id`)} AND ${PREPARABLE_PROJECT}
       ORDER BY r.quality_seq LIMIT $3`, parameters),
  ]);
  return {
    evidences: evidences.rows, contestations: contestations.rows, rephrases: rephrases.rows, concessions: concessions.rows,
    reports: reports.rows, verifications: verifications.rows, retirements: retirements.rows,
  };
}

/** The pseudonyms of these targets or items, drawn once and kept: never derived from what they stand for. */
async function pseudonyms(client: PoolClient, kind: 'target' | 'item', wanted: readonly { projectId: string; localId: string }[]): Promise<Map<string, string>> {
  const key = (projectId: string, localId: string) => `${projectId}\u0000${localId}`;
  const unique = [...new Map(wanted.map((entry) => [key(entry.projectId, entry.localId), entry])).values()];
  for (const entry of unique) {
    await client.query(
      'INSERT INTO quality_pseudonyms (project_id, kind, local_id, pseudonym) VALUES ($1, $2, $3, $4) ON CONFLICT (project_id, kind, local_id) DO NOTHING',
      [entry.projectId, kind, entry.localId, randomBytes(16).toString('hex')],
    );
  }
  const rows = await client.query<{ project_id: string; local_id: string; pseudonym: string }>(
    `SELECT q.project_id, q.local_id, q.pseudonym FROM quality_pseudonyms q
     JOIN unnest($1::uuid[], $2::text[]) AS w(project_id, local_id) ON w.project_id = q.project_id AND w.local_id = q.local_id WHERE q.kind = $3`,
    [unique.map((entry) => entry.projectId), unique.map((entry) => entry.localId), kind],
  );
  return new Map(rows.rows.map((row) => [key(row.project_id, row.local_id), row.pseudonym]));
}

/** The projects among these whose targets leave only as pseudonyms; a project found in doubt is marked for good here. */
async function sensitiveProjects(client: PoolClient, projectIds: readonly string[]): Promise<Set<string>> {
  if (projectIds.length === 0) return new Set();
  await client.query(
    `INSERT INTO quality_sensitive_projects (project_id, reason)
     SELECT p.id, 'doubt' FROM projects p WHERE p.id = ANY($1::uuid[]) AND (${PROJECT_IN_DOUBT})
     ON CONFLICT (project_id) DO NOTHING`, [projectIds]);
  const rows = await client.query<{ project_id: string }>('SELECT project_id FROM quality_sensitive_projects WHERE project_id = ANY($1::uuid[])', [projectIds]);
  return new Set(rows.rows.map((row) => row.project_id));
}

/** Names the targets of these projects: the slug of a project that is not sensitive, otherwise its target's pseudonym. */
async function targetNamer(client: PoolClient, wanted: readonly { projectId: string; targetId: string }[]) {
  const sensitive = await sensitiveProjects(client, [...new Set(wanted.map((entry) => entry.projectId))]);
  const hidden = await pseudonyms(client, 'target', wanted.filter((entry) => sensitive.has(entry.projectId)).map((entry) => ({ projectId: entry.projectId, localId: entry.targetId })));
  return (projectId: string, targetId: string): QualityTarget => sensitive.has(projectId)
    ? { kind: 'pseudonym', id: hidden.get(`${projectId}\u0000${targetId}`)! }
    : { kind: 'slug', id: targetId };
}

/** Prepares the aggregates of the facts not yet considered. Returns how many preparations may now be sent. */
export async function prepareQualityAggregates(pool: Pool, context: QualityTelemetryContext): Promise<number> {
  const accounts = await authorizedAccounts(pool, context, 'quality');
  if (accounts.size === 0) return 0;
  const client = await pool.connect();
  try {
    // Read committed after the account locks of the targeted erasure: a fact erased before is not seen, an erasure after sees what is prepared.
    await client.query('BEGIN');
    await lockContents(client, accounts.keys());
    const found = await readFacts(client, accounts);

    const facts: Fact[] = [];
    const fact = (kind: SourceKind, row: { id: string; project_id: string | null; account_id: string; seq: string }) => {
      facts.push({ kind, sourceId: row.id, accountId: row.account_id, projectId: row.project_id, seq: Number(row.seq) });
    };
    const targets = [
      ...found.evidences, ...found.contestations, ...found.retirements,
    ].map((row) => ({ projectId: row.project_id, targetId: row.target_id }));
    for (const row of found.concessions) {
      if (row.fact_type === 'TargetLearned' && row.fact.targetId) targets.push({ projectId: row.project_id, targetId: row.fact.targetId });
      for (const prerequisite of row.fact_type === 'RelaxedUnlock' ? row.fact.scope?.prerequisiteTargetRevisions ?? [] : []) targets.push({ projectId: row.project_id, targetId: prerequisite.targetId });
    }
    // A project in doubt is marked as soon as any of its facts is prepared, even one that names no target: the mark never waits for a slug.
    const factRows: readonly (readonly { readonly project_id: string | null }[])[] = [
      found.evidences, found.contestations, found.rephrases, found.concessions, found.reports, found.verifications, found.retirements];
    const withFacts = factRows.flatMap((rows) => rows.flatMap((row) => (row.project_id ? [row.project_id] : [])));
    await sensitiveProjects(client, [...new Set(withFacts)]);
    const target = await targetNamer(client, targets);
    const items = await pseudonyms(client, 'item', [...found.evidences, ...found.contestations, ...found.retirements].map((row) => ({ projectId: row.project_id, localId: row.item_id })));
    const itemOf = (projectId: string, row: ItemRow): QualityItem => ({ pseudonym: items.get(`${projectId}\u0000${row.item_id}`)!, level: row.level, band: row.band, type: row.type });

    // One group of facts per account and project (a verification may belong to no project).
    const groups = new Map<string, { accountId: string; projectId: string | null; facts: GroupFacts; members: Fact[] }>();
    const group = (accountId: string, projectId: string | null): GroupFacts => {
      const id = `${accountId}\u0000${projectId ?? ''}`;
      const existing = groups.get(id);
      if (existing) return existing.facts;
      const facts: GroupFacts = { outcomes: [], measures: [], unlocks: [], rephrases: [], reports: [], verifications: [], predictions: [], poolItems: [] };
      groups.set(id, { accountId, projectId, facts, members: [] });
      return facts;
    };

    const evidenceExercises = new Map<string, Set<string>>();
    for (const row of found.evidences) {
      fact('evidence', row);
      const named = target(row.project_id, row.target_id);
      const facts = group(row.account_id, row.project_id);
      facts.outcomes.push({ target: named, targetRevision: row.target_revision, item: itemOf(row.project_id, row), outcome: row.outcome });
      facts.measures.push({ target: named, targetRevision: row.target_revision, fact: 'attempt', recall: row.recall_outcome === 'success' || row.recall_outcome === 'failure' ? row.recall_outcome : null });
      evidenceExercises.set(row.project_id, (evidenceExercises.get(row.project_id) ?? new Set()).add(row.exercise_id));
    }
    for (const row of found.contestations) {
      fact('contestation', row);
      group(row.account_id, row.project_id).outcomes.push({ target: target(row.project_id, row.target_id), targetRevision: row.target_revision, item: itemOf(row.project_id, row), outcome: 'contested' });
    }
    for (const row of found.rephrases) {
      fact('rephrase', row);
      group(row.account_id, row.project_id).rephrases.push({ choice: row.choice });
    }
    for (const row of found.concessions) {
      const facts = group(row.account_id, row.project_id);
      if (row.fact_type === 'TargetLearned') {
        fact('learned', row);
        if (row.fact.targetId && row.fact.targetRevision) facts.measures.push({ target: target(row.project_id, row.fact.targetId), targetRevision: row.fact.targetRevision, fact: 'learned' });
      } else {
        fact('unlock', row);
        for (const prerequisite of row.fact.scope?.prerequisiteTargetRevisions ?? []) {
          facts.unlocks.push({ target: target(row.project_id, prerequisite.targetId), targetRevision: prerequisite.revision, reason: row.fact.reason ?? 'unknown' });
        }
      }
    }
    for (const row of found.reports) {
      fact('artifact_report', row);
      group(row.account_id, row.project_id).reports.push({ artifactType: row.artifact_type, reason: row.reason === 'wrong' ? 'wrong' : 'not_working' });
    }
    for (const row of found.verifications) {
      fact('verification', row);
      group(row.account_id, row.project_id).verifications.push({ role: row.role, status: row.status });
    }

    // The comparison of predictions and outcomes, for the answers counted here only.
    for (const [projectId, exercises] of evidenceExercises) {
      const cases = await readCalibrationCases(client, projectId, '');
      const accountId = found.evidences.find((row) => row.project_id === projectId)!.account_id;
      const counted: CalibrationCase[] = [...exercises].flatMap((exerciseId) => { const entry = cases.get(exerciseId); return entry ? [entry] : []; });
      group(accountId, projectId).predictions.push(...counted);
    }

    // A retired item once its replacement settled: what replaced it, the stops of its target and the sizes of what it was observed on.
    const retiredProjects = [...new Set(found.retirements.map((row) => row.project_id))];
    for (const projectId of retiredProjects) {
      const observed = await client.query<{ item_id: string; target_id: string; target_revision: string; outcome: string; answered_at: Date; contested: boolean }>(
        `SELECT x.item->>'itemId' AS item_id, v.target_id, v.target_revision, v.outcome, v.answered_at,
                EXISTS (SELECT 1 FROM evidence_contestations k WHERE k.evidence_id = v.id) AS contested
         FROM exercise_evidences v JOIN exercise_administrations x ON x.id = v.exercise_id WHERE v.project_id = $1`, [projectId]);
      const clarifications = await client.query<{ item_id: string; n: string }>(
        `SELECT a.item->>'itemId' AS item_id, count(*) AS n FROM exercise_clarifications c JOIN exercise_administrations a ON a.id = c.exercise_id
         WHERE c.project_id = $1 GROUP BY 1`, [projectId]);
      const valid = observed.rows.filter((row) => !row.contested);
      const openings = await requestedOpeningsAfterErrors(client, projectId, valid.filter((row) => row.outcome !== 'pass')
        .map((row) => ({ itemId: row.item_id, targetId: row.target_id, targetRevision: row.target_revision, answeredAt: row.answered_at.getTime() })));
      for (const row of found.retirements.filter((entry) => entry.project_id === projectId)) {
        fact('retirement', row);
        const own = valid.filter((entry) => entry.item_id === row.item_id);
        const outcome = row.replacement_status === null ? null
          : row.replacement_status === 'admitted' ? (row.replacement_decision === 'revise' ? 'revise' : 'keep')
          : row.replacement_status === 'hold' ? 'hold' : 'failed';
        group(row.account_id, projectId).poolItems.push({
          target: target(projectId, row.target_id), targetRevision: row.target_revision,
          item: itemOf(projectId, { item_id: row.item_id, level: row.level, band: row.band, type: row.type ?? 'unknown' }),
          retirementReason: row.reason, replacementOutcome: outcome, targetReviewStops: Number(row.stops),
          signals: [
            { kind: 'evidences', n: own.length },
            { kind: 'passes', n: own.filter((entry) => entry.outcome === 'pass').length },
            { kind: 'contested', n: observed.rows.filter((entry) => entry.item_id === row.item_id && entry.contested).length },
            { kind: 'requested_openings', n: openings.get(row.item_id) ?? 0 },
            { kind: 'clarifications', n: Number(clarifications.rows.find((entry) => entry.item_id === row.item_id)?.n ?? 0) },
          ],
        });
      }
    }
    for (const entry of facts) groups.get(`${entry.accountId}\u0000${entry.projectId ?? ''}`)!.members.push(entry);

    const collectedAt = context.now;
    const expiresAt = new Date(collectedAt.getTime() + TECHNICAL_RETENTION_MS);
    let prepared = 0;
    for (const { accountId, projectId, facts: groupFacts, members } of groups.values()) {
      const records = qualityRecords(groupFacts);
      let preparationId: string | null = null;
      if (records.length > 0) {
        preparationId = randomUUID();
        const stamped = records.map((record) => ({ ...record, copyId: preparationId, collectedAt: collectedAt.toISOString(), expiresAt: expiresAt.toISOString() }));
        await client.query(
          `INSERT INTO quality_telemetry_preparations (id, account_id, project_id, first_seq, records, collected_at, expires_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
          [preparationId, accountId, projectId, Math.min(...members.map((member) => member.seq)), JSON.stringify(stamped), collectedAt, expiresAt],
        );
        prepared++;
      }
      await client.query(
        `INSERT INTO quality_telemetry_sources (source_kind, source_id, account_id, project_id, preparation_id)
         SELECT kind, id, $3, $4, $5 FROM unnest($1::text[], $2::text[]) AS s(kind, id) ON CONFLICT (source_kind, source_id) DO NOTHING`,
        [members.map((member) => member.kind), members.map((member) => member.sourceId), accountId, projectId, preparationId],
      );
    }
    await client.query('COMMIT');
    return prepared;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Sends what the current decisions still allow, in one transaction that holds the decisions lock (shared) and the account locks of the targeted
 * erasure from the consent check to the end of the request: a revocation or an erasure either commits before (and the preparation is withdrawn,
 * never sent) or waits for the request and then sees it sent. Preparations of accounts no longer authorized, or of facts the current decisions do
 * not cover, are withdrawn and their facts stay considered; those of an archived project are withdrawn and their facts wait for a restore. A target
 * of a project that became sensitive meanwhile is renamed by its pseudonym before it leaves. `send` returns true only for a 2xx answer.
 */
export async function sendQualityAggregates(
  pool: Pool, context: QualityTelemetryContext, limit: number, send: (records: readonly QualityRecord[]) => Promise<boolean>,
): Promise<{ readonly sent: number; readonly delivered: boolean }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', [TELEMETRY_DECISIONS_LOCK]);
    // At the expiry nothing is sent any more and nothing is kept but the facts' identifiers, so that none of them leaves again.
    await client.query('DELETE FROM quality_telemetry_preparations WHERE expires_at <= $1', [context.now]);
    const accounts = await authorizedAccounts(client, context, 'quality');
    const pending = await client.query<{ account_id: string }>('SELECT DISTINCT account_id FROM quality_telemetry_preparations WHERE sent_at IS NULL');
    await lockContents(client, new Set([...accounts.keys(), ...pending.rows.map((row) => row.account_id)]));
    const ids = [...accounts.keys()];
    await client.query(
      `DELETE FROM quality_telemetry_preparations k WHERE k.sent_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM unnest($1::uuid[], $2::bigint[]) AS c(account_id, since) WHERE c.account_id = k.account_id AND k.first_seq > c.since)`,
      [ids, ids.map((id) => String(accounts.get(id)!.since))]);
    // Archived: the facts wait for a restore (the archive closes the open work of the project, R14; it takes no lock of the telemetry).
    const archived = `SELECT k.id FROM quality_telemetry_preparations k WHERE k.sent_at IS NULL AND k.project_id IS NOT NULL AND ${ARCHIVED_PROJECT}`;
    await client.query(`DELETE FROM quality_telemetry_sources WHERE preparation_id IN (${archived})`);
    await client.query(`DELETE FROM quality_telemetry_preparations WHERE id IN (${archived})`);
    const batch = await client.query<{ id: string; project_id: string | null; records: QualityRecord[] }>(
      'SELECT id, project_id, records FROM quality_telemetry_preparations WHERE sent_at IS NULL ORDER BY first_seq, id LIMIT $1', [limit]);
    if (batch.rows.length === 0) {
      await client.query('COMMIT');
      return { sent: 0, delivered: true };
    }

    // A target of a project that became sensitive after its preparation leaves under its pseudonym: a slug leaves only while the project is not sensitive.
    const slugged = batch.rows.flatMap((row) => (row.project_id ? row.records.flatMap((record) => {
      const named = record.target as QualityTarget | undefined;
      return named?.kind === 'slug' ? [{ projectId: row.project_id!, targetId: named.id }] : [];
    }) : []));
    if (slugged.length > 0) {
      const target = await targetNamer(client, slugged);
      for (const row of batch.rows) {
        if (!row.project_id) continue;
        const renamed = row.records.map((record) => {
          const named = record.target as QualityTarget | undefined;
          return named?.kind === 'slug' ? { ...record, target: target(row.project_id!, named.id) } : record;
        });
        if (JSON.stringify(renamed) !== JSON.stringify(row.records)) {
          row.records = renamed;
          await client.query('UPDATE quality_telemetry_preparations SET records = $2::jsonb WHERE id = $1', [row.id, JSON.stringify(renamed)]);
        }
      }
    }

    const delivered = await send(batch.rows.flatMap((row) => row.records));
    if (delivered) {
      await client.query('UPDATE quality_telemetry_preparations SET sent_at = $2 WHERE id = ANY($1::uuid[])', [batch.rows.map((row) => row.id), context.now]);
    }
    await client.query('COMMIT');
    return { sent: delivered ? batch.rows.length : 0, delivered };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Which facts of a considered source still exist (alias `s`). */
const SOURCE_EXISTS = `CASE s.source_kind
      WHEN 'evidence' THEN EXISTS (SELECT 1 FROM exercise_evidences f WHERE f.id::text = s.source_id)
      WHEN 'contestation' THEN EXISTS (SELECT 1 FROM evidence_contestations f WHERE f.event_id::text = s.source_id)
      WHEN 'rephrase' THEN EXISTS (SELECT 1 FROM tutor_entries f WHERE f.id::text = s.source_id)
      WHEN 'artifact_report' THEN EXISTS (SELECT 1 FROM artifact_events f WHERE f.id::text = s.source_id)
      WHEN 'verification' THEN EXISTS (SELECT 1 FROM model_verifications f WHERE f.id::text = s.source_id)
      WHEN 'retirement' THEN EXISTS (SELECT 1 FROM exercise_item_retirements f WHERE f.project_id || ':' || f.item_id = s.source_id)
      ELSE EXISTS (SELECT 1 FROM learning_concessions f WHERE f.project_id || ':' || f.fact_type || ':' || f.fact_key = s.source_id) END`;

/**
 * Targeted erasure, under the account lock its caller holds (the sending holds it too, so no request is in flight): every preparation of the
 * projects not yet sent goes, and its facts stay considered, so nothing of the project leaves later than the erasure; a sent one keeps only its
 * identifier, account and expiry, for a deletion request. The identifiers of facts that no longer exist go too (all of an erased project).
 */
export async function eraseQualityAggregates(client: PoolClient, input: { readonly projectIds: readonly string[]; readonly wholeProject: boolean; readonly now: Date }): Promise<void> {
  await client.query('DELETE FROM quality_telemetry_preparations WHERE project_id = ANY($1::uuid[]) AND sent_at IS NULL', [input.projectIds]);
  await client.query(
    'UPDATE quality_telemetry_preparations SET records = NULL, project_id = NULL, erased_at = $2 WHERE project_id = ANY($1::uuid[]) AND sent_at IS NOT NULL',
    [input.projectIds, input.now]);
  await client.query(
    `DELETE FROM quality_telemetry_sources s WHERE s.project_id = ANY($1::uuid[]) AND ($2::boolean OR NOT ${SOURCE_EXISTS})`,
    [input.projectIds, input.wholeProject]);
}
