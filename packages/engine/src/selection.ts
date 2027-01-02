import { hasPersistentError, validEvidence, validTrials } from './explain-again';
import { normalizeCitation } from './exercises';
import type { ExerciseDifficultyBand, ExerciseItem, MissingPoints } from './exercises';
import { feedsLearning, isTrial, type Evidence, type EvidenceValidityEvent } from './evidence';
import type { MemorySnapshot } from './progress';

export const PRODUCTIVE_DIFFICULTY_POLICY_VERSION = 'productive-difficulty-v5';

export interface StudyLevelInput {
  readonly targetId: string;
  readonly targetRevision: string;
  readonly requiredLevel: 1 | 2 | 3;
  /** The learner's evidence of any origin; a pretest answer never counts. */
  readonly evidence: readonly Evidence[];
  readonly validityEvents: readonly EvidenceValidityEvent[];
  readonly now: Date;
  /** The pretest oriented the target's concept as `verified_l2`: its targets start at level 2. */
  readonly pretestVerified: boolean;
}

/**
 * The level of the next study exercise of a target: one above the highest level with a valid pass of the current revision, never above
 * the level the target requires. With no such pass it starts at level 1, or at level 2 for a concept the pretest verified; a pretest
 * answer itself is a hint and never a pass here. A non-pass never lowers it; a target passed at its required level is practised there.
 */
export function studyExerciseLevel(input: StudyLevelInput): 1 | 2 | 3 {
  const top = Math.max(input.pretestVerified ? 1 : 0, ...validEvidence(input)
    .filter((evidence) => feedsLearning(evidence) && evidence.targetId === input.targetId && evidence.targetRevision === input.targetRevision && evidence.verdict === 'pass')
    .map((evidence) => evidence.level));
  return Math.min(top + 1, input.requiredLevel) as 1 | 2 | 3;
}

/** The items whose latest valid evidence is a pass, whatever administered them: a study exercise never serves them again. */
export function passedItemIds(input: Pick<ExerciseSelectionInput, 'evidence' | 'validityEvents' | 'now'>): Set<string> {
  const latest = new Map<string, Evidence>();
  for (const evidence of validEvidence(input)) {
    if (isTrial(evidence)) latest.set(evidence.poolItemId, evidence);
  }
  return new Set([...latest.values()].filter((evidence) => evidence.verdict === 'pass').map((evidence) => evidence.poolItemId));
}

/**
 * The items a study exercise never serves again: every one the learner answered, whatever the outcome, since its solution was shown. Of a
 * pretest only the passed probes: a new run may ask the others again.
 */
function spentItemIds(input: ExerciseSelectionInput): Set<string> {
  if (input.source === 'review') return new Set();
  return input.pretest ? passedItemIds(input) : answeredItemIds(input.evidence);
}

export function answeredItemIds(evidence: readonly Evidence[]): Set<string> {
  return new Set(evidence.filter((fact) => isTrial(fact) && fact.verdict !== 'technical_failure').map(({ poolItemId }) => poolItemId));
}

/** The points to ask again after the target's latest valid trial, when it was answered «In parte». */
export function pointsToComplete(latest: Evidence | undefined): MissingPoints | undefined {
  return latest?.verdict === 'partial' ? latest.missingPoints : undefined;
}

export type LearnerRequestKind = 'more_challenge' | 'consolidate' | 'less_load';

export interface ExerciseSelectionRequest {
  readonly kind: LearnerRequestKind;
  readonly quote: string;
}

export interface ExerciseSelectionItem {
  readonly item: ExerciseItem;
  /** Exact immutable version key matched against Evidence.poolItemVersion. */
  readonly poolItemVersion: string;
  /** Prepared as a pretest probe: only the pretest serves it, and the pretest serves nothing else. */
  readonly probe?: boolean;
}

export interface LearnerMessage {
  readonly role: 'learner' | 'tutor';
  readonly content: string;
  readonly sequence: number;
}

export interface SelectionHelp {
  readonly targetId: string;
  readonly kind: 'explain' | 'artifact';
  /** The caller records that the session help followed this target evidence. */
  readonly afterEvidenceId: string;
}

export interface ExerciseSelectionInput {
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: 1 | 2 | 3;
  /** `review`: the code administers what the day's review plan proposes; a due L2 review then never falls back to non-recall items. */
  readonly source: 'tutor_study' | 'code_selected' | 'review';
  readonly now: Date;
  /** Includes exact retired versions referenced by evidence and current pool items. */
  readonly items: readonly ExerciseSelectionItem[];
  /** Cross-session evidence history for the current learner. */
  readonly evidence: readonly Evidence[];
  readonly validityEvents: readonly EvidenceValidityEvent[];
  readonly learnerMessages: readonly LearnerMessage[];
  readonly learnerRequest: ExerciseSelectionRequest | null;
  readonly lastExercise: { readonly itemId: string; readonly sequence: number } | null;
  readonly helpSinceEvidence: readonly SelectionHelp[];
  readonly memory: MemorySnapshot | null;
  /** Retained for audit; Elo is deliberately not used to compute the requested band. */
  readonly eloRating: number | null;
  /** Pool items the learner has been shown (any outcome). Defaults to the items of the evidence. */
  readonly seenItemIds?: readonly string[];
  /** The target lacks the evidence its level requires: it is not learned yet, or it has to be reconfirmed. Only the Tutor's study turns stop at a satisfied target. */
  readonly targetNeedsEvidence: boolean;
  /** Preparations the caller cannot queue (the last one for the combination ended in `hold` or failed). */
  readonly blockedPreparations: { readonly interactive: boolean; readonly bands: readonly ExerciseDifficultyBand[] };
  /** The time left in a review session: an item estimated longer never fits, so a review never overruns in secret. */
  readonly maxDurationSeconds?: number;
  /** A pretest question: only probes are candidates, and a target with no valid trial starts from the easy band instead of the intermediate one. */
  readonly pretest?: boolean;
  /** An ordinary study exercise: after an answer «In parte» it asks only for the missing points of the same question. */
  readonly completion?: boolean;
}

export type ExerciseSelectionNote =
  | 'learner_request_quote_not_found'
  | 'persistent_error_cleared_by_help'
  | 'persistent_error_cleared_by_request'
  | 'recall_not_measured'
  | 'recall_due_ignored_for_level'
  | 'difficulty_band_unavailable'
  | 'first_recall_outside_band'
  | 'no_new_item'
  | 'verification_unavailable'
  | 'history_item_missing';

/** How the pool answered the requested band: the three «not available» outcomes are told apart. */
export type SelectionAvailability =
  | 'requested_band'
  | 'band_unavailable'
  | 'no_new_item'
  | 'no_eligible_item'
  | 'verification_unavailable';

export type SelectionRule =
  | 'initial_intermediate'
  | 'initial_easy_pretest'
  | 'learner_more_challenge'
  | 'learner_consolidate'
  | 'learner_less_load'
  | 'easy_pass_increases_band'
  | 'pass_keeps_band'
  | 'non_pass_keeps_band'
  | 'persistent_error_blocked'
  | 'persistent_error_after_help_keeps_band'
  | 'history_item_missing'
  | 'completes_missing_points';

export type ExerciseSelectionRequestDecision =
  | { readonly status: 'none' }
  | { readonly status: 'verified'; readonly kind: LearnerRequestKind; readonly quote: string }
  | {
      readonly status: 'ignored';
      readonly kind: LearnerRequestKind;
      readonly quote: string;
      readonly reason: 'quote_not_found';
    };

export interface ExerciseSelectionDecision {
  readonly policyVersion: typeof PRODUCTIVE_DIFFICULTY_POLICY_VERSION;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: 1 | 2 | 3;
  readonly recentEvidenceIds: readonly string[];
  readonly learnerRequest: ExerciseSelectionRequestDecision;
  readonly observedEloRating: number | null;
  readonly requestedBand: ExerciseDifficultyBand | null;
  /** Null while the policy stopped before looking at the pool (a blocked action). */
  readonly availability: SelectionAvailability | null;
  readonly ruleApplied: SelectionRule;
  readonly notes: readonly ExerciseSelectionNote[];
  /** Whether the memory review of the target was due: the notes only tell the cases in which it changed nothing. Absent when the policy stopped before looking at it. */
  readonly recallDue?: boolean;
  /** Whether no hard item the learner has never seen was eligible (the ceiling). Absent when the policy stopped before looking at the pool. */
  readonly hardCeiling?: boolean;
  /** The band of the last valid trial, where the rules start from: a shift that hits an edge of the scale leaves the band where it was. Stored for the tester, not published to the learner. */
  readonly baseBand?: ExerciseDifficultyBand;
  /** Whether the last two valid trials were both not passed, whatever the source of the request decides about blocking. Stored for the tester, not published to the learner. */
  readonly persistentError?: boolean;
}

export type ExerciseSelectionResult = ExerciseSelectionDecision & (
  | {
      readonly status: 'selected';
      readonly candidate: ExerciseItem;
      readonly candidatePoolItemVersion: string;
      readonly selectedBand: ExerciseDifficultyBand;
      /** The same question again, only for the points its last answer missed. */
      readonly completes?: MissingPoints;
      readonly preparation: {
        readonly targetId: string;
        readonly targetRevision: string;
        readonly level: 1 | 2 | 3;
        readonly difficultyBand: ExerciseDifficultyBand;
        readonly priority: 'background';
      } | null;
    }
  | {
      readonly status: 'preparation_required';
      readonly reason: 'no_eligible_item';
      readonly preparation: {
        readonly targetId: string;
        readonly targetRevision: string;
        readonly level: 1 | 2 | 3;
        readonly difficultyBand: ExerciseDifficultyBand;
        readonly priority: 'interactive';
      };
    }
  | {
      readonly status: 'blocked';
      readonly reason: 'persistent_error' | 'history_item_missing' | 'no_new_item' | 'verification_unavailable';
    }
);

const bands: readonly ExerciseDifficultyBand[] = ['easy', 'intermediate', 'hard'];

function bandIndex(band: ExerciseDifficultyBand): number {
  return bands.indexOf(band);
}

function shiftBand(band: ExerciseDifficultyBand, amount: -1 | 1): ExerciseDifficultyBand {
  return bands[Math.max(0, Math.min(bands.length - 1, bandIndex(band) + amount))]!;
}

function compareIds(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function verifiedLearnerRequest(input: ExerciseSelectionInput): ExerciseSelectionRequestDecision {
  const request = input.learnerRequest;
  if (!request) return { status: 'none' };

  const normalizedQuote = normalizeCitation(request.quote);
  const found = normalizedQuote.length > 0 && input.learnerMessages.some((message) =>
    message.role === 'learner' &&
    (input.lastExercise === null || message.sequence > input.lastExercise.sequence) &&
    normalizeCitation(message.content).includes(normalizedQuote),
  );
  return found
    ? { status: 'verified', kind: request.kind, quote: request.quote }
    : { status: 'ignored', kind: request.kind, quote: request.quote, reason: 'quote_not_found' };
}

function hasHelpSince(input: ExerciseSelectionInput, evidence: Evidence): boolean {
  return input.helpSinceEvidence.some((help) =>
    help.targetId === input.targetId &&
    help.afterEvidenceId === evidence.id &&
    (help.kind === 'explain' || help.kind === 'artifact'),
  );
}

function mostRecentlyUsedAt(evidence: readonly Evidence[]): Map<string, number> {
  const byItem = new Map<string, number>();
  for (const fact of evidence) {
    const answeredAt = Date.parse(fact.answeredAt);
    const previous = byItem.get(fact.poolItemId);
    if (previous === undefined || answeredAt > previous) byItem.set(fact.poolItemId, answeredAt);
  }
  return byItem;
}

/** An item never shown comes first (one shown without an outcome has no evidence date, but it is not new); then the least recently used. */
function chooseLeastRecent(
  candidates: readonly ExerciseSelectionItem[],
  usedAt: ReadonlyMap<string, number>,
  seen: ReadonlySet<string>,
): ExerciseSelectionItem {
  return [...candidates].sort((left, right) =>
    Number(seen.has(left.item.itemId)) - Number(seen.has(right.item.itemId)) ||
    (usedAt.get(left.item.itemId) ?? Number.NEGATIVE_INFINITY) -
      (usedAt.get(right.item.itemId) ?? Number.NEGATIVE_INFINITY) ||
    compareIds(left.item.itemId, right.item.itemId),
  )[0]!;
}

/** An equidistant fallback prefers the lower difficulty band. */
function nearestAvailableBand(
  requestedBand: ExerciseDifficultyBand,
  availableBands: readonly ExerciseDifficultyBand[],
): ExerciseDifficultyBand {
  return [...availableBands].sort((left, right) =>
    Math.abs(bandIndex(left) - bandIndex(requestedBand)) - Math.abs(bandIndex(right) - bandIndex(requestedBand)) ||
    bandIndex(left) - bandIndex(right),
  )[0]!;
}

export function selectProductiveExercise(input: ExerciseSelectionInput): ExerciseSelectionResult {
  const recent = validTrials(input).slice(-3);
  const latest = recent.at(-1);
  const request = verifiedLearnerRequest(input);
  const notes: ExerciseSelectionNote[] = [];
  if (request.status === 'ignored') notes.push('learner_request_quote_not_found');

  const latestItem = latest && input.items.find(({ item, poolItemVersion }) =>
    item.itemId === latest.poolItemId &&
    poolItemVersion === latest.poolItemVersion &&
    item.knowledgeTarget === input.targetId &&
    String(item.targetRevision) === input.targetRevision &&
    item.level === input.level,
  );
  const audit = {
    policyVersion: PRODUCTIVE_DIFFICULTY_POLICY_VERSION,
    targetId: input.targetId,
    targetRevision: input.targetRevision,
    level: input.level,
    recentEvidenceIds: recent.map(({ id }) => id),
    learnerRequest: request,
    observedEloRating: input.eloRating,
  } as const;
  if (latest && !latestItem) {
    return {
      status: 'blocked',
      reason: 'history_item_missing',
      ...audit,
      requestedBand: null,
      availability: null,
      ruleApplied: 'history_item_missing',
      notes: [...notes, 'history_item_missing'],
    };
  }

  const baseBand = latestItem?.item.difficultyBand ?? 'intermediate';
  const persistentError = hasPersistentError(recent);
  const helped = latest ? hasHelpSince(input, latest) : false;
  const persistentErrorGate = input.source === 'tutor_study' && persistentError;

  if (persistentErrorGate && !helped && request.status !== 'verified') {
    return {
      status: 'blocked',
      reason: 'persistent_error',
      ...audit,
      requestedBand: baseBand,
      availability: null,
      ruleApplied: 'persistent_error_blocked',
      notes,
      baseBand,
      persistentError: true,
    };
  }

  const missingPoints = input.completion && request.status !== 'verified' ? pointsToComplete(latest) : undefined;
  if (missingPoints && latestItem && latestItem.item.status === 'validated') {
    if (persistentErrorGate) notes.push('persistent_error_cleared_by_help');
    return {
      status: 'selected',
      ...audit,
      requestedBand: baseBand,
      availability: 'requested_band',
      ruleApplied: 'completes_missing_points',
      notes,
      baseBand,
      persistentError,
      candidate: latestItem.item,
      candidatePoolItemVersion: latestItem.poolItemVersion,
      selectedBand: baseBand,
      completes: missingPoints,
      preparation: null,
    };
  }

  let requestedBand: ExerciseDifficultyBand;
  let ruleApplied: SelectionRule;
  if (request.status === 'verified') {
    if (request.kind === 'more_challenge') {
      requestedBand = shiftBand(baseBand, 1);
      ruleApplied = 'learner_more_challenge';
    } else {
      requestedBand = shiftBand(baseBand, -1);
      ruleApplied = request.kind === 'consolidate' ? 'learner_consolidate' : 'learner_less_load';
    }
    if (persistentErrorGate) notes.push('persistent_error_cleared_by_request');
  } else if (persistentErrorGate) {
    requestedBand = baseBand;
    ruleApplied = 'persistent_error_after_help_keeps_band';
    notes.push('persistent_error_cleared_by_help');
  } else if (!latest) {
    requestedBand = input.pretest ? 'easy' : 'intermediate';
    ruleApplied = input.pretest ? 'initial_easy_pretest' : 'initial_intermediate';
  } else if (latest.verdict === 'pass' && latest.perceivedDifficulty === 'easy') {
    requestedBand = shiftBand(baseBand, 1);
    ruleApplied = 'easy_pass_increases_band';
  } else {
    requestedBand = baseBand;
    ruleApplied = latest.verdict === 'pass' ? 'pass_keeps_band' : 'non_pass_keeps_band';
  }

  const { memory } = input;
  const hasMeasuredRecall = memory?.status === 'scheduled' && memory.targetId === input.targetId && memory.targetRevision === input.targetRevision;
  const reviewDue = hasMeasuredRecall && Date.parse(memory.dueAt) <= input.now.getTime();
  if (reviewDue && input.level !== 2) notes.push('recall_due_ignored_for_level');

  // An answered item does not come back, whatever administered it; a review may ask it again: a spaced recall of the same item is legitimate.
  const spent = spentItemIds(input);
  let candidates = input.items.filter(({ item, probe }) =>
    item.knowledgeTarget === input.targetId &&
    String(item.targetRevision) === input.targetRevision &&
    item.level === input.level &&
    item.status === 'validated' &&
    item.itemId !== input.lastExercise?.itemId &&
    !spent.has(item.itemId) &&
    (probe === true) === (input.pretest === true) &&
    (input.maxDurationSeconds === undefined || item.estimatedDurationSeconds <= input.maxDurationSeconds),
  );

  if (reviewDue && input.level === 2) {
    const recallCandidates = candidates.filter(({ item }) => item.memoryMeasurement === 'recall');
    if (recallCandidates.length > 0 || input.source === 'review') candidates = recallCandidates;
    else notes.push('recall_not_measured');
  }

  const seen = new Set(input.seenItemIds ?? input.evidence.map(({ poolItemId }) => poolItemId));
  const isSeenHard = ({ item }: ExerciseSelectionItem) => item.difficultyBand === 'hard' && seen.has(item.itemId);
  // A spaced review may reuse a hard item only when no other eligible item fits. The project's last item was excluded above.
  const atCeiling = requestedBand === 'hard' && !candidates.some(({ item }) => item.difficultyBand === 'hard' && !seen.has(item.itemId));
  if (atCeiling && (input.source !== 'review' || !candidates.every(isSeenHard))) {
    candidates = candidates.filter((candidate) => !isSeenHard(candidate));
  }

  const prepare = <Priority extends 'interactive' | 'background'>(priority: Priority) => ({
    targetId: input.targetId,
    targetRevision: input.targetRevision,
    level: input.level,
    difficultyBand: requestedBand,
    priority,
  });
  const common = (availability: SelectionAvailability): ExerciseSelectionDecision => ({
    ...audit,
    requestedBand,
    availability,
    ruleApplied,
    notes,
    recallDue: reviewDue,
    hardCeiling: atCeiling,
    baseBand,
    persistentError,
  });
  const backgroundBlocked = input.blockedPreparations.bands.includes(requestedBand);
  // A direct request (a check, a test-out) is not the Tutor's escalation: when nothing else is eligible it is served as before, with a new item.
  const satisfied = atCeiling && !input.targetNeedsEvidence && input.source === 'tutor_study';

  if (candidates.length === 0) {
    if (satisfied) {
      notes.push('no_new_item');
      return { ...common('no_new_item'), status: 'blocked', reason: 'no_new_item' };
    }
    if (input.blockedPreparations.interactive) {
      notes.push('verification_unavailable');
      return { ...common('verification_unavailable'), status: 'blocked', reason: 'verification_unavailable' };
    }
    return {
      ...common('no_eligible_item'),
      status: 'preparation_required',
      reason: 'no_eligible_item',
      preparation: prepare('interactive'),
    };
  }

  let selectedBand = requestedBand;
  let inBand = candidates.filter(({ item }) => item.difficultyBand === requestedBand);
  if (inBand.length === 0) {
    selectedBand = nearestAvailableBand(requestedBand, [...new Set(candidates.map(({ item }) => item.difficultyBand))]);
    inBand = candidates.filter(({ item }) => item.difficultyBand === selectedBand);
  }
  const fallback = selectedBand !== requestedBand;
  // At the ceiling a satisfied target is not asked for more: the choice moves to another band without generating anything.
  let availability: SelectionAvailability = 'requested_band';
  if (satisfied) {
    availability = 'no_new_item';
    notes.push('no_new_item');
  } else if (fallback) {
    availability = 'band_unavailable';
    notes.push('difficulty_band_unavailable');
    if (backgroundBlocked) notes.push('verification_unavailable');
  }

  // A target learned on an item that measures no recall has no memory to schedule, and the review plan never proposes it. Until one
  // answer has measured its recall, a level 2 exercise is a recall item the learner has not seen: of the chosen band when it holds one,
  // else of the nearest band that does. A seen item never comes back for it.
  if (input.level === 2 && !hasMeasuredRecall) {
    const unseenRecalls = candidates.filter(({ item }) => item.memoryMeasurement === 'recall' && !seen.has(item.itemId));
    if (unseenRecalls.length > 0) {
      const recallBand = nearestAvailableBand(selectedBand, [...new Set(unseenRecalls.map(({ item }) => item.difficultyBand))]);
      if (recallBand !== selectedBand) notes.push('first_recall_outside_band');
      selectedBand = recallBand;
      inBand = unseenRecalls.filter(({ item }) => item.difficultyBand === recallBand);
    }
  }
  const candidate = chooseLeastRecent(inBand, mostRecentlyUsedAt(input.evidence), seen);

  return {
    ...common(availability),
    status: 'selected',
    candidate: candidate.item,
    candidatePoolItemVersion: candidate.poolItemVersion,
    selectedBand,
    preparation: availability === 'band_unavailable' && !backgroundBlocked ? prepare('background') : null,
  };
}

/**
 * The decision of a block, as it is kept when no administration exists: the same audit fields as a selection, the reason of the block, and
 * never an item or the observed Elo (which stays out of every view; a block has no administration to hold it).
 */
export type ExerciseSelectionBlockRecord = Omit<ExerciseSelectionDecision, 'observedEloRating'> & { readonly blockedReason: Extract<ExerciseSelectionResult, { status: 'blocked' }>['reason'] };
export function recordSelectionBlock(result: Extract<ExerciseSelectionResult, { status: 'blocked' }>): ExerciseSelectionBlockRecord {
  const record: Record<string, unknown> = { ...result, blockedReason: result.reason };
  for (const field of ['status', 'reason', 'observedEloRating']) delete record[field];
  return record as unknown as ExerciseSelectionBlockRecord;
}

/** The decision as it is stored with an administration: the audit fields and the chosen item by identity, never the item content. */
export function recordSelection(result: Extract<ExerciseSelectionResult, { status: 'selected' }>): ExerciseSelectionDecision & { readonly candidateItemId: string; readonly candidatePoolItemVersion: string; readonly selectedBand: ExerciseDifficultyBand } {
  const { candidate, candidatePoolItemVersion, selectedBand, ...rest } = result;
  const decision: Record<string, unknown> = { ...rest };
  delete decision.status;
  delete decision.preparation;
  delete decision.completes;
  return { ...(decision as unknown as ExerciseSelectionDecision), candidateItemId: candidate.itemId, candidatePoolItemVersion, selectedBand };
}
