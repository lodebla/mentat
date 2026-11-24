import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { qualityReport, TECHNICAL_RETENTION_MS, type QualityItem, type QualityRecord, type QualityReportInput, type QualityTarget } from '@mentat/engine';
import { authorizedAccounts, lockContents, type AuthorizedAccount, type ContentTelemetryContext } from './content-telemetry';
import { readCalibrationCases } from './tester-elo';
import { requestedOpeningsAfterErrors } from './tester-pool';

/**
 * The Quality level of the telemetry (§16.9; I14). A periodic work of the worker reads the facts already saved (answers with their verdict
 * and the prediction made before them, contestations, unlocks with reserve, targets learned, reports of artifacts, «Riformula» choices, model
 * verifications, retired items once their replacement settled) of the accounts whose Quality is authorized now (choice completed, instance
 * and learner, never minors or test accounts), produced after those decisions, and builds one report of the instance: groups behind at least
 * `minimumLearners` distinct learners (`engine/quality-telemetry.ts`). The facts of the groups below it wait for a later report, at most 90
 * days. A fact counted once never leaves again.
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
};

/** Facts per kind and run: what waits below the threshold is read again at every run, the oldest first. */
const FACT_BATCH = 1_000;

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

interface SeenFact {
  readonly kind: SourceKind;
  readonly sourceId: string;
  readonly accountId: string;
  readonly projectId: string | null;
  readonly seq: string;
}

const factId = (kind: SourceKind, sourceId: string) => `${kind}\u0000${sourceId}`;

function covered(alias: string, seqColumn: string): string {
  return `JOIN unnest($1::uuid[], $2::bigint[]) AS c(account_id, since) ON c.account_id = p.account_id AND ${alias}.${seqColumn} > c.since`;
}

/** Not yet reported, reserved or expired. */
function open(kind: SourceKind, id: string): string {
  return `NOT EXISTS (SELECT 1 FROM quality_telemetry_sources qs WHERE qs.source_kind = '${kind}' AND qs.source_id = ${id} AND qs.state <> 'pending')`;
}

async function readFacts(client: PoolClient, accounts: ReadonlyMap<string, AuthorizedAccount>) {
  const ids = [...accounts.keys()];
  const parameters = [ids, ids.map((id) => String(accounts.get(id)!.since)), FACT_BATCH];
  const item = `x.item->>'itemId' AS item_id, (x.item->>'level')::int AS level, x.item->>'difficultyBand' AS band, COALESCE(x.item->>'type', 'unknown') AS type`;
  const [evidences, contestations, rephrases, concessions, reports, verifications, retirements] = await Promise.all([
    client.query<{ id: string; project_id: string; account_id: string; seq: string; exercise_id: string; target_id: string; target_revision: string;
      outcome: 'pass' | 'partial' | 'fail'; recall_outcome: string | null; evidence_open: boolean; prediction_open: boolean } & ItemRow>(
      `SELECT * FROM (
         SELECT v.id, v.project_id, p.account_id, v.content_seq AS seq, x.id AS exercise_id, v.target_id, v.target_revision, v.outcome, v.recall_outcome, ${item},
                ${open('evidence', 'v.id::text')} AS evidence_open, ${open('prediction', 'v.id::text')} AS prediction_open
         FROM exercise_evidences v JOIN exercise_administrations x ON x.id = v.exercise_id JOIN projects p ON p.id = v.project_id ${covered('v', 'content_seq')}
         WHERE ${PREPARABLE_PROJECT}) f
       WHERE f.evidence_open OR f.prediction_open ORDER BY f.seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; target_id: string; target_revision: string } & ItemRow>(
      `SELECT k.event_id AS id, k.project_id, p.account_id, k.content_seq AS seq, x.target_id, x.target_revision, ${item}
       FROM evidence_contestations k JOIN exercise_administrations x ON x.id = k.exercise_id JOIN projects p ON p.id = k.project_id ${covered('k', 'content_seq')}
       WHERE ${open('contestation', 'k.event_id::text')} AND ${PREPARABLE_PROJECT}
       ORDER BY k.content_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; choice: string }>(
      `SELECT e.id, e.project_id, p.account_id, e.content_seq AS seq, e.rephrase_choice AS choice
       FROM tutor_entries e JOIN projects p ON p.id = e.project_id ${covered('e', 'content_seq')}
       WHERE e.rephrase_choice IS NOT NULL AND ${open('rephrase', 'e.id::text')} AND ${PREPARABLE_PROJECT}
       ORDER BY e.content_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; fact_type: 'RelaxedUnlock' | 'TargetLearned'; fact: { reason?: string; targetId?: string; targetRevision?: string } }>(
      `SELECT lc.project_id || ':' || lc.fact_type || ':' || lc.fact_key AS id, lc.project_id, p.account_id, lc.quality_seq AS seq, lc.fact_type, lc.fact
       FROM learning_concessions lc JOIN projects p ON p.id = lc.project_id ${covered('lc', 'quality_seq')}
       WHERE lc.fact_type IN ('RelaxedUnlock', 'TargetLearned')
         AND NOT EXISTS (SELECT 1 FROM quality_telemetry_sources qs WHERE qs.source_kind IN ('unlock', 'learned') AND qs.state <> 'pending'
                         AND qs.source_id = lc.project_id || ':' || lc.fact_type || ':' || lc.fact_key)
         AND ${PREPARABLE_PROJECT}
       ORDER BY lc.quality_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string; account_id: string; seq: string; artifact_type: string; reason: string }>(
      `SELECT ev.id, ev.project_id, p.account_id, ev.quality_seq AS seq,
              COALESCE((SELECT a.type FROM static_artifacts a WHERE a.id = ev.chart_id), 'tutor_block') AS artifact_type, ev.value->>'reason' AS reason
       FROM artifact_events ev JOIN projects p ON p.id = ev.project_id ${covered('ev', 'quality_seq')}
       WHERE ev.kind = 'report' AND ${open('artifact_report', 'ev.id::text')} AND ${PREPARABLE_PROJECT}
       ORDER BY ev.quality_seq LIMIT $3`, parameters),
    client.query<{ id: string; project_id: string | null; account_id: string; seq: string; role: string; status: string }>(
      `SELECT mv.id, mv.project_id, mv.requested_by_account_id AS account_id, mv.quality_seq AS seq, mv.role, mv.status
       FROM model_verifications mv
       JOIN unnest($1::uuid[], $2::bigint[]) AS c(account_id, since) ON c.account_id = mv.requested_by_account_id AND mv.quality_seq > c.since
       WHERE mv.status NOT IN ('queued', 'running') AND ${open('verification', 'mv.id::text')}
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
       WHERE (rp.status IS NULL OR rp.status <> 'pending') AND ${open('retirement', `r.project_id || ':' || r.item_id`)} AND ${PREPARABLE_PROJECT}
       ORDER BY r.quality_seq LIMIT $3`, parameters),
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
async function reportInput(client: PoolClient, found: Facts): Promise<{ input: MutableInput; seen: SeenFact[] }> {
  const seen: SeenFact[] = [];
  const see = (kind: SourceKind, row: { id: string; project_id: string | null; account_id: string; seq: string }) => {
    seen.push({ kind, sourceId: row.id, accountId: row.account_id, projectId: row.project_id, seq: row.seq });
    return { learner: row.account_id, factId: factId(kind, row.id) };
  };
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
      if (!entry || (entry.outcome !== 'pass' && entry.outcome !== 'not_pass')) continue;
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
  return { input, seen };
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
 * so none of them leaves again); a reservation of a run that died is released; the facts of deleted accounts are forgotten.
 */
export async function expireQualityTelemetry(pool: Pool, now: Date): Promise<void> {
  await transaction(pool, async (client) => {
    const stale = new Date(now.getTime() - STALE_RESERVATION_MS);
    await client.query(
      `UPDATE quality_telemetry_sources SET state = 'pending', report_id = NULL
       WHERE state = 'reserved' AND report_id IN (SELECT id FROM quality_reports WHERE sent_at IS NULL AND collected_at <= $1)`, [stale]);
    await client.query('DELETE FROM quality_reports WHERE (sent_at IS NULL AND collected_at <= $1) OR expires_at <= $2', [stale, now]);
    await client.query('DELETE FROM quality_telemetry_sources s WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = s.account_id)');
  });
}

/**
 * Builds and reserves the report of this run, or returns null when nothing reaches the threshold. Facts waiting longer than the retention
 * expire first; the others wait for a later run.
 */
export async function reserveQualityReport(pool: Pool, context: QualityTelemetryContext): Promise<ReservedQualityReport | null> {
  // The accounts with facts at hand, read without locks: only these are locked below.
  const candidates = accountsOf(await transaction(pool, async (client) => readFacts(client, await authorizedAccounts(client, context, 'quality'))));
  if (candidates.size === 0) return null;
  return transaction(pool, async (client) => {
    await decisionsShared(client);
    const authorized = await authorizedAccounts(client, context, 'quality');
    const accounts = new Map([...authorized].filter(([accountId]) => candidates.has(accountId)));
    if (accounts.size === 0) return null;
    // After the account locks: a fact an erasure removed is not seen, an erasure after the commit sees the reservation.
    await lockContents(client, accounts.keys());
    await client.query(
      `UPDATE quality_telemetry_sources SET state = 'expired' WHERE state = 'pending' AND account_id = ANY($1::uuid[]) AND first_seen_at <= $2`,
      [[...accounts.keys()], new Date(context.now.getTime() - TECHNICAL_RETENTION_MS)]);
    const { input, seen } = await reportInput(client, await readFacts(client, accounts));
    if (seen.length === 0) return null;
    await client.query(
      `INSERT INTO quality_telemetry_sources (source_kind, source_id, account_id, project_id, seq, first_seen_at, state)
       SELECT kind, id, account_id, project_id, seq, $6, 'pending' FROM unnest($1::text[], $2::text[], $3::uuid[], $4::uuid[], $5::bigint[]) AS s(kind, id, account_id, project_id, seq)
       ON CONFLICT (source_kind, source_id) DO NOTHING`,
      [seen.map((fact) => fact.kind), seen.map((fact) => fact.sourceId), seen.map((fact) => fact.accountId), seen.map((fact) => fact.projectId), seen.map((fact) => fact.seq), context.now]);

    const report = qualityReport({ ...input, minimumLearners: context.minimumLearners });
    if (report.records.length === 0) return null;
    const id = randomUUID();
    const collectedAt = context.now;
    const expiresAt = new Date(collectedAt.getTime() + TECHNICAL_RETENTION_MS);
    await client.query('INSERT INTO quality_reports (id, records, learners, collected_at, expires_at) VALUES ($1, $2::jsonb, $3, $4, $5)',
      [id, JSON.stringify(report.records), report.learners, collectedAt, expiresAt]);
    const reported = seen.filter((fact) => report.reported.has(factId(fact.kind, fact.sourceId)));
    await client.query(
      `UPDATE quality_telemetry_sources s SET state = 'reserved', report_id = $3
       FROM unnest($1::text[], $2::text[]) AS r(kind, id) WHERE s.source_kind = r.kind AND s.source_id = r.id AND s.state = 'pending'`,
      [reported.map((fact) => fact.kind), reported.map((fact) => fact.sourceId), id]);
    return {
      id,
      body: { level: 'quality', reportId: id, learners: report.learners, collectedAt: collectedAt.toISOString(), expiresAt: expiresAt.toISOString(), records: report.records },
    };
  });
}

/**
 * Confirms a reserved report once its request ended. Delivered: sent; if an erasure or a revocation reached one of its facts meanwhile, only
 * its reference remains, for a deletion request. Not delivered: the report goes and its facts wait again (a revoked account's never leave,
 * they are no longer covered).
 */
export async function confirmQualityReport(pool: Pool, context: QualityTelemetryContext, reportId: string, delivered: boolean): Promise<void> {
  await transaction(pool, async (client) => {
    await decisionsShared(client);
    const contributors = await client.query<{ account_id: string }>('SELECT DISTINCT account_id FROM quality_telemetry_sources WHERE report_id = $1', [reportId]);
    await lockContents(client, contributors.rows.map((row) => row.account_id));
    if (!delivered) {
      await client.query(`UPDATE quality_telemetry_sources SET state = 'pending', report_id = NULL WHERE report_id = $1 AND state = 'reserved'`, [reportId]);
      await client.query('DELETE FROM quality_reports WHERE id = $1', [reportId]);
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
 * erased project): what remains of the project was not erased and may still leave.
 */
export async function eraseQualityAggregates(client: PoolClient, input: { readonly projectIds: readonly string[]; readonly wholeProject: boolean; readonly now: Date }): Promise<void> {
  await client.query(
    `UPDATE quality_reports SET records = NULL, erased_at = COALESCE(erased_at, $2)
     WHERE id IN (SELECT report_id FROM quality_telemetry_sources WHERE project_id = ANY($1::uuid[]) AND report_id IS NOT NULL)`,
    [input.projectIds, input.now]);
  await client.query(
    `DELETE FROM quality_telemetry_sources s WHERE s.project_id = ANY($1::uuid[]) AND s.state <> 'reserved' AND ($2::boolean OR NOT ${SOURCE_EXISTS})`,
    [input.projectIds, input.wholeProject]);
  if (input.wholeProject) {
    await client.query('DELETE FROM quality_sensitive_projects WHERE project_id = ANY($1::uuid[])', [input.projectIds]);
    await client.query('DELETE FROM quality_pseudonyms WHERE project_id = ANY($1::uuid[])', [input.projectIds]);
  }
}
