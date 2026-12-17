import { hasPersistentError, validEvidence, validTrials } from './explain-again';
import { normalizeCitation } from './exercises';
import type { ExerciseDifficultyBand, ExerciseItem } from './exercises';
import { feedsLearning, type Evidence, type EvidenceValidityEvent } from './evidence';
import type { MemorySnapshot } from './progress';

export const PRODUCTIVE_DIFFICULTY_POLICY_VERSION = 'productive-difficulty-v4';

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
  for (const evidence of validEvidence(input)) latest.set(evidence.poolItemId, evidence);
  return new Set([...latest.values()].filter((evidence) => evidence.verdict === 'pass').map((evidence) => evidence.poolItemId));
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
}

export type ExerciseSelectionNote =
  | 'learner_request_quote_not_found'
  | 'persistent_error_cleared_by_help'
  | 'persistent_error_cleared_by_request'
  | 'recall_not_measured'
  | 'recall_due_ignored_for_level'
  | 'difficulty_band_unavailable'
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
  | 'history_item_missing';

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

function isReviewDue(input: ExerciseSelectionInput): boolean {
  const memory = input.memory;
  return memory?.status === 'scheduled' &&
    memory.targetId === input.targetId &&
    memory.targetRevision === input.targetRevision &&
    Date.parse(memory.dueAt) <= input.now.getTime();
}

/** At least one answer measured the recall of the target, so FSRS has a memory to schedule and the review plan can propose the target. */
function hasMeasuredRecall(input: ExerciseSelectionInput): boolean {
  const memory = input.memory;
  return memory?.status === 'scheduled' && memory.targetId === input.targetId && memory.targetRevision === input.targetRevision;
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
  if (latest && !latestItem) {
    return {
      status: 'blocked',
      reason: 'history_item_missing',
      policyVersion: PRODUCTIVE_DIFFICULTY_POLICY_VERSION,
      targetId: input.targetId,
      targetRevision: input.targetRevision,
      level: input.level,
      recentEvidenceIds: recent.map(({ id }) => id),
      learnerRequest: request,
      observedEloRating: input.eloRating,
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
      policyVersion: PRODUCTIVE_DIFFICULTY_POLICY_VERSION,
      targetId: input.targetId,
      targetRevision: input.targetRevision,
      level: input.level,
      recentEvidenceIds: recent.map(({ id }) => id),
      learnerRequest: request,
      observedEloRating: input.eloRating,
      requestedBand: baseBand,
      availability: null,
      ruleApplied: 'persistent_error_blocked',
      notes,
      baseBand,
      persistentError: true,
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
  } else if (persistentErrorGate && helped) {
    requestedBand = baseBand;
    ruleApplied = 'persistent_error_after_help_keeps_band';
    notes.push('persistent_error_cleared_by_help');
  } else if (!latest) {
    requestedBand = input.pretest ? 'easy' : 'intermediate';
    ruleApplied = input.pretest ? 'initial_easy_pretest' : 'initial_intermediate';
  } else if (latest.verdict === 'pass' && latest.perceivedDifficulty === 'easy') {
    requestedBand = shiftBand(baseBand, 1);
    ruleApplied = 'easy_pass_increases_band';
  } else if (latest.verdict === 'pass') {
    requestedBand = baseBand;
    ruleApplied = 'pass_keeps_band';
  } else {
    requestedBand = baseBand;
    ruleApplied = 'non_pass_keeps_band';
  }

  const reviewDue = isReviewDue(input);
  if (reviewDue && input.level !== 2) notes.push('recall_due_ignored_for_level');

  // A passed item does not come back, whatever administered it; a review may ask it again: a spaced recall of the same item is legitimate.
  const passed = input.source === 'review' ? new Set<string>() : passedItemIds(input);
  let candidates = input.items.filter(({ item, probe }) =>
    item.knowledgeTarget === input.targetId &&
    String(item.targetRevision) === input.targetRevision &&
    item.level === input.level &&
    item.status === 'validated' &&
    item.itemId !== input.lastExercise?.itemId &&
    !passed.has(item.itemId) &&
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

  const prepare = <Priority extends 'interactive' | 'background'>(priority: Priority, difficultyBand: ExerciseDifficultyBand = requestedBand) => ({
    targetId: input.targetId,
    targetRevision: input.targetRevision,
    level: input.level,
    difficultyBand,
    priority,
  });
  const common = (availability: SelectionAvailability): ExerciseSelectionDecision => ({
    policyVersion: PRODUCTIVE_DIFFICULTY_POLICY_VERSION,
    targetId: input.targetId,
    targetRevision: input.targetRevision,
    level: input.level,
    recentEvidenceIds: recent.map(({ id }) => id),
    learnerRequest: request,
    observedEloRating: input.eloRating,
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

  const requestedBandCandidates = candidates.filter(({ item }) => item.difficultyBand === requestedBand);
  const selectedBand = requestedBandCandidates.length > 0
    ? requestedBand
    : nearestAvailableBand(requestedBand, [...new Set(candidates.map(({ item }) => item.difficultyBand))]);
  const fallback = selectedBand !== requestedBand;
  // At the ceiling a satisfied target is not asked for more: the choice moves to another band without generating anything.
  if (satisfied) notes.push('no_new_item');
  else if (fallback) notes.push('difficulty_band_unavailable');
  if (!satisfied && fallback && backgroundBlocked) notes.push('verification_unavailable');

  const inBand = candidates.filter(({ item }) => item.difficultyBand === selectedBand);
  // A target learned on an item that measures no recall has no memory to schedule, and the review plan never proposes it. Until one
  // answer has measured its recall, a level 2 exercise is a recall item the learner has not seen, when the chosen band holds one. The
  // preference comes last: it never moves the difficulty band and never brings back a seen item.
  const firstRecall = input.level === 2 && !reviewDue && !hasMeasuredRecall(input)
    ? inBand.filter(({ item }) => item.memoryMeasurement === 'recall' && !seen.has(item.itemId))
    : [];
  const candidate = chooseLeastRecent(firstRecall.length > 0 ? firstRecall : inBand, mostRecentlyUsedAt(input.evidence), seen);

  return {
    ...common(satisfied ? 'no_new_item' : fallback ? 'band_unavailable' : 'requested_band'),
    notes,
    status: 'selected',
    candidate: candidate.item,
    candidatePoolItemVersion: candidate.poolItemVersion,
    selectedBand,
    preparation: fallback && !satisfied && !backgroundBlocked ? prepare('background') : null,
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
  return { ...(decision as unknown as ExerciseSelectionDecision), candidateItemId: candidate.itemId, candidatePoolItemVersion, selectedBand };
}
