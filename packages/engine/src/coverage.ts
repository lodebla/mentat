import { compareTrials, validEvidence } from './explain-again';
import { passedItemIds, studyExerciseLevel } from './selection';
import { normalizeCitation } from './exercises';
import { feedsLearning, isTrial, type Evidence, type EvidenceValidityEvent } from './evidence';
import type { LearnerMessage } from './selection';
import type { PretestOrientation } from './progress';

/** Where an evidence comes from: the exercise of a study or review session, a pretest question, a test-out trial. */
export type EvidenceOrigin = 'study' | 'review' | 'pretest' | 'test_out';

export interface CoverageInput {
  readonly targets: readonly { readonly id: string; readonly conceptId: string }[];
  /**
   * The targets the delivered, uninterrupted Tutor entries of the project declared (`targetIds`): of an explanation or a block at once, of
   * a question only once the learner replied to it in the same chat section (D27, `readCoverage` in packages/db/src/target-coverage.ts).
   */
  readonly declaredTargetIds: readonly string[];
  readonly evidence: readonly Evidence[];
  readonly validityEvents: readonly EvidenceValidityEvent[];
  /** The origin of each evidence by administration id; an administration not listed is a study exercise. */
  readonly origins: ReadonlyMap<string, EvidenceOrigin>;
  /** Targets oriented by a passed probe, including a follow-up that verified just its own target. */
  readonly pretestVerifiedTargetIds: ReadonlySet<string>;
  readonly now: Date;
}

/**
 * The concepts whose own pretest probe passed: a direct `verified_l2` orientation with a pass given in the pretest on a target's current
 * revision, still supporting it or superseded by a later study pass that confirmed it (a later failure leaves the concept `needs_check`).
 * A `verified_l2` of a concept never probed rests only on study passes: a check of those targets, not experience of the node; it covers no
 * sibling and starts no ladder at level 2. The one qualification the coverage gate, the study panel, the ladder and the Tutor context read.
 */
export function probeVerifiedConceptIds(
  orientations: readonly Pick<PretestOrientation, 'conceptId' | 'status' | 'origin' | 'supportResponses' | 'supersededResponses'>[],
  targets: readonly { readonly id: string; readonly revision: string }[],
): Set<string> {
  const current = new Set(targets.map(({ id, revision }) => `${id}\u0001${revision}`));
  return new Set(orientations.filter((orientation) => orientation.origin === 'direct' && orientation.status === 'verified_l2'
    && [...orientation.supportResponses, ...orientation.supersededResponses ?? []].some((response) => response.source === 'pretest' && !response.followUp
      && response.verdict === 'pass' && current.has(`${response.targetId}\u0001${response.targetRevision}`))).map((orientation) => orientation.conceptId));
}

export function probeVerifiedTargetIds(orientations: readonly PretestOrientation[], targets: readonly { id: string; conceptId: string; revision: string }[]): Set<string> {
  const concepts = probeVerifiedConceptIds(orientations, targets);
  const verified = new Set(targets.filter((target) => concepts.has(target.conceptId)).map((target) => target.id));
  for (const orientation of orientations) {
    if (orientation.origin !== 'direct' || concepts.has(orientation.conceptId)) continue;
    for (const response of orientation.supportResponses) {
      if (response.followUp && response.verdict === 'pass' && targets.some((target) => target.id === response.targetId && target.revision === response.targetRevision)
        && !orientation.supportResponses.some((other) => other.targetId === response.targetId && other.verdict !== 'pass')) {
        verified.add(response.targetId);
      }
    }
  }
  return verified;
}

/**
 * TAUGHT: the targets a study exercise may be given on. A target is covered when a delivered Tutor entry declared it (`declaredTargetIds`),
 * when it has a valid pass outside the pretest, or when the pretest verified it directly or through its node.
 */
export function coveredTargetIds(input: CoverageInput): Set<string> {
  const declared = new Set(input.declaredTargetIds);
  const passed = new Set(validEvidence(input)
    .filter((evidence) => evidence.verdict === 'pass' && feedsLearning(evidence))
    .map((evidence) => evidence.targetId));
  return new Set(input.targets.filter((target) => declared.has(target.id) || passed.has(target.id) || input.pretestVerifiedTargetIds.has(target.id)).map((target) => target.id));
}

/**
 * The learner's claim that they already know a target, as the Tutor quotes it: valid only if a learner message written after the last
 * exercise holds those words (the same check as a learner request of the selection, through `normalizeCitation`).
 */
export function learnerClaimVerified(quote: string, messages: readonly LearnerMessage[], lastExercise: { readonly sequence: number } | null): boolean {
  const normalized = normalizeCitation(quote);
  return normalized.length > 0 && messages.some((message) => message.role === 'learner'
    && (lastExercise === null || message.sequence > lastExercise.sequence) && normalizeCitation(message.content).includes(normalized));
}

/** The exercises of one target as the Tutor reads them in every turn of its node (D8). */
export interface TargetExerciseState {
  readonly targetId: string;
  readonly covered: boolean;
  /** The level the ladder serves the next study exercise at (`studyExerciseLevel`). */
  readonly nextLevel: 1 | 2 | 3;
  /** The study selector could serve an item at that level and the target's current revision now: validated, unretired, not passed, not the item just served. */
  readonly itemReady: boolean;
  /** The highest level of a valid pass of the current revision that feeds learning (a pretest answer does not); null without one. */
  readonly highestPassedLevel: 1 | 2 | 3 | null;
  /** The latest evaluated outcome on the target, valid or not (one after a clarification too), with the level and where it comes from. */
  readonly lastOutcome: { readonly outcome: Evidence['verdict']; readonly level: 1 | 2 | 3; readonly origin: EvidenceOrigin; readonly answeredAt: string } | null;
}

export function targetExerciseStates(input: Pick<CoverageInput, 'evidence' | 'validityEvents' | 'origins' | 'now'> & {
  readonly targets: readonly { readonly id: string; readonly conceptId: string; readonly revision: string; readonly requiredLevel: 1 | 2 | 3 }[];
  /** The covered targets (`coveredTargetIds`, or every target under the test switch `MENTAT_TEST_TARGETS_COVERED`). */
  readonly covered: ReadonlySet<string>;
  readonly pretestVerifiedTargetIds: ReadonlySet<string>;
  /** Validated, unretired items of the pool. */
  readonly poolItems: readonly { readonly itemId: string; readonly targetId: string; readonly targetRevision: string; readonly level: number }[];
  /** The item of the project's last exercise: the selection never serves it twice in a row. */
  readonly lastItemId: string | null;
}): TargetExerciseState[] {
  const valid = validEvidence(input);
  const passedItems = passedItemIds(input);
  const time = input.now.getTime();
  return input.targets.map((target) => {
    const nextLevel = studyExerciseLevel({ targetId: target.id, targetRevision: target.revision, requiredLevel: target.requiredLevel, evidence: input.evidence,
      validityEvents: input.validityEvents, now: input.now, pretestVerified: input.pretestVerifiedTargetIds.has(target.id) });
    const passed = valid.filter((evidence) => feedsLearning(evidence) && evidence.targetId === target.id && evidence.targetRevision === target.revision && evidence.verdict === 'pass').map((evidence) => evidence.level);
    const last = input.evidence.filter((evidence) => isTrial(evidence) && evidence.targetId === target.id && Date.parse(evidence.answeredAt) <= time)
      .reduce<Evidence | undefined>((latest, evidence) => !latest || compareTrials(evidence, latest) > 0 ? evidence : latest, undefined);
    return {
      targetId: target.id, covered: input.covered.has(target.id), nextLevel,
      itemReady: input.poolItems.some((item) => item.targetId === target.id && item.targetRevision === target.revision && item.level === nextLevel
        && item.itemId !== input.lastItemId && !passedItems.has(item.itemId)),
      highestPassedLevel: passed.length ? Math.max(...passed) as 1 | 2 | 3 : null,
      lastOutcome: last ? { outcome: last.verdict, level: last.level, origin: input.origins.get(last.administrationId) ?? 'study', answeredAt: last.answeredAt } : null,
    };
  });
}