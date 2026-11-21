import { Rating } from 'ts-fsrs';
import type { MemoryObservation } from './memory';
import type { ConceptLearnedConcession, RoadmapStructure, TargetLearnedConcession } from './progress';

/**
 * First personal reading (Iterazione spec, «Misure dal primo giorno», I03): historical progress, current mastery, observed recall and the
 * FSRS estimate kept apart. Pure and deterministic: every value comes from persisted pedagogical facts and the injected `now`.
 */

const DAY_MS = 86_400_000;

/** A versioned measure definition. Published definitions are never rewritten: a change is a new version with its own `introducedAt`. */
export interface MeasureDefinition {
  readonly id: string;
  readonly version: string;
  readonly introducedAt: string;
  /** From when the product records the facts this definition reads: earlier data was never collected and is not reconstructed. */
  readonly collectedSince: string;
  readonly definition: string;
  readonly denominator: string;
}

export const MEASURE_DEFINITIONS: readonly MeasureDefinition[] = Object.freeze([
  {
    id: 'learned_targets', version: 'learned-targets-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Target distinti che raggiungono per la prima volta «appreso» nel periodo, separando il percorso dalle conoscenze già dimostrate nel pretest o nel test-out. Una riconferma di una revisione nuova non è un nuovo target appreso.',
    denominator: 'Target della roadmap corrente.',
  },
  {
    id: 'learned_concepts', version: 'learned-concepts-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Concetti distinti che raggiungono per la prima volta «appreso» nel periodo.',
    denominator: 'Concetti della roadmap corrente.',
  },
  {
    id: 'reconfirmations', version: 'reconfirmations-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Target già appresi su una revisione precedente e riconfermati sulla revisione corrente nel periodo. Non incrementano i target appresi per la prima volta.',
    denominator: 'Target appresi su una revisione precedente a quella corrente.',
  },
  {
    id: 'observed_recall', version: 'observed-recall-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Target distinti con un richiamo differito riuscito (almeno un giorno dopo la precedente osservazione di memoria valida della stessa revisione) sulla revisione corrente. Non è la probabilità FSRS, mostrata a parte.',
    denominator: 'Target appresi.',
  },
]);

export interface ReadingObservation extends MemoryObservation {
  readonly conceptId: string | null;
  readonly level: 1 | 2 | 3;
  readonly verdict: string;
  /** Answered in a pretest or test-out run. */
  readonly assessment: boolean;
  readonly exerciseType: string | null;
  readonly reviewerVersion: string | null;
  readonly policyVersion: string;
  readonly engineVersion: string;
}

export interface ProgressReadingInput {
  readonly now: Date;
  readonly period: { readonly from: string; readonly to: string };
  readonly domain: string;
  readonly roadmap: RoadmapStructure;
  readonly targetLearned: readonly TargetLearnedConcession[];
  readonly conceptLearned: readonly ConceptLearnedConcession[];
  /** Current projection of each target: whether its current revision still needs a reconfirmation. */
  readonly currentTargets: readonly { readonly targetId: string; readonly progress: string; readonly needsVerification: boolean }[];
  readonly observations: readonly ReadingObservation[];
  readonly fsrs: readonly { readonly targetId: string; readonly targetRevision: string; readonly status: string; readonly dueAt: string | null }[];
  readonly modelConfigIds: readonly string[];
  readonly definitions?: readonly MeasureDefinition[];
}

export interface Measure {
  readonly id: string;
  readonly version: string;
  readonly introducedAt: string;
  readonly definition: string;
  readonly value: number;
  readonly denominator: { readonly description: string; readonly value: number };
  readonly sampleSize: number;
  /** Cases that could not be measured, never counted as failures. */
  readonly unmeasured: { readonly count: number; readonly description: string };
  /** `measurableFrom` is where the facts this definition reads exist; before it the data was never collected. */
  readonly period: { readonly from: string; readonly to: string; readonly measurableFrom: string; readonly neverCollectedBefore: boolean };
  readonly breakdown?: Readonly<Record<string, number>>;
  readonly context: MeasureContext;
}

export interface MeasureContext {
  readonly domain: string;
  readonly roadmapVersion: string;
  readonly targetRevisions: readonly { readonly targetId: string; readonly revision: string; readonly requiredLevel: number }[];
  readonly exerciseTypes: readonly string[];
  readonly reviewerVersions: readonly string[];
  readonly policyVersions: readonly string[];
  readonly engineVersions: readonly string[];
  readonly modelConfigIds: readonly string[];
}

export interface RecallObservation { readonly evidenceId: string; readonly targetId: string; readonly targetRevision: string; readonly success: boolean; readonly at: string }

export interface ProgressReading {
  readonly calculatedAt: string;
  readonly period: { readonly from: string; readonly to: string };
  readonly measures: readonly Measure[];
  /** Historical progress: first-time milestones, never revoked by a new revision. */
  readonly history: {
    readonly targets: readonly { readonly targetId: string; readonly learnedAt: string; readonly revision: string; readonly origin: 'path' | 'demonstrated' }[];
    readonly concepts: readonly { readonly conceptId: string; readonly learnedAt: string }[];
  };
  /** Current mastery on the current revisions. */
  readonly currentMastery: readonly { readonly targetId: string; readonly revision: string; readonly state: 'mastered' | 'to_reconfirm' | 'learning' | 'unseen' }[];
  readonly observedRecall: {
    readonly targetIds: readonly string[];
    readonly byConcept: readonly {
      readonly conceptId: string;
      readonly learnedTargets: number;
      readonly verifiedTargets: readonly { readonly targetId: string; readonly success: boolean; readonly at: string }[];
      readonly partial: boolean;
    }[];
    /** Recalls on earlier revisions: kept in the history, not in the current count. */
    readonly earlierRevisions: readonly RecallObservation[];
  };
  /** The FSRS estimate, never mixed with observed recall. */
  readonly fsrs: readonly { readonly targetId: string; readonly targetRevision: string; readonly status: string; readonly dueAt: string | null }[];
}

const inPeriod = (at: string, period: { from: string; to: string }) => at >= period.from && at <= period.to;
const distinct = (values: readonly (string | null)[]) => [...new Set(values.filter((value): value is string => Boolean(value)))].sort();

/** Delayed recalls: a valid memory observation at least a day after the previous valid one on the same target revision. */
function delayedRecalls(observations: readonly ReadingObservation[]): RecallObservation[] {
  const ordered = [...observations].sort((left, right) => left.answeredAt.localeCompare(right.answeredAt) || left.sequence - right.sequence);
  const last = new Map<string, number>();
  const recalls: RecallObservation[] = [];
  for (const observation of ordered) {
    if (observation.validity !== 'active' || observation.afterClarification || observation.rating === null) continue;
    const key = `${observation.targetId}\u0000${observation.targetRevision}`;
    const at = Date.parse(observation.answeredAt);
    const previous = last.get(key);
    last.set(key, at);
    if (previous !== undefined && at - previous >= DAY_MS) {
      recalls.push({ evidenceId: observation.id, targetId: observation.targetId, targetRevision: observation.targetRevision, success: observation.rating === Rating.Good, at: observation.answeredAt });
    }
  }
  return recalls;
}

export function calculateProgressReading(input: ProgressReadingInput): ProgressReading {
  const definitions = input.definitions ?? MEASURE_DEFINITIONS;
  const { roadmap, period } = input;
  const targetById = new Map(roadmap.targets.map((target) => [target.id, target]));
  const assessmentEvidence = new Set(input.observations.filter((observation) => observation.assessment).map(({ id }) => id));

  const history = {
    targets: input.targetLearned.map((fact) => ({ targetId: fact.targetId, learnedAt: fact.grantedAt, revision: fact.targetRevision, origin: assessmentEvidence.has(fact.evidenceId) ? 'demonstrated' as const : 'path' as const }))
      .sort((left, right) => left.learnedAt.localeCompare(right.learnedAt) || left.targetId.localeCompare(right.targetId)),
    concepts: input.conceptLearned.map((fact) => ({ conceptId: fact.conceptId, learnedAt: fact.grantedAt }))
      .sort((left, right) => left.learnedAt.localeCompare(right.learnedAt) || left.conceptId.localeCompare(right.conceptId)),
  };
  const learnedTargetIds = new Set(history.targets.map(({ targetId }) => targetId));
  const projectionById = new Map(input.currentTargets.map((target) => [target.targetId, target]));
  const currentMastery = roadmap.targets.map((target) => {
    const projection = projectionById.get(target.id);
    const state = projection?.needsVerification ? 'to_reconfirm' as const
      : projection?.progress === 'learned' ? 'mastered' as const
      : projection?.progress === 'learning' ? 'learning' as const : 'unseen' as const;
    return { targetId: target.id, revision: target.revision, state };
  });

  // Reconfirmations: learned on an earlier revision, then a qualifying pass on the current one (the projection no longer asks for it).
  const reconfirmable = history.targets.filter((fact) => targetById.has(fact.targetId) && targetById.get(fact.targetId)!.revision !== fact.revision);
  const reconfirmedAt = new Map<string, string>();
  for (const fact of reconfirmable) {
    const target = targetById.get(fact.targetId)!;
    if (projectionById.get(fact.targetId)?.needsVerification) continue;
    const pass = input.observations
      .filter((observation) => observation.targetId === target.id && observation.targetRevision === target.revision && observation.validity === 'active'
        && !observation.afterClarification && observation.verdict === 'pass' && observation.level >= target.requiredLevel)
      .sort((left, right) => left.answeredAt.localeCompare(right.answeredAt))[0];
    if (pass) reconfirmedAt.set(fact.targetId, pass.answeredAt);
  }

  const recalls = delayedRecalls(input.observations);
  const currentRevision = (recall: RecallObservation) => targetById.get(recall.targetId)?.revision === recall.targetRevision;
  const latestCurrent = new Map<string, RecallObservation>();
  for (const recall of recalls.filter(currentRevision)) latestCurrent.set(recall.targetId, recall);
  const recalledTargetIds = [...latestCurrent.values()].filter((recall) => recall.success).map(({ targetId }) => targetId).sort();
  const byConcept = roadmap.concepts.map((concept) => {
    const targets = roadmap.targets.filter((target) => target.conceptId === concept.id);
    const learned = targets.filter((target) => learnedTargetIds.has(target.id));
    const verifiedTargets = targets.flatMap((target) => {
      const recall = latestCurrent.get(target.id);
      return recall ? [{ targetId: target.id, success: recall.success, at: recall.at }] : [];
    });
    return { conceptId: concept.id, learnedTargets: learned.length, verifiedTargets, partial: verifiedTargets.length < learned.length };
  });

  const context: MeasureContext = {
    domain: input.domain,
    roadmapVersion: roadmap.version,
    targetRevisions: roadmap.targets.map((target) => ({ targetId: target.id, revision: target.revision, requiredLevel: target.requiredLevel })),
    exerciseTypes: distinct(input.observations.map(({ exerciseType }) => exerciseType)),
    reviewerVersions: distinct(input.observations.map(({ reviewerVersion }) => reviewerVersion)),
    policyVersions: distinct(input.observations.map(({ policyVersion }) => policyVersion)),
    engineVersions: distinct(input.observations.map(({ engineVersion }) => engineVersion)),
    modelConfigIds: distinct(input.modelConfigIds),
  };

  const measure = (definition: MeasureDefinition, values: { value: number; denominator: number; sampleSize: number; unmeasured: number; unmeasuredDescription: string; breakdown?: Record<string, number> }): Measure => {
    const measurableFrom = [period.from, definition.collectedSince].sort().at(-1)!;
    return {
      id: definition.id, version: definition.version, introducedAt: definition.introducedAt, definition: definition.definition,
      value: values.value, denominator: { description: definition.denominator, value: values.denominator }, sampleSize: values.sampleSize,
      unmeasured: { count: values.unmeasured, description: values.unmeasuredDescription },
      period: { from: period.from, to: period.to, measurableFrom, neverCollectedBefore: measurableFrom > period.from },
      ...(values.breakdown ? { breakdown: values.breakdown } : {}),
      context,
    };
  };
  const measurable = (definition: MeasureDefinition, at: string) => at >= definition.collectedSince && inPeriod(at, period);
  const unseen = currentMastery.filter(({ state }) => state === 'unseen').length;

  const measures = definitions.map((definition) => {
    switch (definition.id) {
      case 'learned_targets': {
        const inRange = history.targets.filter((fact) => measurable(definition, fact.learnedAt));
        return measure(definition, {
          value: inRange.length, denominator: roadmap.targets.length, sampleSize: roadmap.targets.length, unmeasured: unseen,
          unmeasuredDescription: 'Target mai affrontati: non ancora osservabili.',
          breakdown: { path: inRange.filter(({ origin }) => origin === 'path').length, demonstrated: inRange.filter(({ origin }) => origin === 'demonstrated').length, total: history.targets.length },
        });
      }
      case 'learned_concepts': {
        const inRange = history.concepts.filter((fact) => measurable(definition, fact.learnedAt));
        const touched = new Set(roadmap.targets.filter((target) => currentMastery.find(({ targetId }) => targetId === target.id)!.state !== 'unseen').map(({ conceptId }) => conceptId));
        return measure(definition, {
          value: inRange.length, denominator: roadmap.concepts.length, sampleSize: roadmap.concepts.length,
          unmeasured: roadmap.concepts.filter((concept) => !touched.has(concept.id)).length, unmeasuredDescription: 'Concetti senza alcun target affrontato.',
          breakdown: { total: history.concepts.length },
        });
      }
      case 'reconfirmations': {
        const inRange = [...reconfirmedAt.values()].filter((at) => measurable(definition, at));
        return measure(definition, {
          value: inRange.length, denominator: reconfirmable.length, sampleSize: reconfirmable.length,
          unmeasured: reconfirmable.length - reconfirmedAt.size, unmeasuredDescription: 'Target ancora da riconfermare sulla revisione corrente.',
        });
      }
      case 'observed_recall': {
        const learnedCurrent = [...learnedTargetIds].filter((targetId) => targetById.has(targetId));
        const recalled = recalledTargetIds.filter((targetId) => measurable(definition, latestCurrent.get(targetId)!.at));
        const observed = learnedCurrent.filter((targetId) => latestCurrent.has(targetId)).length;
        return measure(definition, {
          value: recalled.length, denominator: learnedCurrent.length, sampleSize: observed,
          unmeasured: learnedCurrent.length - observed, unmeasuredDescription: 'Target appresi senza un richiamo differito sulla revisione corrente: non valutabili, non falliti.',
          breakdown: { failed: [...latestCurrent.values()].filter((recall) => !recall.success).length },
        });
      }
      default: throw new Error(`Unknown measure ${definition.id}`);
    }
  });

  return {
    calculatedAt: input.now.toISOString(),
    period,
    measures,
    history,
    currentMastery,
    observedRecall: { targetIds: recalledTargetIds, byConcept, earlierRevisions: recalls.filter((recall) => !currentRevision(recall)) },
    fsrs: input.fsrs,
  };
}
