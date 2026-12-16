import type { Pool, PoolClient } from 'pg';
import {
  DEFAULT_MIN_CALIBRATION_SAMPLE, ELO_ITEM_K, ELO_LEARNER_K, ELO_POLICY_VERSION, ELO_PRIOR, ELO_SCALE, ELO_SCORE_MAPPING_VERSION,
  calibrationCaseOf, compareEloPredictions, eloRatingStatus, explainEloAdministration,
  type CalibrationCase, type EloAdministrationRow,
  type EloLevel, type EloPrediction, type EloUpdateResult,
} from '@mentat/engine';
import type { TesterEloCalibrationView, TesterEloView } from '@mentat/contract';
import { readCurrentEloState } from './elo-state';

export type TesterEloOutcome = { kind: 'ok'; view: TesterEloView } | { kind: 'forbidden' } | { kind: 'not_found' };
export type TesterEloCalibrationOutcome = { kind: 'ok'; view: TesterEloCalibrationView } | { kind: 'forbidden' } | { kind: 'not_found' };

interface AdministrationRow {
  id: string; target_id: string; target_revision: string; item: { itemId: string; version: number; level: EloLevel }; shown_at: Date;
  elo_prediction: EloPrediction; elo_update: EloUpdateResult | null; evidence_id: string | null; outcome: string | null;
  evaluation_status: string; reviewer_version: string | null; pretest: boolean;
}

export type SnapshotOutcome<T> = { kind: 'ok'; value: T } | { kind: 'forbidden' } | { kind: 'not_found' };

/**
 * The owner's read of the tester view, in one snapshot: the account must have the view enabled and on, the project must be its own. One
 * REPEATABLE READ transaction for everything `read` asks for: the administrations, the recalculations and the ratings are facts of the same moment,
 * whatever an evaluation, a contestation or an erasure commits meanwhile (as readProjectSnapshot does).
 */
export async function inTesterSnapshot<T>(pool: Pool, accountId: string, projectId: string, read: (client: PoolClient, project: { topic: string }) => Promise<T>): Promise<SnapshotOutcome<T>> {
  const client = await pool.connect();
  try {
    await client.query('ROLLBACK');
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const account = await client.query<{ tester_view_enabled: boolean; tester_view_active: boolean }>('SELECT tester_view_enabled, tester_view_active FROM accounts WHERE id = $1', [accountId]);
    if (!account.rows[0]?.tester_view_enabled || !account.rows[0].tester_view_active) return { kind: 'forbidden' };
    const project = await client.query<{ topic: string }>('SELECT topic FROM projects WHERE id = $1 AND account_id = $2', [projectId, accountId]);
    if (!project.rows[0]) return { kind: 'not_found' };
    return { kind: 'ok', value: await read(client, project.rows[0]) };
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

/**
 * What the facts say about each administration that has a saved prediction, with the rows they were read from (`rows[i]` explains `raw[i]`). The tester
 * reads them in the order they were shown, which takes the event of each; a measure that does not depend on the order (the comparison) leaves it out.
 */
async function explainedAdministrations(client: PoolClient, projectId: string, order: 'shown' | 'none'): Promise<{ raw: AdministrationRow[]; rows: EloAdministrationRow[] }> {
  const administrations = await client.query<AdministrationRow>(
    `SELECT a.id, a.target_id, a.target_revision, a.item, a.shown_at, a.elo_prediction, a.elo_update, a.evaluation_status, e.id AS evidence_id, e.outcome, e.reviewer_version,
       EXISTS (SELECT 1 FROM assessment_runs r WHERE r.id = a.assessment_run_id AND r.kind = 'pretest') AS pretest
     FROM exercise_administrations a LEFT JOIN exercise_evidences e ON e.exercise_id = a.id
     WHERE a.project_id = $1 AND a.elo_prediction IS NOT NULL
     ${order === 'shown'
    ? `ORDER BY (SELECT min(ev.seq) FROM project_events ev WHERE ev.project_id = a.project_id AND ev.event_type = 'exercise_administered' AND ev.refs->>'exerciseId' = a.id::text) NULLS LAST, a.shown_at, a.id`
    : ''}`,
    [projectId],
  );
  // The latest recalculation of each target, revision and level lists every evidence of its scope (the excluded ones too): the ones before it are superseded and
  // not read. One pass over its updates indexes them by evidence.
  const latest = await client.query<{ id: string; reason: string; recalculated_at: Date; updates: EloUpdateResult[] }>(
    `SELECT DISTINCT ON (target_id, target_revision, level) id, reason, recalculated_at, updates FROM elo_recalculations WHERE project_id = $1
     ORDER BY target_id, target_revision, level, seq DESC, id DESC`, [projectId],
  );
  const recalculated = new Map<string, { recalculationId: string; reason: string; recalculatedAt: string; update: EloUpdateResult }>();
  for (const entry of latest.rows) {
    for (const update of entry.updates) recalculated.set(update.evidenceId, { recalculationId: entry.id, reason: entry.reason, recalculatedAt: entry.recalculated_at.toISOString(), update });
  }
  const rows = administrations.rows.map((row) => {
    const recalculation = (row.evidence_id ? recalculated.get(row.evidence_id) : undefined) ?? null;
    return explainEloAdministration({
      exerciseId: row.id, targetId: row.target_id, targetRevision: row.target_revision, level: row.item.level, itemId: row.item.itemId, itemVersion: row.item.version,
      shownAt: row.shown_at.toISOString(), prediction: row.elo_prediction,
      evidence: row.evidence_id ? { id: row.evidence_id, verdict: row.outcome! } : null, update: row.elo_update, recalculation,
    });
  });
  return { raw: administrations.rows, rows };
}

/**
 * Elo as the tester reads it (Iterazione, «Vista tester»): the rating of every target and level, and each administration rebuilt from the facts it
 * left: the prediction saved with it before the answer, the update applied or skipped, the recalculation that later replaced it. Only the owner
 * reads it, with the tester view enabled and on. What is read is what the facts say: nothing here recomputes a prediction.
 * Limit (E16): an erasure removes the administrations it names with their facts and does not rebuild the rating from what remains.
 */
export async function readTesterElo(pool: Pool, accountId: string, projectId: string): Promise<TesterEloOutcome> {
  const outcome = await inTesterSnapshot(pool, accountId, projectId, async (client): Promise<TesterEloView> => {
    const { raw, rows } = await explainedAdministrations(client, projectId, 'shown');
    // A rating per target and level of the approved roadmap (the levels it can ask), and per scope that has administrations.
    const scopes = new Map<string, { targetId: string; targetRevision: string; level: EloLevel }>();
    const roadmap = await client.query<{ proposal: { targets: { id: string; revision: string; requiredLevel: EloLevel }[] } }>(`SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'`, [projectId]);
    for (const target of roadmap.rows[0]?.proposal.targets ?? []) {
      for (let level = 1; level <= target.requiredLevel; level += 1) scopes.set(`${target.id}\u0000${target.revision}\u0000${level}`, { targetId: target.id, targetRevision: String(target.revision), level: level as EloLevel });
    }
    for (const row of raw) scopes.set(`${row.target_id}\u0000${row.target_revision}\u0000${row.item.level}`, { targetId: row.target_id, targetRevision: String(row.target_revision), level: row.item.level });
    const targets: TesterEloView['targets'] = [];
    for (const scope of scopes.values()) {
      const state = await readCurrentEloState(client, { projectId, ...scope });
      const observations = state?.observations ?? 0;
      targets.push({ ...scope, rating: state?.rating ?? ELO_PRIOR, observations, status: eloRatingStatus(observations) });
    }
    targets.sort((left, right) => left.targetId.localeCompare(right.targetId) || left.level - right.level);

    return {
      policyVersion: ELO_POLICY_VERSION, scoreMappingVersion: ELO_SCORE_MAPPING_VERSION,
      parameters: { prior: ELO_PRIOR, scale: ELO_SCALE, learnerK: ELO_LEARNER_K, itemK: ELO_ITEM_K },
      itemDifficultyCalibrated: false, poorlyObservedBelow: DEFAULT_MIN_CALIBRATION_SAMPLE,
      // A pretest answer never updates Elo (`feedsLearning`): its row is not awaiting an outcome but left out, and says why.
      targets, administrations: rows.map((row, index) => raw[index]!.pretest && row.state === 'pending' ? { ...row, state: 'skipped' as const, reason: 'pretest' } : row),
    };
  });
  return outcome.kind === 'ok' ? { kind: 'ok', view: outcome.value } : outcome;
}

/**
 * The comparison case of every administration with a saved prediction, by exercise: the tester comparison reads all of them, the Quality
 * aggregates (I14) only those of the answers they count. The validity of an evidence is what its contestation says, not the reason an
 * update was skipped for.
 */
export async function readCalibrationCases(client: PoolClient, projectId: string, domain: string): Promise<Map<string, CalibrationCase>> {
  const { raw, rows } = await explainedAdministrations(client, projectId, 'none');
  const contested = new Set((await client.query<{ evidence_id: string }>('SELECT evidence_id FROM evidence_contestations WHERE project_id = $1', [projectId])).rows.map((row) => row.evidence_id));
  const cases = new Map<string, CalibrationCase>();
  rows.forEach((row, index) => {
    const fact = raw[index]!;
    const entry = calibrationCaseOf(row, { domain, reviewerVersion: fact.reviewer_version, evaluationFailed: fact.evaluation_status === 'error', evidenceInvalid: fact.evidence_id !== null && contested.has(fact.evidence_id) });
    if (entry) cases.set(fact.id, entry);
  });
  return cases;
}

/**
 * Saved Elo predictions against observed pass rates (Iterazione, «Confronto previsioni/risultati»), from the same recomposition as the per-administration
 * view and in the same snapshot. The domain of a measure is the project's topic. Only the owner reads it with the view on; the Quality telemetry sends
 * its own aggregates, without the domain (I14).
 */
export async function readTesterEloCalibration(pool: Pool, accountId: string, projectId: string): Promise<TesterEloCalibrationOutcome> {
  const outcome = await inTesterSnapshot(pool, accountId, projectId, async (client, project): Promise<TesterEloCalibrationView> => {
    const report = compareEloPredictions([...(await readCalibrationCases(client, projectId, project.topic)).values()]);
    return {
      version: report.version, minSample: report.minSample, mixedPolicyVersions: report.mixedPolicyVersions, mixedReviewerVersions: report.mixedReviewerVersions,
      buckets: report.groups.flatMap((group) => group.bands.map((band) => ({
        range: [band.from, band.to] as [number, number], level: group.level, domain: group.domain, policyVersion: group.policyVersion, reviewerVersion: group.reviewerVersion,
        prediction: band.meanPrediction, observedRate: band.observedPassFrequency, sampleSize: band.count, status: band.status, sufficient: band.status === 'sufficient',
      }))),
      groups: report.groups.map((group) => ({
        level: group.level, domain: group.domain, policyVersion: group.policyVersion, reviewerVersion: group.reviewerVersion, measured: group.measured,
        excluded: { invalid: group.excluded.invalidEvidence, missingUpdate: group.excluded.missingUpdate, unmeasurable: group.excluded.notMeasurable },
      })),
      excluded: report.groups.reduce((sum, group) => ({
        invalid: sum.invalid + group.excluded.invalidEvidence, missingUpdate: sum.missingUpdate + group.excluded.missingUpdate, unmeasurable: sum.unmeasurable + group.excluded.notMeasurable,
      }), { invalid: 0, missingUpdate: 0, unmeasurable: 0 }),
    };
  });
  return outcome.kind === 'ok' ? { kind: 'ok', view: outcome.value } : outcome;
}
