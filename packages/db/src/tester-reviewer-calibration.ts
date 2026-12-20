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

/** Use only the same blinded cases as the overall score. Agreement is not reported for too few or one-sided examples. */
function audit(rows: CaseCountRow[], minimumCases: number): Required<ReviewerCalibrationResult>['audit'] {
  const groups = new Map<string, { dimension: 'category' | 'domain'; key: string; pairs: ReviewerCalibrationPair[]; inflated: number }>();
  let inflated = 0;
  let comparable = 0;
  let changed = 0;
  for (const row of rows) {
    if (row.status !== 'evaluated' || !row.reviewer_outcome) continue;
    comparable += row.comparable;
    changed += row.changed;
    const higher = REVIEWER_OUTCOME_SCORE[row.reviewer_outcome] > REVIEWER_OUTCOME_SCORE[row.human_outcome] ? row.n : 0;
    inflated += higher;
    for (const dimension of ['domain', 'category'] as const) {
      const key = row[dimension];
      const id = `${dimension}:${key}`;
      const group = groups.get(id) ?? { dimension, key, pairs: [] as ReviewerCalibrationPair[], inflated: 0 };
      for (let i = 0; i < row.n; i++) group.pairs.push({ human: row.human_outcome, reviewer: row.reviewer_outcome });
      group.inflated += higher;
      groups.set(id, group);
    }
  }
  return { inflated, comparable, changed, groups: [...groups.values()].map(({ dimension, key, pairs, inflated }) =>
    ({ dimension, key, cases: pairs.length, inflated, evaluation: reviewerCalibration(pairs, { minimumCases }) }))
    .sort((a, b) => a.dimension.localeCompare(b.dimension) || a.key.localeCompare(b.key)) };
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
    // Recorded outcomes, then the cases of the pinned set without one: not run (the verification is concluded).
    const counts = ids.length === 0 ? [] : (await client.query<CaseCountRow>(
      `WITH measured AS (
         SELECT r.*, COALESCE(c.domain, 'unclassified') AS domain,
           lag(r.reviewer_outcome) OVER (PARTITION BY v.reference_set_id,v.reviewer_prompt_version,v.model_config_id,r.case_id ORDER BY v.completion_seq) AS preceding
         FROM reviewer_reference_results r JOIN model_verifications v ON v.id=r.verification_id
         LEFT JOIN reference_cases c ON c.id=r.case_id WHERE r.verification_id=ANY($1::uuid[])
       ) SELECT verification_id,status,category,human_outcome,reviewer_outcome,count(*)::int AS n,domain,
           count(preceding)::int AS comparable,count(*) FILTER (WHERE reviewer_outcome <> preceding)::int AS changed
       FROM measured GROUP BY verification_id,status,category,human_outcome,reviewer_outcome,domain
       UNION ALL
       SELECT m.id, 'not_run', l.category, l.human_outcome, NULL, count(*)::int, 'unclassified', 0, 0
       FROM model_verifications m JOIN reference_set_cases c ON c.set_id = m.reference_set_id JOIN reference_case_labels l ON l.id = c.label_id
       WHERE m.id = ANY($1::uuid[]) AND NOT EXISTS (SELECT 1 FROM reviewer_reference_results r WHERE r.verification_id = m.id AND r.case_id = c.case_id)
       GROUP BY m.id, l.category, l.human_outcome`,
      [ids],
    )).rows;

    const results = verifications.map((verification): ReviewerCalibrationResult => {
      const own = counts.filter((row) => row.verification_id === verification.id);
      const composition: Record<string, number> = {};
      const humanOutcomes: Record<Outcome, number> = { pass: 0, partial: 0, fail: 0 };
      const reviewerOutcomes: Record<Outcome, number> = { pass: 0, partial: 0, fail: 0 };
      const technicalFailures = { unevaluable: 0, notRun: 0, unavailable: 0, invalidVerdict: 0 };
      const pairs: ReviewerCalibrationPair[] = [];
      let known = 0;
      for (const row of own) {
        known += row.n;
        composition[row.category] = (composition[row.category] ?? 0) + row.n;
        humanOutcomes[row.human_outcome] += row.n;
        if (row.status === 'evaluated' && row.reviewer_outcome) {
          reviewerOutcomes[row.reviewer_outcome] += row.n;
          for (let index = 0; index < row.n; index += 1) pairs.push({ human: row.human_outcome, reviewer: row.reviewer_outcome });
        } else if (row.status === 'unevaluable') technicalFailures.unevaluable += row.n;
        else if (row.status === 'unavailable') technicalFailures.unavailable += row.n;
        else if (row.status === 'invalid_verdict') technicalFailures.invalidVerdict += row.n;
        else technicalFailures.notRun += row.n;
      }
      const caseCount = verification.reference_case_count ?? known;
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
        sample: { caseCount, evaluableCases: pairs.length, composition, humanOutcomes, reviewerOutcomes, technicalFailures, erasedCases: Math.max(0, caseCount - known) },
        evaluation: reviewerCalibration(pairs, { minimumCases: settings.minimumCases }),
        audit: audit(own, settings.minimumCases),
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
