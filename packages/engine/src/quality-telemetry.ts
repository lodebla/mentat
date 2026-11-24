/**
 * The Quality level of the telemetry (§16.9; I14): an instance report per period, without texts. A group of facts that names no project
 * (unlock reasons, «Riformula» choices, reports of artifacts, model verifications, the comparison of Elo predictions with outcomes) leaves
 * only when at least `minimumLearners` distinct learners contributed to it. Records per item and per target name one project, so one learner:
 * they leave only all together, when at least `minimumLearners` distinct learners contributed to them. What does not leave waits for a later
 * report. Learners arrive as opaque local keys that never leave; targets already named by their slug or pseudonym, items by the pseudonym of
 * this report.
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

/** Whose fact it is (a local key, never sent) and which fact: what a report counted is never counted again. */
export interface QualityFact {
  readonly learner: string;
  readonly factId: string;
}

export interface QualityReportInput {
  /** The minimum of distinct learners behind every group that leaves (`qualityMinimumLearners`). */
  readonly minimumLearners: number;
  /** One per valid evaluated answer and per contestation, on the item administered. */
  readonly outcomes: readonly (QualityFact & { readonly target: QualityTarget; readonly targetRevision: string; readonly item: QualityItem; readonly outcome: 'pass' | 'partial' | 'fail' | 'contested' })[];
  /** One per answer (an attempt, with the recall it measured) and per target learned. */
  readonly measures: readonly (QualityFact & { readonly target: QualityTarget; readonly targetRevision: string; readonly fact: 'attempt' | 'learned'; readonly recall?: 'success' | 'failure' | null })[];
  readonly poolItems: readonly (QualityFact & {
    readonly target: QualityTarget; readonly targetRevision: string; readonly item: QualityItem; readonly retirementReason: string;
    /** The work that replaced the item: `keep` or `revise` when admitted, `hold`, `failed`; null when none was queued. */
    readonly replacementOutcome: 'keep' | 'revise' | 'hold' | 'failed' | null;
    readonly targetReviewStops: number;
    readonly signals: readonly { readonly kind: string; readonly n: number }[];
  })[];
  /** One per unlock granted with reserve. */
  readonly unlocks: readonly (QualityFact & { readonly reason: string })[];
  readonly rephrases: readonly (QualityFact & { readonly choice: string })[];
  readonly reports: readonly (QualityFact & { readonly artifactType: string; readonly reason: 'wrong' | 'not_working' })[];
  readonly verifications: readonly (QualityFact & { readonly role: string; readonly status: string })[];
  /** The measured answers: the prediction saved before the answer and whether it passed. Domain and Reviewer never leave. */
  readonly predictions: readonly (QualityFact & { readonly level: number; readonly policyVersion: string; readonly originalPrediction: number; readonly outcome: 'pass' | 'not_pass' })[];
}

export type QualityRecord = { readonly kind: QualityRecordKind } & Readonly<Record<string, unknown>>;

export interface QualityReport {
  readonly records: readonly QualityRecord[];
  /** The facts counted by these records. */
  readonly reported: ReadonlySet<string>;
  /** The distinct learners behind the records. */
  readonly learners: number;
}

/** The revision as an integer, as the export requires; a revision that is not a whole number leaves none rather than its text. */
export function integerRevision(revision: string): number | null {
  return /^\d{1,9}$/.test(revision) ? Number(revision) : null;
}

/** The five probability bands of the Elo comparison (I10). */
const BAND_COUNT = 5;

const increment = (counts: Record<string, number>, name: string, by = 1) => { counts[name] = (counts[name] ?? 0) + by; };

interface Group<T> { readonly fields: Record<string, unknown>; readonly facts: T[] }

/** Groups the facts per key, keeping the first fields seen for it. */
function groupBy<T extends QualityFact>(facts: readonly T[], key: (fact: T) => unknown, fields: (fact: T) => Record<string, unknown>): Group<T>[] {
  const groups = new Map<string, Group<T>>();
  for (const fact of facts) {
    const id = JSON.stringify(key(fact));
    const group = groups.get(id) ?? { fields: fields(fact), facts: [] };
    groups.set(id, group);
    group.facts.push(fact);
  }
  return [...groups.values()];
}

const learnersOf = (facts: readonly QualityFact[]) => new Set(facts.map((fact) => fact.learner)).size;

export function qualityReport(input: QualityReportInput): QualityReport {
  if (!Number.isInteger(input.minimumLearners) || input.minimumLearners < 1) throw new RangeError('minimumLearners must be a positive integer.');
  const records: QualityRecord[] = [];
  const included: QualityFact[] = [];

  // Groups that name no project: each one on its own, with the number of its learners.
  const instance = <T extends QualityFact>(kind: QualityRecordKind, groups: Group<T>[], count: (counts: Record<string, number>, fact: T) => void) => {
    for (const group of groups) {
      const learners = learnersOf(group.facts);
      if (learners < input.minimumLearners) continue;
      const counts: Record<string, number> = {};
      for (const fact of group.facts) count(counts, fact);
      records.push({ kind, ...group.fields, ...counts, learners });
      included.push(...group.facts);
    }
  };
  instance('conditional_unlocks', groupBy(input.unlocks, (fact) => fact.reason, (fact) => ({ unlockReason: fact.reason, n: 0 })), (counts) => { increment(counts, 'n'); });
  instance('rephrase_choices', groupBy(input.rephrases, (fact) => fact.choice, (fact) => ({ choice: fact.choice, n: 0 })), (counts) => { increment(counts, 'n'); });
  instance('artifact_reports', groupBy(input.reports, (fact) => fact.artifactType, (fact) => ({ artifactType: fact.artifactType, wrong: 0, notWorking: 0 })),
    (counts, fact) => { increment(counts, fact.reason === 'wrong' ? 'wrong' : 'notWorking'); });
  instance('model_verifications', groupBy(input.verifications, (fact) => [fact.role, fact.status], (fact) => ({ role: fact.role, status: fact.status, n: 0 })), (counts) => { increment(counts, 'n'); });

  // The comparison of saved predictions with outcomes, per level, policy and probability band: a mean and a rate over several learners.
  const band = (prediction: number) => Math.min(Math.floor(prediction * BAND_COUNT), BAND_COUNT - 1);
  for (const group of groupBy(input.predictions, (fact) => [fact.level, fact.policyVersion, band(fact.originalPrediction)],
    (fact) => ({ level: fact.level, policyVersion: fact.policyVersion, bucket: { from: band(fact.originalPrediction) / BAND_COUNT, to: (band(fact.originalPrediction) + 1) / BAND_COUNT } }))) {
    const learners = learnersOf(group.facts);
    if (learners < input.minimumLearners) continue;
    const sampleSize = group.facts.length;
    records.push({
      kind: 'prediction_comparison', ...group.fields, sampleSize, learners,
      meanPrediction: group.facts.reduce((sum, fact) => sum + fact.originalPrediction, 0) / sampleSize,
      observedPassRate: group.facts.filter((fact) => fact.outcome === 'pass').length / sampleSize,
    });
    included.push(...group.facts);
  }

  // Records per item and per target: all together, only behind enough learners.
  const projectFacts: QualityFact[] = [...input.outcomes, ...input.measures, ...input.poolItems];
  if (projectFacts.length > 0 && learnersOf(projectFacts) >= input.minimumLearners) {
    const targeted = (target: QualityTarget, targetRevision: string) => ({ target, targetRevision: integerRevision(targetRevision) });
    for (const group of groupBy(input.outcomes, (fact) => [fact.target, fact.targetRevision, fact.item.pseudonym],
      (fact) => ({ ...targeted(fact.target, fact.targetRevision), itemPseudonym: fact.item.pseudonym, level: fact.item.level, band: fact.item.band, type: fact.item.type }))) {
      const counts: Record<string, number> = { pass: 0, partial: 0, fail: 0, contested: 0 };
      for (const fact of group.facts) increment(counts, fact.outcome);
      records.push({ kind: 'exercise_outcomes', ...group.fields, ...counts });
    }
    for (const group of groupBy(input.measures, (fact) => [fact.target, fact.targetRevision], (fact) => targeted(fact.target, fact.targetRevision))) {
      const counts: Record<string, number> = { attempts: 0, recallSuccess: 0, recallFailure: 0, targetsLearned: 0 };
      for (const fact of group.facts) {
        if (fact.fact === 'learned') increment(counts, 'targetsLearned');
        else {
          increment(counts, 'attempts');
          if (fact.recall === 'success') increment(counts, 'recallSuccess');
          if (fact.recall === 'failure') increment(counts, 'recallFailure');
        }
      }
      records.push({ kind: 'learning_measures', ...group.fields, ...counts });
    }
    for (const item of input.poolItems) {
      records.push({
        kind: 'pool_item', itemPseudonym: item.item.pseudonym, ...targeted(item.target, item.targetRevision), level: item.item.level, band: item.item.band, type: item.item.type,
        retirementReason: item.retirementReason, replacementOutcome: item.replacementOutcome, targetReviewStops: item.targetReviewStops,
        signals: item.signals.map(({ kind, n }) => ({ kind, n })),
      });
    }
    included.push(...projectFacts);
  }

  return { records, reported: new Set(included.map((fact) => fact.factId)), learners: learnersOf(included) };
}
