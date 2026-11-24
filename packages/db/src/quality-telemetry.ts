import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { qualityReport, TECHNICAL_RETENTION_MS, type QualityItem, type QualityRecord, type QualityReportInput, type QualityTarget } from '@mentat/engine';
import { authorizedAccounts, lockContents, type AuthorizedAccount, type ContentTelemetryContext, type TelemetryHeldObject } from './content-telemetry';
import { readCalibrationCases } from './tester-elo';
import { requestedOpeningsAfterErrors } from './tester-pool';

/**
 * The Quality level of the telemetry (§16.9; I14). A periodic work of the worker reads the facts already saved (answers with their verdict
 * and the prediction made before them, contestations, unlocks with reserve, targets learned, reports of artifacts, «Riformula» choices, model
 * verifications, retired items once their replacement settled) of the accounts whose Quality is authorized now (choice completed, instance
 * and learner, never minors or test accounts), produced after those decisions, and builds one report of the instance: groups behind at least
 * `minimumLearners` distinct learners (`engine/quality-telemetry.ts`). Every fact is marked once, with its group, the first time it is read;
 * the threshold is evaluated in SQL on every waiting mark, so facts below it never hold back the reading of newer ones. They wait for a later
 * report, at most 90 days. A fact counted once never leaves again.
 *
 * A target leaves as its slug only while its project is not sensitive. The producers mark a project sensitive when they record a private
 * repository (G06, G07, G08), an attachment (G13) or an item generated with a personal context (migration 0065); this work adds the projects
 * in doubt. The mark is never removed. The pseudonym of a target is random and stable, drawn once; an item gets a new random pseudonym in every
 * report, so nothing sent before a project became sensitive comes back afterwards.
 *
 * Locks, always in this order: the decisions lock (shared; a preference save takes it alone, before the row of its account), then the account
 * locks of the targeted erasure (`mentat.contents.<id>`, sorted) of the accounts of the facts at hand, then Quality rows. No request to the
 * collector runs inside a transaction: the report is reserved under the locks, sent outside them, and confirmed under them again. An erasure or
 * a revocation committed in between turns the report into a reference for a deletion request, like I13.
 */
export type QualityTelemetryContext = ContentTelemetryContext & {
  /** The minimum of distinct learners behind every group that leaves (`qualityMinimumLearners`). */
  readonly minimumLearners: number;
  /** Facts read per kind and step (`qualityReadBatch`). */
  readonly readBatch: number;
};

/** A reservation still unconfirmed after this long belongs to a run that died: its facts wait again. */
const STALE_RESERVATION_MS = 60 * 60 * 1_000;

/** The decisions lock: a preference save takes it alone, the Quality work shared around its consent checks. */
export const TELEMETRY_DECISIONS_LOCK = 'mentat.telemetry.decisions';

/** A project whose facts may be reported now (alias `p`): not archived, and no import still waiting for its producer's classification. */
const PREPARABLE_PROJECT = `
  COALESCE((SELECT l.transition FROM object_lifecycle_events l
            WHERE l.project_id = p.id AND l.object_type = 'project' AND l.object_id = p.id::text
            ORDER BY l.transition_order DESC LIMIT 1), 'restored') <> 'archived'
  AND NOT EXISTS (SELECT 1 FROM repository_imports wi WHERE wi.project_id = p.id AND wi.status IN ('accepted', 'running') AND NOT (wi.is_private OR wi.private))`;

/**
 * In doubt (alias `p`), the pseudonym: an import that ended without the producer's final classification (failed, cancelled, waiting for a
 * reference or a redirect), or an admitted item whose preparation did not record that no personal context reached it.
 */
const PROJECT_IN_DOUBT = `
  EXISTS (SELECT 1 FROM repository_imports di WHERE di.project_id = p.id AND di.status IN ('failed', 'cancelled', 'awaiting_reference', 'redirect_required'))
  OR EXISTS (SELECT 1 FROM exercise_preparations dp WHERE dp.project_id = p.id AND dp.status = 'admitted' AND dp.provenance->>'private' IS DISTINCT FROM 'false')`;

type SourceKind = 'evidence' | 'prediction' | 'contestation' | 'rephrase' | 'unlock' | 'learned' | 'artifact_report' | 'verification' | 'retirement';

interface ItemRow { item_id: string; level: number; band: string | null; type: string }

const factId = (kind: SourceKind, sourceId: string) => `${kind}\u0000${sourceId}`;

/** Which facts to read: those of these accounts never marked, the oldest first; or the facts chosen for a report, by identifier. */
type Selection =
  | { readonly kind: 'unseen'; readonly accounts: ReadonlyMap<string, AuthorizedAccount>; readonly batch: number }
  | { readonly kind: 'chosen'; readonly ids: readonly string[]; readonly evidences: readonly string[]; readonly predictions: readonly string[]; readonly projectIds: readonly string[] };

async function readFacts(client: PoolClient, selection: Selection) {
  const unseen = selection.kind === 'unseen';
  const accountIds = unseen ? [...selection.accounts.keys()] : [];
  // Unseen: $1 accounts, $2 their positions, $3 the batch. Chosen: $1 identifiers, $2 their projects (and for the answers $3, $4).
  const parameters = selection.kind === 'unseen'
    ? [accountIds, accountIds.map((id) => String(selection.accounts.get(id)!.since)), selection.batch]
    : [selection.ids, selection.projectIds];
  const scope = (alias: string, seq: string) => (unseen
    ? `JOIN unnest($1::uuid[], $2::bigint[]) AS c(account_id, since) ON c.account_id = p.account_id AND ${alias}.${seq} > c.since` : '');
  const which = (kinds: readonly SourceKind[], alias: string, id: string) => (unseen
    ? `NOT EXISTS (SELECT 1 FROM quality_telemetry_sources qs WHERE qs.source_kind IN (${kinds.map((kind) => `'${kind}'`).join(', ')}) AND qs.source_id = ${id}) AND ${PREPARABLE_PROJECT}`
    : `${alias}.project_id = ANY($2::uuid[]) AND ${id} = ANY($1::text[])`);
  const order = (alias: string, seq: string) => (unseen ? `ORDER BY ${alias}.${seq} LIMIT $3` : '');
  const item = `x.item->>'itemId' AS item_id, (x.item->>'level')::int AS level, x.item->>'difficultyBand' AS band, COALESCE(x.item->>'type', 'unknown') AS type`;
  const [evidences, contestations, rephrases, concessions, reports, verifications, retirements] = await Promise.all([
    client.query<{ id: string; project_id: string; account_id: string; seq: string; exercise_id: string; target_id: string; target_revision: string;
      outcome: 'pass' | 'partial' | 'fail'; recall_outcome: string | null; evidence_open: boolean; prediction_open: boolean } & ItemRow>(
      `SELECT v.id, v.project_id, p.account_id, v.content_seq AS seq, x.id AS exercise_id, v.target_id, v.target_revision, v.outcome, v.recall_outcome, ${item},
              ${unseen ? 'true AS evidence_open, true AS prediction_open' : 'v.id::text = ANY($3::text[]) AS evidence_open, v.id::text = ANY($4::text[]) AS prediction_open'}
       FROM exercise_evidences v JOIN exercise_administrations x ON x.id = v.exercise_id JOIN projects p ON p.id = v.project_id ${scope('v', 'content_seq')}
       WHERE ${which(['evidence'], 'v', 'v.id::text')} ${order('v', 'content_seq')}`,
      selection.kind === 'unseen' ? parameters : [...parameters, selection.evidences, selection.predictions]),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; target_id: string; target_revision: string } & ItemRow>(
      `SELECT k.event_id AS id, k.project_id, p.account_id, k.content_seq AS seq, x.target_id, x.target_revision, ${item}
       FROM evidence_contestations k JOIN exercise_administrations x ON x.id = k.exercise_id JOIN projects p ON p.id = k.project_id ${scope('k', 'content_seq')}
       WHERE ${which(['contestation'], 'k', 'k.event_id::text')} ${order('k', 'content_seq')}`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; choice: string }>(
      `SELECT e.id, e.project_id, p.account_id, e.content_seq AS seq, e.rephrase_choice AS choice
       FROM tutor_entries e JOIN projects p ON p.id = e.project_id ${scope('e', 'content_seq')}
       WHERE e.rephrase_choice IS NOT NULL AND ${which(['rephrase'], 'e', 'e.id::text')} ${order('e', 'content_seq')}`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; fact_type: 'RelaxedUnlock' | 'TargetLearned'; fact: { reason?: string; targetId?: string; targetRevision?: string } }>(
      `SELECT lc.project_id || ':' || lc.fact_type || ':' || lc.fact_key AS id, lc.project_id, p.account_id, lc.quality_seq AS seq, lc.fact_type, lc.fact
       FROM learning_concessions lc JOIN projects p ON p.id = lc.project_id ${scope('lc', 'quality_seq')}
       WHERE lc.fact_type IN ('RelaxedUnlock', 'TargetLearned') AND ${which(['unlock', 'learned'], 'lc', `lc.project_id || ':' || lc.fact_type || ':' || lc.fact_key`)}
       ${order('lc', 'quality_seq')}`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; artifact_type: string; reason: string }>(
      `SELECT ev.id, ev.project_id, p.account_id, ev.quality_seq AS seq,
              COALESCE((SELECT a.type FROM static_artifacts a WHERE a.id = ev.chart_id), 'tutor_block') AS artifact_type, ev.value->>'reason' AS reason
       FROM artifact_events ev JOIN projects p ON p.id = ev.project_id ${scope('ev', 'quality_seq')}
       WHERE ev.kind = 'report' AND ${which(['artifact_report'], 'ev', 'ev.id::text')} ${order('ev', 'quality_seq')}`, parameters),
    client.query<{ id: string; project_id: string | null; account_id: string; seq: string; role: string; status: string }>(
      unseen
        ? `SELECT mv.id, mv.project_id, mv.requested_by_account_id AS account_id, mv.quality_seq AS seq, mv.role, mv.status
           FROM model_verifications mv
           JOIN unnest($1::uuid[], $2::bigint[]) AS c(account_id, since) ON c.account_id = mv.requested_by_account_id AND mv.quality_seq > c.since
           WHERE mv.status NOT IN ('queued', 'running')
             AND NOT EXISTS (SELECT 1 FROM quality_telemetry_sources qs WHERE qs.source_kind = 'verification' AND qs.source_id = mv.id::text)
             AND (mv.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id = mv.project_id AND p.account_id = mv.requested_by_account_id AND ${PREPARABLE_PROJECT}))
           ORDER BY mv.quality_seq LIMIT $3`
        : `SELECT mv.id, mv.project_id, mv.requested_by_account_id AS account_id, mv.quality_seq AS seq, mv.role, mv.status
           FROM model_verifications mv WHERE mv.id::text = ANY($1::text[]) AND (mv.project_id IS NULL OR mv.project_id = ANY($2::uuid[]))`,
      parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; item_id: string; reason: string; target_id: string; target_revision: string; level: number;
      band: string | null; type: string | null; replacement_status: string | null; replacement_decision: string | null; stops: string }>(
      `SELECT r.project_id || ':' || r.item_id AS id, r.project_id, p.account_id, r.quality_seq AS seq, r.item_id, r.reason, r.target_id, r.target_revision, r.level,
              ip.final_item->>'difficultyBand' AS band, ip.final_item->>'type' AS type, rp.status AS replacement_status, rp.decision->>'decision' AS replacement_decision,
              (SELECT count(*) FROM target_reviews tr WHERE tr.project_id = r.project_id AND tr.target_id = r.target_id AND tr.target_revision = r.target_revision AND tr.level = r.level) AS stops
       FROM exercise_item_retirements r JOIN projects p ON p.id = r.project_id ${scope('r', 'quality_seq')}
       LEFT JOIN exercise_preparations ip ON ip.work_id = r.work_id
       LEFT JOIN LATERAL (SELECT ep.status, ep.decision FROM exercise_preparations ep JOIN work_items w ON w.id = ep.work_id
                          WHERE ep.project_id = r.project_id AND ep.replaces_item_id = r.item_id ORDER BY w.accepted_seq DESC LIMIT 1) rp ON true
       WHERE (rp.status IS NULL OR rp.status <> 'pending') AND ${which(['retirement'], 'r', `r.project_id || ':' || r.item_id`)} ${order('r', 'quality_seq')}`, parameters),
  ]);
  return {
    evidences: evidences.rows, contestations: contestations.rows, rephrases: rephrases.rows, concessions: concessions.rows,
    reports: reports.rows, verifications: verifications.rows, retirements: retirements.rows,
  };
}

type Facts = Awaited<ReturnType<typeof readFacts>>;

/** The accounts with facts at hand. */
function accountsOf(found: Facts): Set<string> {
  const rows: readonly (readonly { readonly account_id: string }[])[] = [
    found.evidences, found.contestations, found.rephrases, found.concessions, found.reports, found.verifications, found.retirements];
  return new Set(rows.flatMap((list) => list.map((row) => row.account_id)));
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

/** Names the targets: the slug of a project that is not sensitive, otherwise the target's pseudonym, drawn once and kept. */
async function targetNamer(client: PoolClient, sensitive: ReadonlySet<string>, wanted: readonly { projectId: string; targetId: string }[]) {
  const key = (projectId: string, targetId: string) => `${projectId}\u0000${targetId}`;
  const hidden = [...new Map(wanted.filter((entry) => sensitive.has(entry.projectId)).map((entry) => [key(entry.projectId, entry.targetId), entry])).values()];
  for (const entry of hidden) {
    await client.query('INSERT INTO quality_pseudonyms (project_id, target_id, pseudonym) VALUES ($1, $2, $3) ON CONFLICT (project_id, target_id) DO NOTHING',
      [entry.projectId, entry.targetId, randomBytes(16).toString('hex')]);
  }
  const rows = await client.query<{ project_id: string; target_id: string; pseudonym: string }>(
    `SELECT q.project_id, q.target_id, q.pseudonym FROM quality_pseudonyms q
     JOIN unnest($1::uuid[], $2::text[]) AS w(project_id, target_id) ON w.project_id = q.project_id AND w.target_id = q.target_id`,
    [hidden.map((entry) => entry.projectId), hidden.map((entry) => entry.targetId)]);
  const pseudonyms = new Map(rows.rows.map((row) => [key(row.project_id, row.target_id), row.pseudonym]));
  return (projectId: string, targetId: string): QualityTarget => sensitive.has(projectId)
    ? { kind: 'pseudonym', id: pseudonyms.get(key(projectId, targetId))! }
    : { kind: 'slug', id: targetId };
}

type MutableInput = { -readonly [Kind in Exclude<keyof QualityReportInput, 'minimumLearners'>]: QualityReportInput[Kind][number][] };

/** The facts of the report, named for this report: the targets by slug or stable pseudonym, the items by a pseudonym drawn now. */
async function reportInput(client: PoolClient, found: Facts): Promise<{ input: MutableInput; unmeasured: string[] }> {
  const see = (kind: SourceKind, row: { id: string; account_id: string }) => ({ learner: row.account_id, factId: factId(kind, row.id) });
  const unmeasured: string[] = [];
  const withFacts: readonly (readonly { readonly project_id: string | null }[])[] = [
    found.evidences, found.contestations, found.rephrases, found.concessions, found.reports, found.verifications, found.retirements];
  const sensitive = await sensitiveProjects(client, [...new Set(withFacts.flatMap((rows) => rows.flatMap((row) => (row.project_id ? [row.project_id] : []))))]);
  const targets = [...found.evidences.filter((row) => row.evidence_open), ...found.contestations, ...found.retirements]
    .map((row) => ({ projectId: row.project_id, targetId: row.target_id }));
  for (const row of found.concessions) {
    if (row.fact_type === 'TargetLearned' && row.fact.targetId) targets.push({ projectId: row.project_id, targetId: row.fact.targetId });
  }
  const target = await targetNamer(client, sensitive, targets);
  const items = new Map<string, string>();
  const itemOf = (projectId: string, row: ItemRow): QualityItem => {
    const key = `${projectId}\u0000${row.item_id}`;
    if (!items.has(key)) items.set(key, randomBytes(16).toString('hex'));
    return { pseudonym: items.get(key)!, level: row.level, band: row.band, type: row.type };
  };

  const input: MutableInput = { outcomes: [], measures: [], unlocks: [], rephrases: [], reports: [], verifications: [], predictions: [], poolItems: [] };
  const predicted = new Map<string, Map<string, string>>();
  for (const row of found.evidences) {
    if (row.evidence_open) {
      const fact = see('evidence', row);
      const named = target(row.project_id, row.target_id);
      input.outcomes.push({ ...fact, target: named, targetRevision: row.target_revision, item: itemOf(row.project_id, row), outcome: row.outcome });
      input.measures.push({ ...fact, target: named, targetRevision: row.target_revision, fact: 'attempt', recall: row.recall_outcome === 'success' || row.recall_outcome === 'failure' ? row.recall_outcome : null });
    }
    if (row.prediction_open) predicted.set(row.project_id, (predicted.get(row.project_id) ?? new Map<string, string>()).set(row.exercise_id, row.id));
  }
  for (const row of found.contestations) {
    input.outcomes.push({ ...see('contestation', row), target: target(row.project_id, row.target_id), targetRevision: row.target_revision, item: itemOf(row.project_id, row), outcome: 'contested' });
  }
  for (const row of found.rephrases) input.rephrases.push({ ...see('rephrase', row), choice: row.choice });
  for (const row of found.concessions) {
    if (row.fact_type === 'TargetLearned') {
      const fact = see('learned', row);
      if (row.fact.targetId && row.fact.targetRevision) input.measures.push({ ...fact, target: target(row.project_id, row.fact.targetId), targetRevision: row.fact.targetRevision, fact: 'learned' });
    } else {
      input.unlocks.push({ ...see('unlock', row), reason: row.fact.reason ?? 'unknown' });
    }
  }
  for (const row of found.reports) input.reports.push({ ...see('artifact_report', row), artifactType: row.artifact_type, reason: row.reason === 'wrong' ? 'wrong' : 'not_working' });
  for (const row of found.verifications) input.verifications.push({ ...see('verification', row), role: row.role, status: row.status });

  // The prediction saved before each measured answer, with its outcome: compared only across learners.
  for (const [projectId, exercises] of predicted) {
    const cases = await readCalibrationCases(client, projectId, '');
    for (const [exerciseId, evidenceId] of exercises) {
      const evidence = found.evidences.find((row) => row.id === evidenceId)!;
      const entry = cases.get(exerciseId);
      if (!entry || (entry.outcome !== 'pass' && entry.outcome !== 'not_pass')) {
        unmeasured.push(evidenceId);
        continue;
      }
      input.predictions.push({ ...see('prediction', evidence), level: entry.level, policyVersion: entry.policyVersion, originalPrediction: entry.originalPrediction, outcome: entry.outcome });
    }
  }

  // A retired item once its replacement settled: what replaced it, the stops of its target and the sizes of what it was observed on.
  for (const projectId of new Set(found.retirements.map((row) => row.project_id))) {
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
      const own = valid.filter((entry) => entry.item_id === row.item_id);
      const outcome = row.replacement_status === null ? null
        : row.replacement_status === 'admitted' ? (row.replacement_decision === 'revise' ? 'revise' : 'keep')
        : row.replacement_status === 'hold' ? 'hold' : 'failed';
      input.poolItems.push({
        ...see('retirement', row),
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
  return { input, unmeasured };
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

const decisionsShared = (client: PoolClient) => client.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', [TELEMETRY_DECISIONS_LOCK]);

export interface ReservedQualityReport {
  readonly id: string;
  /** The body of the request: the report of the instance, never a learner's. */
  readonly body: { readonly level: 'quality'; readonly reportId: string; readonly learners: number; readonly collectedAt: string; readonly expiresAt: string; readonly records: readonly QualityRecord[] };
}

/**
 * Expiry, in its own transaction and without the account locks: sent reports are deleted at their expiry (the identifiers of their facts stay,
 * so none of them leaves again); a reservation of a run that died is released: its facts wait again, and the report stays without records as
 * a reference until its expiry (I16), since the collector may have received it; facts waiting longer than the retention expire, skipping
 * the rows another transaction holds (the next run takes them); the facts of deleted accounts are forgotten.
 */
export async function expireQualityTelemetry(pool: Pool, now: Date): Promise<void> {
  await transaction(pool, async (client) => {
    const stale = new Date(now.getTime() - STALE_RESERVATION_MS);
    const orphans = await client.query<{ id: string }>(
      `UPDATE quality_reports SET records = NULL, uncertain_at = $2
       WHERE sent_at IS NULL AND uncertain_at IS NULL AND collected_at <= $1 RETURNING id`, [stale, now]);
    await client.query(
      `UPDATE quality_telemetry_sources SET state = 'pending', report_id = NULL WHERE state = 'reserved' AND report_id = ANY($1::uuid[])`,
      [orphans.rows.map((row) => row.id)]);
    await client.query('DELETE FROM quality_reports WHERE expires_at <= $1', [now]);
    await client.query(
      `UPDATE quality_telemetry_sources SET state = 'expired' WHERE (source_kind, source_id) IN (
         SELECT source_kind, source_id FROM quality_telemetry_sources WHERE state = 'pending' AND first_seen_at <= $1 FOR UPDATE SKIP LOCKED)`,
      [new Date(now.getTime() - TECHNICAL_RETENTION_MS)]);
    await client.query('DELETE FROM quality_telemetry_sources s WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = s.account_id)');
  });
}

/** The key of the group a fact counts in, for the kinds that name no project; null for the facts of a project. */
function groupKey(kind: SourceKind, found: Facts, sourceId: string): string | null {
  switch (kind) {
    case 'rephrase': return found.rephrases.find((row) => row.id === sourceId)!.choice;
    case 'unlock': return found.concessions.find((row) => row.id === sourceId)!.fact.reason ?? 'unknown';
    case 'artifact_report': return found.reports.find((row) => row.id === sourceId)!.artifact_type;
    case 'verification': { const row = found.verifications.find((entry) => entry.id === sourceId)!; return JSON.stringify([row.role, row.status]); }
    default: return null;
  }
}

/** The group of a prediction: its level, policy and probability band, as the engine groups it. */
const predictionKey = (entry: { level: number; policyVersion: string; originalPrediction: number }) =>
  JSON.stringify([entry.level, entry.policyVersion, Math.min(Math.floor(entry.originalPrediction * 5), 4)]);

/**
 * Marks the facts read for the first time, with their group, under the account locks of their accounts (an erasure either removed a fact
 * before, or finds its mark after). Only facts never marked are read, the oldest first, so this reading always moves on. A prediction that
 * measures nothing (no saved prediction, contested or invalid evidence) and a target learned without its revision never count: they are
 * marked expired at once.
 */
async function discoverFacts(pool: Pool, context: QualityTelemetryContext): Promise<void> {
  const candidates = accountsOf(await transaction(pool, async (client) =>
    readFacts(client, { kind: 'unseen', accounts: await authorizedAccounts(client, context, 'quality'), batch: context.readBatch })));
  if (candidates.size === 0) return;
  await transaction(pool, async (client) => {
    await decisionsShared(client);
    const accounts = new Map([...await authorizedAccounts(client, context, 'quality')].filter(([accountId]) => candidates.has(accountId)));
    if (accounts.size === 0) return;
    await lockContents(client, accounts.keys());
    const found = await readFacts(client, { kind: 'unseen', accounts, batch: context.readBatch });
    const marks: { kind: SourceKind; row: { id: string; project_id: string | null; account_id: string; seq: string }; key: string | null; counts: boolean }[] = [];
    const mark = (kind: SourceKind, row: { id: string; project_id: string | null; account_id: string; seq: string }, counts = true) => {
      marks.push({ kind, row, key: groupKey(kind, found, row.id), counts });
    };
    const exercises = new Map<string, typeof found.evidences>();
    for (const row of found.evidences) {
      mark('evidence', row);
      exercises.set(row.project_id, [...exercises.get(row.project_id) ?? [], row]);
    }
    for (const [projectId, rows] of exercises) {
      const cases = await readCalibrationCases(client, projectId, '');
      for (const row of rows) {
        const entry = cases.get(row.exercise_id);
        const key = entry !== undefined && (entry.outcome === 'pass' || entry.outcome === 'not_pass') ? predictionKey(entry) : null;
        marks.push({ kind: 'prediction', row, key, counts: key !== null });
      }
    }
    for (const row of found.contestations) mark('contestation', row);
    for (const row of found.rephrases) mark('rephrase', row);
    for (const row of found.concessions) {
      if (row.fact_type === 'RelaxedUnlock') mark('unlock', row);
      else mark('learned', row, Boolean(row.fact.targetId && row.fact.targetRevision));
    }
    for (const row of found.reports) mark('artifact_report', row);
    for (const row of found.verifications) mark('verification', row);
    for (const row of found.retirements) mark('retirement', row);
    await client.query(
      `INSERT INTO quality_telemetry_sources (source_kind, source_id, account_id, project_id, seq, group_key, first_seen_at, state)
       SELECT kind, id, account_id, project_id, seq, group_key, $7, CASE WHEN counts THEN 'pending' ELSE 'expired' END
       FROM unnest($1::text[], $2::text[], $3::uuid[], $4::uuid[], $5::bigint[], $6::text[], $8::boolean[]) AS s(kind, id, account_id, project_id, seq, group_key, counts)
       ON CONFLICT (source_kind, source_id) DO NOTHING`,
      [marks.map((entry) => entry.kind), marks.map((entry) => entry.row.id), marks.map((entry) => entry.row.account_id), marks.map((entry) => entry.row.project_id),
        marks.map((entry) => entry.row.seq), marks.map((entry) => entry.key), context.now, marks.map((entry) => entry.counts)]);
  });
}

interface Chosen { readonly kind: SourceKind; readonly sourceId: string; readonly accountId: string; readonly projectId: string | null }

/**
 * The waiting facts of the groups that reach the threshold now, counted in SQL over every waiting fact still covered by the decisions of
 * these accounts. Per family (the facts of projects together, every other kind on its own) at most `readBatch` of them, the first fact of
 * every learner of every group before the second of any: a batch holds every learner of its groups (as long as they are fewer than the
 * batch), so it reaches the threshold as the whole did. The rest leaves in the next reports.
 */
async function chooseFacts(client: PoolClient, accounts: ReadonlyMap<string, AuthorizedAccount>, context: QualityTelemetryContext): Promise<Chosen[]> {
  const ids = [...accounts.keys()];
  const rows = await client.query<{ source_kind: SourceKind; source_id: string; account_id: string; project_id: string | null }>(
    `WITH waiting AS (
       SELECT s.source_kind, s.source_id, s.account_id, s.project_id, s.seq,
              CASE WHEN s.source_kind IN ('evidence', 'contestation', 'learned', 'retirement') THEN 'project' ELSE s.source_kind END AS family,
              COALESCE(s.group_key, '') AS group_key
       FROM quality_telemetry_sources s
       JOIN unnest($1::uuid[], $2::bigint[]) AS c(account_id, since) ON c.account_id = s.account_id AND s.seq > c.since
       WHERE s.state = 'pending' AND s.first_seen_at > $3
         AND (s.project_id IS NULL OR EXISTS (SELECT 1 FROM projects p WHERE p.id = s.project_id AND ${PREPARABLE_PROJECT}))
     ), eligible AS (
       SELECT family, group_key FROM waiting GROUP BY family, group_key HAVING count(DISTINCT account_id) >= $4
     ), ranked AS (
       SELECT w.*, row_number() OVER (PARTITION BY w.family, w.group_key, w.account_id ORDER BY w.seq) AS turn
       FROM waiting w JOIN eligible e ON e.family = w.family AND e.group_key = w.group_key
     ), placed AS (
       SELECT r.*, row_number() OVER (PARTITION BY r.family ORDER BY r.turn, r.seq) AS position FROM ranked r
     )
     SELECT source_kind, source_id, account_id, project_id FROM placed WHERE position <= $5`,
    [ids, ids.map((id) => String(accounts.get(id)!.since)), new Date(context.now.getTime() - TECHNICAL_RETENTION_MS), context.minimumLearners, context.readBatch]);
  return rows.rows.map((row) => ({ kind: row.source_kind, sourceId: row.source_id, accountId: row.account_id, projectId: row.project_id }));
}

/**
 * Builds and reserves the report of this run, or returns null when no group reaches the threshold. Facts read for the first time are marked
 * first; the threshold is then evaluated on every waiting fact, so facts below it never hold back the others.
 */
export async function reserveQualityReport(pool: Pool, context: QualityTelemetryContext): Promise<ReservedQualityReport | null> {
  await discoverFacts(pool, context);
  // The accounts of the facts at hand, chosen without locks: only these are locked below, where the choice is made again.
  const candidates = new Set((await transaction(pool, async (client) =>
    chooseFacts(client, await authorizedAccounts(client, context, 'quality'), context))).map((fact) => fact.accountId));
  if (candidates.size === 0) return null;
  return transaction(pool, async (client) => {
    await decisionsShared(client);
    const accounts = new Map([...await authorizedAccounts(client, context, 'quality')].filter(([accountId]) => candidates.has(accountId)));
    if (accounts.size === 0) return null;
    // After the account locks: a fact an erasure removed is not read, an erasure after the commit sees the reservation.
    await lockContents(client, accounts.keys());
    const chosen = await chooseFacts(client, accounts, context);
    if (chosen.length === 0) return null;
    const of = (kind: SourceKind) => chosen.filter((fact) => fact.kind === kind).map((fact) => fact.sourceId);
    const found = await readFacts(client, {
      kind: 'chosen', ids: chosen.map((fact) => fact.sourceId), evidences: of('evidence'), predictions: of('prediction'),
      projectIds: [...new Set(chosen.flatMap((fact) => (fact.projectId ? [fact.projectId] : [])))],
    });
    const { input, unmeasured } = await reportInput(client, found);
    // A prediction whose answer no longer measures anything (contested since) never counts.
    await client.query(`UPDATE quality_telemetry_sources SET state = 'expired' WHERE source_kind = 'prediction' AND source_id = ANY($1::text[]) AND state = 'pending'`, [unmeasured]);

    const report = qualityReport({ ...input, minimumLearners: context.minimumLearners });
    if (report.records.length === 0) return null;
    const id = randomUUID();
    const collectedAt = context.now;
    const expiresAt = new Date(collectedAt.getTime() + TECHNICAL_RETENTION_MS);
    await client.query('INSERT INTO quality_reports (id, records, learners, collected_at, expires_at, destination) VALUES ($1, $2::jsonb, $3, $4, $5, $6)',
      [id, JSON.stringify(report.records), report.learners, collectedAt, expiresAt, context.destination]);
    const reported = chosen.filter((fact) => report.reported.has(factId(fact.kind, fact.sourceId)));
    await client.query(
      `UPDATE quality_telemetry_sources s SET state = 'reserved', report_id = $3
       FROM unnest($1::text[], $2::text[]) AS r(kind, id) WHERE s.source_kind = r.kind AND s.source_id = r.id AND s.state = 'pending'`,
      [reported.map((fact) => fact.kind), reported.map((fact) => fact.sourceId), id]);
    // The learners behind the report and the period its facts cover, for «Dati inviati» and their deletion requests (I16).
    await client.query('INSERT INTO quality_report_accounts (report_id, account_id) SELECT DISTINCT $1::uuid, account_id FROM quality_telemetry_sources WHERE report_id = $1', [id]);
    await client.query('UPDATE quality_reports SET period_from = (SELECT min(first_seen_at) FROM quality_telemetry_sources WHERE report_id = $1) WHERE id = $1', [id]);
    return {
      id,
      body: { level: 'quality', reportId: id, learners: report.learners, collectedAt: collectedAt.toISOString(), expiresAt: expiresAt.toISOString(), records: report.records },
    };
  });
}

/**
 * Confirms a reserved report once its request ended. Delivered: sent; if an erasure, a revocation or a deletion request reached one of its
 * facts meanwhile, only its reference remains, for a deletion request. Refused: the report goes and its facts wait again (a revoked account's
 * never leave, they are no longer covered). Uncertain (no answer): the facts wait again too, and the report stays without records as a
 * reference (I16), since the collector may hold it.
 */
export async function confirmQualityReport(pool: Pool, context: QualityTelemetryContext, reportId: string, outcome: 'delivered' | 'refused' | 'uncertain'): Promise<void> {
  await transaction(pool, async (client) => {
    await decisionsShared(client);
    const contributors = await client.query<{ account_id: string }>(
      'SELECT account_id FROM quality_report_accounts WHERE report_id = $1 UNION SELECT account_id FROM quality_telemetry_sources WHERE report_id = $1', [reportId]);
    await lockContents(client, contributors.rows.map((row) => row.account_id));
    if (outcome !== 'delivered') {
      await client.query(`UPDATE quality_telemetry_sources SET state = 'pending', report_id = NULL WHERE report_id = $1 AND state = 'reserved'`, [reportId]);
      if (outcome === 'refused') await client.query('DELETE FROM quality_reports WHERE id = $1', [reportId]);
      else await client.query('UPDATE quality_reports SET records = NULL, uncertain_at = $2 WHERE id = $1 AND sent_at IS NULL', [reportId, context.now]);
      return;
    }
    const authorized = await authorizedAccounts(client, context, 'quality');
    const revoked = await client.query(
      `SELECT 1 FROM quality_telemetry_sources s WHERE s.report_id = $1
         AND NOT EXISTS (SELECT 1 FROM unnest($2::uuid[], $3::bigint[]) AS c(account_id, since) WHERE c.account_id = s.account_id AND s.seq > c.since)
       LIMIT 1`,
      [reportId, [...authorized.keys()], [...authorized.values()].map((account) => String(account.since))]);
    await client.query(`UPDATE quality_reports SET sent_at = $2 WHERE id = $1`, [reportId, context.now]);
    if (revoked.rowCount) await client.query('UPDATE quality_reports SET records = NULL, erased_at = COALESCE(erased_at, $2) WHERE id = $1', [reportId, context.now]);
    await client.query(`UPDATE quality_telemetry_sources SET state = 'reported' WHERE report_id = $1 AND state = 'reserved'`, [reportId]);
  });
}

/** Which facts of a seen source still exist (alias `s`). */
const SOURCE_EXISTS = `CASE s.source_kind
      WHEN 'evidence' THEN EXISTS (SELECT 1 FROM exercise_evidences f WHERE f.id::text = s.source_id)
      WHEN 'prediction' THEN EXISTS (SELECT 1 FROM exercise_evidences f WHERE f.id::text = s.source_id)
      WHEN 'contestation' THEN EXISTS (SELECT 1 FROM evidence_contestations f WHERE f.event_id::text = s.source_id)
      WHEN 'rephrase' THEN EXISTS (SELECT 1 FROM tutor_entries f WHERE f.id::text = s.source_id)
      WHEN 'artifact_report' THEN EXISTS (SELECT 1 FROM artifact_events f WHERE f.id::text = s.source_id)
      WHEN 'verification' THEN EXISTS (SELECT 1 FROM model_verifications f WHERE f.id::text = s.source_id)
      WHEN 'retirement' THEN EXISTS (SELECT 1 FROM exercise_item_retirements f WHERE f.project_id || ':' || f.item_id = s.source_id)
      ELSE EXISTS (SELECT 1 FROM learning_concessions f WHERE f.project_id || ':' || f.fact_type || ':' || f.fact_key = s.source_id) END`;

/**
 * Targeted erasure, under the account lock its caller holds (the Quality work takes it before touching these rows). Every report, reserved or
 * sent, that counted a fact of these projects keeps only its reference, for a deletion request: a reserved one is either sent as a reference
 * or withdrawn when its request fails. The identifiers of facts that no longer exist go (all, with the mark and the target pseudonyms, for an
 * erased project): what remains of the project was not erased and may still leave. Returns, per learner of these facts, the reports not yet
 * expired the collector may hold, for the deletion request of the erasure (I16).
 */
export async function eraseQualityAggregates(client: PoolClient, input: { readonly projectIds: readonly string[]; readonly wholeProject: boolean; readonly now: Date }): Promise<TelemetryHeldObject[]> {
  const reached = await client.query<{ id: string; account_id: string; destination: string | null; expires_at: Date }>(
    `SELECT DISTINCT r.id, s.account_id, r.destination, r.expires_at
     FROM quality_telemetry_sources s JOIN quality_reports r ON r.id = s.report_id
     WHERE s.project_id = ANY($1::uuid[]) AND r.expires_at > $2`,
    [input.projectIds, input.now]);
  await client.query(
    `UPDATE quality_reports SET records = NULL, erased_at = COALESCE(erased_at, $2)
     WHERE id IN (SELECT report_id FROM quality_telemetry_sources WHERE project_id = ANY($1::uuid[]) AND report_id IS NOT NULL)`,
    [input.projectIds, input.now]);
  await client.query(
    `DELETE FROM quality_telemetry_sources s WHERE s.project_id = ANY($1::uuid[]) AND ($2::boolean OR NOT ${SOURCE_EXISTS})`,
    [input.projectIds, input.wholeProject]);
  if (input.wholeProject) {
    await client.query('DELETE FROM quality_sensitive_projects WHERE project_id = ANY($1::uuid[])', [input.projectIds]);
    await client.query('DELETE FROM quality_pseudonyms WHERE project_id = ANY($1::uuid[])', [input.projectIds]);
  }
  return reached.rows.map((row) => ({ level: 'quality', id: row.id, accountId: row.account_id, destination: row.destination, expiresAt: row.expires_at }));
}
