import { compareEloPredictions, type CalibrationCase } from './elo-calibration';

/**
 * The Quality level of the telemetry (§16.9; I14): aggregates without texts. Every record counts facts of one account and project that
 * no earlier record counted; nothing here reads a text, an identity or an individual Elo history. Targets arrive already named by
 * their slug or their pseudonym, items by their pseudonym: what may identify them is decided by whoever stores the correspondence.
 */
export const QUALITY_RECORD_KINDS = [
  'exercise_outcomes', 'conditional_unlocks', 'artifact_reports', 'rephrase_choices', 'model_verifications', 'learning_measures', 'prediction_comparison', 'pool_item',
] as const;
export type QualityRecordKind = typeof QUALITY_RECORD_KINDS[number];

export interface QualityTarget {
  readonly kind: 'slug' | 'pseudonym';
  readonly id: string;
}

export interface QualityItem {
  readonly pseudonym: string;
  readonly level: number;
  readonly band: string | null;
  readonly type: string;
}

export interface QualityFacts {
  /** One per valid evaluated answer and per contestation, on the item administered. */
  readonly outcomes: readonly { readonly target: QualityTarget; readonly targetRevision: string; readonly item: QualityItem; readonly outcome: 'pass' | 'partial' | 'fail' | 'contested' }[];
  /** One per answer (an attempt, with the recall it measured) and per target learned. */
  readonly measures: readonly { readonly target: QualityTarget; readonly targetRevision: string; readonly fact: 'attempt' | 'learned'; readonly recall?: 'success' | 'failure' | null }[];
  /** One per prerequisite target of an unlock granted with reserve. */
  readonly unlocks: readonly { readonly target: QualityTarget; readonly targetRevision: string; readonly reason: string }[];
  readonly rephrases: readonly { readonly choice: string }[];
  readonly reports: readonly { readonly artifactType: string; readonly reason: 'wrong' | 'not_working' }[];
  readonly verifications: readonly { readonly role: string; readonly status: string }[];
  /** The calibration cases of the answers counted here, as the tester view makes them; their domain is never sent. */
  readonly predictions: readonly CalibrationCase[];
  readonly poolItems: readonly {
    readonly target: QualityTarget; readonly targetRevision: string; readonly item: QualityItem; readonly retirementReason: string;
    /** The work that replaced the item: `keep` or `revise` when admitted, `hold`, `failed`; null when none was queued. */
    readonly replacementOutcome: 'keep' | 'revise' | 'hold' | 'failed' | null;
    readonly targetReviewStops: number;
    readonly signals: readonly { readonly kind: string; readonly n: number }[];
  }[];
}

export type QualityRecord = { readonly kind: QualityRecordKind } & Readonly<Record<string, unknown>>;

/** The revision as an integer, as the export requires; a revision that is not a whole number leaves none rather than its text. */
export function integerRevision(revision: string): number | null {
  return /^\d{1,9}$/.test(revision) ? Number(revision) : null;
}

/** Counts the facts per key, keeping the first fields seen for it. */
function countBy<T>(facts: readonly T[], key: (fact: T) => unknown, fields: (fact: T) => Record<string, unknown>, add: (counts: Record<string, number>, fact: T) => void) {
  const groups = new Map<string, { fields: Record<string, unknown>; counts: Record<string, number> }>();
  for (const fact of facts) {
    const id = JSON.stringify(key(fact));
    const group = groups.get(id) ?? { fields: fields(fact), counts: {} };
    groups.set(id, group);
    add(group.counts, fact);
  }
  return [...groups.values()].map(({ fields: values, counts }) => ({ ...values, ...counts }));
}

const increment = (counts: Record<string, number>, name: string, by = 1) => { counts[name] = (counts[name] ?? 0) + by; };

export function qualityRecords(facts: QualityFacts): QualityRecord[] {
  const records: QualityRecord[] = [];
  const targeted = (target: QualityTarget, targetRevision: string) => ({ target, targetRevision: integerRevision(targetRevision) });

  records.push(...countBy(facts.outcomes,
    (fact) => [fact.target, fact.targetRevision, fact.item.pseudonym],
    (fact) => ({ kind: 'exercise_outcomes', ...targeted(fact.target, fact.targetRevision), itemPseudonym: fact.item.pseudonym, level: fact.item.level, band: fact.item.band, type: fact.item.type, pass: 0, partial: 0, fail: 0, contested: 0 }),
    (counts, fact) => { increment(counts, fact.outcome); },
  ) as QualityRecord[]);

  records.push(...countBy(facts.measures,
    (fact) => [fact.target, fact.targetRevision],
    (fact) => ({ kind: 'learning_measures', ...targeted(fact.target, fact.targetRevision), attempts: 0, recallSuccess: 0, recallFailure: 0, targetsLearned: 0 }),
    (counts, fact) => {
      if (fact.fact === 'learned') increment(counts, 'targetsLearned');
      else {
        increment(counts, 'attempts');
        if (fact.recall === 'success') increment(counts, 'recallSuccess');
        if (fact.recall === 'failure') increment(counts, 'recallFailure');
      }
    },
  ) as QualityRecord[]);

  records.push(...countBy(facts.unlocks,
    (fact) => [fact.target, fact.targetRevision, fact.reason],
    (fact) => ({ kind: 'conditional_unlocks', ...targeted(fact.target, fact.targetRevision), unlockReason: fact.reason, n: 0 }),
    (counts) => { increment(counts, 'n'); },
  ) as QualityRecord[]);

  records.push(...countBy(facts.rephrases, (fact) => fact.choice, (fact) => ({ kind: 'rephrase_choices', choice: fact.choice, n: 0 }), (counts) => { increment(counts, 'n'); }) as QualityRecord[]);

  records.push(...countBy(facts.reports,
    (fact) => fact.artifactType,
    (fact) => ({ kind: 'artifact_reports', artifactType: fact.artifactType, wrong: 0, notWorking: 0 }),
    (counts, fact) => { increment(counts, fact.reason === 'wrong' ? 'wrong' : 'notWorking'); },
  ) as QualityRecord[]);

  records.push(...countBy(facts.verifications,
    (fact) => [fact.role, fact.status],
    (fact) => ({ kind: 'model_verifications', role: fact.role, status: fact.status, n: 0 }),
    (counts) => { increment(counts, 'n'); },
  ) as QualityRecord[]);

  // The comparison of saved predictions with outcomes, per level and probability band: means and rates, never a rating or a sequence.
  if (facts.predictions.length > 0) {
    for (const group of compareEloPredictions(facts.predictions.map((entry) => ({ ...entry, domain: '', reviewerVersion: null })), 1).groups) {
      for (const band of group.bands) {
        if (band.count === 0) continue;
        records.push({
          kind: 'prediction_comparison', level: group.level, policyVersion: group.policyVersion, bucket: { from: band.from, to: band.to },
          sampleSize: band.count, meanPrediction: band.meanPrediction!, observedPassRate: band.observedPassFrequency!,
        });
      }
    }
  }

  for (const item of facts.poolItems) {
    records.push({
      kind: 'pool_item', itemPseudonym: item.item.pseudonym, ...targeted(item.target, item.targetRevision), level: item.item.level, band: item.item.band, type: item.item.type,
      retirementReason: item.retirementReason, replacementOutcome: item.replacementOutcome, targetReviewStops: item.targetReviewStops,
      signals: item.signals.map(({ kind, n }) => ({ kind, n })),
    });
  }
  return records;
}
