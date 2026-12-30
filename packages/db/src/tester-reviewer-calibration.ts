import type { Pool } from 'pg';
import { REVIEWER_OPENING_REFERENCE, REVIEWER_OUTCOME_SCORE, reviewerCalibration, reviewerVersionOf, type ExerciseScoringOutcome, type ReviewerCalibrationPair } from '@mentat/engine';
import type { ReviewerCalibrationResult, TesterReviewerCalibrationView } from '@mentat/contract';

export type TesterReviewerCalibrationOutcome = { kind: 'ok'; view: TesterReviewerCalibrationView } | { kind: 'forbidden' };

/** The results of the view: the most recent concluded verifications, most recent first. */
export const REVIEWER_CALIBRATION_HISTORY_LIMIT = 100;

const OPENING_TEXT = 'Riferimento iniziale per l’apertura: 100 risposte del dominio principale, QWK ≥ 0,70, indulgenza media ≤ +0,15 e verifica indipendente. '
  + 'Sono criteri operativi da leggere, non una soglia che abilita qualcosa: la soddisfazione dell’autore e il feedback del risolutore non sostituiscono la verifica indipendente.';

type Outcome = ExerciseScoringOutcome;

interface VerificationRow {
  id: string; reference_set_id: string; set_version: number; model_config_id: string; reviewer_prompt_version: string; reference_case_count: number | null; completed_at: Date;
}
interface CaseCountRow { verification_id: string; status: string; category: string; human_outcome: Outcome; reviewer_outcome: Outcome | null;
  domain: string; comparable: number; changed: number; n: number }

/** Participation and paired judgments have different denominators. A technical failure still has a human reference. */
function summarize(rows: CaseCountRow[], accepted: number | null, minimumCases: number): Pick<ReviewerCalibrationResult, 'sample' | 'audit' | 'evaluation'> {
  const composition: Record<string, number> = {};
  const humanOutcomes = { pass: 0, partial: 0, fail: 0 };
  const reviewerOutcomes = { pass: 0, partial: 0, fail: 0 };
  const technicalFailures = { unevaluable: 0, notRun: 0, unavailable: 0, invalidVerdict: 0 };
  const pairs: ReviewerCalibrationPair[] = [];
  type Group = Omit<ReviewerCalibrationResult['audit']['groups'][number], 'cases' | 'evaluation'> & { pairs: ReviewerCalibrationPair[] };
  const groups = new Map<string, Group>();
  let known = 0;
  let inflated = 0;
  let comparable = 0;
  let changed = 0;
  for (const row of rows) {
    known += row.n;
    composition[row.category] = (composition[row.category] ?? 0) + row.n;
    humanOutcomes[row.human_outcome] += row.n;
    const pair = row.status === 'evaluated' && row.reviewer_outcome ? { human: row.human_outcome, reviewer: row.reviewer_outcome } : null;
    const higher = pair && REVIEWER_OUTCOME_SCORE[pair.reviewer] > REVIEWER_OUTCOME_SCORE[pair.human] ? row.n : 0;
    if (pair) {
      reviewerOutcomes[pair.reviewer] += row.n;
      for (let i = 0; i < row.n; i++) pairs.push(pair);
      inflated += higher;
      comparable += row.comparable;
      changed += row.changed;
    } else if (row.status === 'unevaluable') technicalFailures.unevaluable += row.n;
    else if (row.status === 'unavailable') technicalFailures.unavailable += row.n;
    else if (row.status === 'invalid_verdict') technicalFailures.invalidVerdict += row.n;
    else technicalFailures.notRun += row.n;
    for (const dimension of ['domain', 'category'] as const) {
      const key = row[dimension];
      const id = `${dimension}:${key}`;
      let group = groups.get(id);
      if (!group) {
        group = { dimension, key, pairs: [], humanCases: 0, inflated: 0, comparable: 0, changed: 0 };
        groups.set(id, group);
      }
      group.humanCases += row.n;
      if (!pair) continue;
      for (let i = 0; i < row.n; i++) group.pairs.push(pair);
      group.inflated += higher;
      group.comparable += row.comparable;
      group.changed += row.changed;
    }
  }
  const caseCount = accepted ?? known;
  return {
    sample: { caseCount, evaluableCases: pairs.length, composition, humanOutcomes, reviewerOutcomes, technicalFailures, erasedCases: Math.max(0, caseCount - known) },
    evaluation: reviewerCalibration(pairs, { minimumCases }),
    audit: {
      inflated, comparable, changed,
      groups: [...groups.values()].map(({ pairs: graded, ...group }) => ({ ...group, cases: graded.length, evaluation: reviewerCalibration(graded, { minimumCases }) }))
        .sort((a, b) => a.dimension.localeCompare(b.dimension) || a.key.localeCompare(b.key)),
    },
  };
}

/**
 * I17: agreement and leniency of the Reviewer on the reference set, per approved verification, with the versions each result is bound
 * to and whether set, model or prompt changed since. The view of an account with the tester view enabled and on; one REPEATABLE READ
 * snapshot; counts and versions only, never a text of a case. Nothing here starts a verification.
 */
export async function readTesterReviewerCalibration(
  pool: Pool,
  accountId: string,
  settings: { readonly minimumCases: number; readonly promptVersion: string },
): Promise<TesterReviewerCalibrationOutcome> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const account = await client.query<{ tester_view_enabled: boolean; tester_view_active: boolean }>('SELECT tester_view_enabled, tester_view_active FROM accounts WHERE id = $1', [accountId]);
    if (!account.rows[0]?.tester_view_enabled || !account.rows[0].tester_view_active) return { kind: 'forbidden' };

    const set = (await client.query<{ id: string; version: number }>('SELECT id, version FROM reference_sets ORDER BY version DESC LIMIT 1')).rows[0] ?? null;
    const domains = set ? (await client.query<{ domain: string; n: number }>(
      `SELECT COALESCE(c.domain, 'unclassified') AS domain, count(*)::int AS n
       FROM reference_set_cases s JOIN reference_cases c ON c.id = s.case_id WHERE s.set_id = $1 GROUP BY c.domain`, [set.id],
    )).rows : [];
    const modelConfigId = (await client.query<{ model_config_id: string }>(`SELECT model_config_id FROM model_role_configurations WHERE role = 'reviewer'`)).rows[0]?.model_config_id ?? null;
    // Concluded Reviewer verifications that ran a set; each was started by a worker, which recorded its prompt version.
    const verifications = (await client.query<VerificationRow>(
      `SELECT v.id, v.reference_set_id, s.version AS set_version, v.model_config_id, v.reviewer_prompt_version, v.reference_case_count, v.completed_at
       FROM model_verifications v JOIN reference_sets s ON s.id = v.reference_set_id
       WHERE v.role = 'reviewer' AND v.reference_set_id IS NOT NULL AND v.completion_seq IS NOT NULL AND v.reviewer_prompt_version IS NOT NULL
       ORDER BY v.completion_seq DESC LIMIT $1`,
      [REVIEWER_CALIBRATION_HISTORY_LIMIT],
    )).rows;
    const ids = verifications.map(({ id }) => id);
    // Find the previous run before joining grades: a case can be missing entirely from the intervening run.
    // Include the predecessor of the oldest displayed run, even if it is outside the history limit.
    const counts = ids.length === 0 ? [] : (await client.query<CaseCountRow>(
      `WITH runs AS (
         SELECT id, lag(id) OVER (PARTITION BY reference_set_id, reviewer_prompt_version, model_config_id ORDER BY completion_seq) AS previous_id
         FROM model_verifications
         WHERE role = 'reviewer' AND reference_set_id IS NOT NULL AND completion_seq IS NOT NULL AND reviewer_prompt_version IS NOT NULL
       ), measured AS (
         SELECT r.*, COALESCE(c.domain, 'unclassified') AS domain, p.reviewer_outcome AS preceding
         FROM runs v JOIN reviewer_reference_results r ON r.verification_id = v.id
         LEFT JOIN reviewer_reference_results p ON p.verification_id = v.previous_id AND p.case_id = r.case_id
         LEFT JOIN reference_cases c ON c.id = r.case_id WHERE v.id = ANY($1::uuid[])
       ) SELECT verification_id,status,category,human_outcome,reviewer_outcome,count(*)::int AS n,domain,
           count(preceding)::int AS comparable,count(*) FILTER (WHERE reviewer_outcome <> preceding)::int AS changed
       FROM measured GROUP BY verification_id,status,category,human_outcome,reviewer_outcome,domain
       UNION ALL
       SELECT m.id, 'not_run', l.category, l.human_outcome, NULL, count(*)::int, COALESCE(rc.domain, 'unclassified'), 0, 0
       FROM model_verifications m JOIN reference_set_cases c ON c.set_id = m.reference_set_id JOIN reference_case_labels l ON l.id = c.label_id
       JOIN reference_cases rc ON rc.id = c.case_id
       WHERE m.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM reviewer_reference_results r WHERE r.verification_id = m.id AND r.case_id = c.case_id)
       GROUP BY m.id, l.category, l.human_outcome, rc.domain`,
      [ids],
    )).rows;

    const byVerification = Map.groupBy(counts, (row) => row.verification_id);
    const results = verifications.map((verification): ReviewerCalibrationResult => {
      const promptVersion = verification.reviewer_prompt_version;
      const staleReasons: ReviewerCalibrationResult['staleReasons'] = [];
      if (verification.reference_set_id !== set?.id) staleReasons.push('set');
      if (verification.model_config_id !== modelConfigId) staleReasons.push('model');
      if (promptVersion !== settings.promptVersion) staleReasons.push('prompt');
      return {
        verificationId: verification.id,
        setId: verification.reference_set_id,
        setVersion: verification.set_version,
        reviewerVersion: reviewerVersionOf(promptVersion, verification.model_config_id),
        promptVersion,
        modelConfigId: verification.model_config_id,
        completedAt: verification.completed_at.toISOString(),
        ...summarize(byVerification.get(verification.id) ?? [], verification.reference_case_count, settings.minimumCases),
        stale: staleReasons.length > 0,
        staleReasons,
      };
    });

    return {
      kind: 'ok',
      view: {
        reviewerStatus: 'experimental',
        independentVerification: 'incomplete',
        openingReference: { ...REVIEWER_OPENING_REFERENCE, text: OPENING_TEXT },
        evaluability: {
          minimumCases: settings.minimumCases,
          requiresOutcomeVariety: true,
          text: `Un risultato è valutabile con almeno ${settings.minimumCases} casi valutati dal Reviewer (i guasti tecnici non contano) `
            + 'e almeno due esiti umani diversi fra quei casi; altrimenti è «non valutabile», senza accordo né indulgenza.',
        },
        current: {
          humanCasesByDomain: Object.fromEntries(domains.map(({ domain, n }) => [domain, n])),
          setId: set?.id ?? null,
          setVersion: set?.version ?? null,
          reviewerVersion: modelConfigId === null ? null : reviewerVersionOf(settings.promptVersion, modelConfigId),
          promptVersion: settings.promptVersion,
          modelConfigId,
        },
        rerunRequired: results[0]?.stale ?? false,
        rerunReasons: results[0]?.staleReasons ?? [],
        results,
        historyLimit: REVIEWER_CALIBRATION_HISTORY_LIMIT,
      },
    };
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}
