import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { CodeRef, CodeRefValidation } from './repository-references.js';

const NonEmptyStringSchema = Type.String({ minLength: 1 });

const DifficultyBandSchema = Type.Union([
  Type.Literal('easy'),
  Type.Literal('intermediate'),
  Type.Literal('hard'),
]);
const MemoryMeasurementSchema = Type.Union([Type.Literal('recall'), Type.Literal('none')]);
const CriterionMeasurementSchema = Type.Union([Type.Literal('recall'), Type.Literal('application')]);
const CodeRefSchema = Type.Object(
  {
    path: NonEmptyStringSchema,
    startLine: Type.Optional(Type.Integer({ minimum: 1 })),
    endLine: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: false },
);
/** Identity of the attachment a passage was quoted from; the code sets it, never the model. */
const AttachmentPassageSourceSchema = Type.Object(
  { sourceKind: Type.Literal('attachment'), attachmentId: NonEmptyStringSchema, digest: Type.String({ pattern: '^[a-f0-9]{64}$' }), derivation: Type.Literal('quoted_passage') },
  { additionalProperties: false },
);
const CodeExcerptSchema = Type.Object(
  { path: NonEmptyStringSchema, startLine: Type.Integer({ minimum: 1 }), endLine: Type.Integer({ minimum: 1 }), content: Type.String(), source: Type.Optional(AttachmentPassageSourceSchema) },
  { additionalProperties: false },
);
/**
 * A material of the item. `text` is plain material described by its goal; a `diagram` or `chart` is fixed: the generator supplies
 * its source and a textual representation, the code checks and renders it with the item and keeps the drawing in `svg`.
 */
const ArtifactSchema = Type.Object(
  { type: NonEmptyStringSchema, goal: NonEmptyStringSchema, source: Type.Optional(NonEmptyStringSchema), semanticSummary: Type.Optional(NonEmptyStringSchema), svg: Type.Optional(NonEmptyStringSchema) },
  { additionalProperties: false },
);
const FIXED_ARTIFACT_TYPES: readonly string[] = ['diagram', 'chart'];
const ExerciseOptionSchema = Type.Object(
  {
    id: NonEmptyStringSchema,
    text: NonEmptyStringSchema,
    correct: Type.Boolean(),
    codeRef: Type.Optional(CodeRefSchema),
    distractorRationale: Type.Optional(NonEmptyStringSchema),
  },
  { additionalProperties: false },
);
const CompletionOptionSchema = Type.Object(
  {
    id: NonEmptyStringSchema,
    text: NonEmptyStringSchema,
    distractorRationale: Type.Optional(NonEmptyStringSchema),
  },
  { additionalProperties: false },
);
const CriterionSchema = Type.Object(
  {
    id: NonEmptyStringSchema,
    text: NonEmptyStringSchema,
    measurement: Type.Optional(CriterionMeasurementSchema),
  },
  { additionalProperties: false },
);
const CompletionSpaceSchema = Type.Object(
  {
    id: NonEmptyStringSchema,
    acceptedAnswers: Type.Array(NonEmptyStringSchema, { minItems: 1 }),
    options: Type.Optional(Type.Array(CompletionOptionSchema, { minItems: 1 })),
    measurement: Type.Optional(CriterionMeasurementSchema),
  },
  { additionalProperties: false },
);

const ExerciseItemFields = {
  itemId: NonEmptyStringSchema,
  knowledgeTarget: NonEmptyStringSchema,
  targetRevision: Type.Union([Type.Integer({ minimum: 1 }), NonEmptyStringSchema]),
  memoryMeasurement: MemoryMeasurementSchema,
  difficultyBand: DifficultyBandSchema,
  level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
  prompt: NonEmptyStringSchema,
  artifacts: Type.Optional(Type.Array(ArtifactSchema)),
  hints: Type.Optional(Type.Array(NonEmptyStringSchema)),
  estimatedDurationSeconds: Type.Integer({ minimum: 1 }),
  snapshotId: Type.Optional(NonEmptyStringSchema),
  /** Lines the prompt cites; the code embeds them as `codeExcerpts` read from the copy `snapshotId`. */
  codeRefs: Type.Optional(Type.Array(CodeRefSchema, { minItems: 1 })),
  codeExcerpts: Type.Optional(Type.Array(CodeExcerptSchema)),
  version: Type.Integer({ minimum: 1 }),
  status: Type.Union([Type.Literal('draft'), Type.Literal('validated'), Type.Literal('retired')]),
};
export type ExerciseDifficultyBand = Static<typeof DifficultyBandSchema>;

function itemObject<const T extends Record<string, TSchema>>(properties: T) {
  return Type.Object({ ...ExerciseItemFields, ...properties }, { additionalProperties: false });
}

const OpenExerciseItemSchema = itemObject({
  type: Type.Literal('open_short'),
  referenceAnswer: NonEmptyStringSchema,
  evaluation: Type.Object(
    { criteria: Type.Array(CriterionSchema, { minItems: 2, maxItems: 4 }) },
    { additionalProperties: false },
  ),
});

const MultipleChoiceExerciseItemSchema = itemObject({
  type: Type.Literal('multiple_choice'),
  options: Type.Array(ExerciseOptionSchema, { minItems: 2 }),
});

const TrueFalseExerciseItemSchema = itemObject({
  type: Type.Literal('true_false'),
  options: Type.Array(ExerciseOptionSchema, { minItems: 2, maxItems: 2 }),
});

const MatchingLeftItemSchema = Type.Object(
  {
    id: NonEmptyStringSchema,
    text: NonEmptyStringSchema,
    correctOptionId: NonEmptyStringSchema,
  },
  { additionalProperties: false },
);
const MatchingRightOptionSchema = Type.Object(
  {
    id: NonEmptyStringSchema,
    text: NonEmptyStringSchema,
    distractorRationale: Type.Optional(NonEmptyStringSchema),
  },
  { additionalProperties: false },
);
const MatchingExerciseItemSchema = itemObject({
  type: Type.Literal('matching'),
  leftItems: Type.Array(MatchingLeftItemSchema, { minItems: 3 }),
  rightOptions: Type.Array(MatchingRightOptionSchema, { minItems: 4 }),
});

const CompletionExerciseItemSchema = itemObject({
  type: Type.Literal('completion'),
  ordered: Type.Literal(true),
  spaces: Type.Array(CompletionSpaceSchema, { minItems: 1 }),
});

export const ExerciseItemSchema = Type.Union([
  OpenExerciseItemSchema,
  MultipleChoiceExerciseItemSchema,
  TrueFalseExerciseItemSchema,
  MatchingExerciseItemSchema,
  CompletionExerciseItemSchema,
]);

export type ExerciseItem = Static<typeof ExerciseItemSchema>;
type OpenExerciseItem = Static<typeof OpenExerciseItemSchema>;
type MultipleChoiceExerciseItem = Static<typeof MultipleChoiceExerciseItemSchema>;
type TrueFalseExerciseItem = Static<typeof TrueFalseExerciseItemSchema>;
type MatchingExerciseItem = Static<typeof MatchingExerciseItemSchema>;
type CompletionExerciseItem = Static<typeof CompletionExerciseItemSchema>;

export interface ExerciseItemValidationOptions {
  readonly repositoryReferences?: readonly CodeRefValidation[];
  /** The item is in the pool: its references were verified at admission against `snapshotId`. */
  readonly admittedReferences?: boolean;
}

export type ExerciseItemValidation =
  | { readonly valid: true; readonly item: ExerciseItem }
  | { readonly valid: false; readonly errors: readonly string[] };

function normalizeCompletionAnswer(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/gu, '');
}

function normalizeOptionPhrase(value: string): string {
  return value
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

const orderDependentOptions: Readonly<Record<string, true>> = {
  'tutte le precedenti': true,
  'tutte le risposte precedenti': true,
  'tutte quelle precedenti': true,
  'nessuna delle precedenti': true,
  'nessuna delle risposte precedenti': true,
  'all of the above': true,
  'all of the previous': true,
  'none of the above': true,
  'none of the previous': true,
  'both a and b': true,
  'both b and c': true,
  'both a and c': true,
  'neither a nor b': true,
  'neither b nor c': true,
  'neither a nor c': true,
};

function isOrderDependentOption(text: string): boolean {
  const normalized = normalizeOptionPhrase(text);
  return (
    orderDependentOptions[normalized] === true ||
    /^(?:all|none) (?:of )?(?:the )?(?:above|previous)(?: (?:options|answers))?$/.test(normalized) ||
    /^(?:both|neither) [a-z] (?:and|nor) [a-z]$/.test(normalized)
  );
}

function requestsUnorderedCompletionSet(prompt: string): boolean {
  return /\b(?:scrivi|indica|scegli|seleziona|write|name|choose|select)\s+(?:due|tre|quattro|cinque|2|3|4|5)\s+(?:delle|dei|fra|tra|of|from)\b/
    .test(normalizeOptionPhrase(prompt));
}

function isNonEmpty(value: string): boolean {
  return value.trim().length > 0;
}

function codeRefKey(reference: CodeRef): string {
  return JSON.stringify([reference.path, reference.startLine ?? null, reference.endLine ?? null]);
}

function addDuplicateValueIssue(values: readonly string[], description: string, errors: string[]): void {
  if (new Set(values).size !== values.length) errors.push(`${description} must be unique`);
}

function validateOptions(options: readonly Static<typeof ExerciseOptionSchema>[], errors: string[]): void {
  addDuplicateValueIssue(options.map(({ id }) => id), 'option IDs', errors);
  for (const option of options) {
    if (!isNonEmpty(option.id)) errors.push('option ID must not be blank');
    if (!isNonEmpty(option.text)) errors.push(`option ${option.id} must have nonblank text`);
    if (isOrderDependentOption(option.text)) errors.push(`option ${option.id} depends on option order`);
  }
}

function validateMemoryMeasurement(item: ExerciseItem, errors: string[]): void {
  if (item.level === 1 || item.level === 3) {
    if (item.memoryMeasurement !== 'none') errors.push(`level ${item.level} items must use memoryMeasurement none`);
    return;
  }
  if (item.memoryMeasurement !== 'recall') return;

  const hasHints = (item.hints?.length ?? 0) > 0;
  if (hasHints) errors.push('recall items must not include hints');

  if (item.type === 'open_short') {
    if (item.evaluation.criteria.some((criterion) => criterion.measurement !== 'recall')) {
      errors.push('every criterion in a recall item must explicitly measure recall');
    }
    return;
  }
  if (item.type === 'completion') {
    if (item.spaces.some((space) => space.options !== undefined)) {
      errors.push('recall items must not include options');
    }
    if (item.spaces.some((space) => space.measurement !== 'recall')) {
      errors.push('every completion space in a recall item must explicitly measure recall');
    }
    return;
  }
  errors.push('recall is only valid for open or option-free completion items at level 2');
}

function validateOpenItem(item: OpenExerciseItem, errors: string[]): void {
  if (item.level === 1) errors.push('open_short items cannot be level 1');
  if (!isNonEmpty(item.referenceAnswer)) errors.push('referenceAnswer must not be blank');
  const criteria = item.evaluation.criteria;
  addDuplicateValueIssue(criteria.map(({ id }) => id), 'criterion IDs', errors);
  for (const criterion of criteria) {
    if (!isNonEmpty(criterion.id)) errors.push('criterion ID must not be blank');
    if (!isNonEmpty(criterion.text)) errors.push(`criterion ${criterion.id} must have nonblank text`);
  }
}

export function countCorrectOptions(item: MultipleChoiceExerciseItem | TrueFalseExerciseItem): number {
  return item.options.reduce((count, option) => count + Number(option.correct), 0);
}

function validateMultipleChoiceItem(item: MultipleChoiceExerciseItem, errors: string[]): void {
  if (item.level !== 1) errors.push('multiple_choice items must be level 1');
  validateOptions(item.options, errors);
  const correctCount = countCorrectOptions(item);
  const incorrectCount = item.options.length - correctCount;
  if (correctCount !== 1 && !(correctCount >= 2 && incorrectCount >= 1)) {
    errors.push('multiple_choice items require either one correct option or at least two correct and one incorrect option');
  }
  const citedOptions = item.options.filter(({ codeRef }) => codeRef !== undefined);
  if (citedOptions.length > 0 && citedOptions.length !== item.options.length) {
    errors.push('repository-location items must cite a code reference for every option');
  }
}

function validateTrueFalseItem(item: TrueFalseExerciseItem, errors: string[]): void {
  if (item.level !== 1) errors.push('true_false items must be level 1');
  validateOptions(item.options, errors);
  if (countCorrectOptions(item) !== 1) {
    errors.push('true_false items require exactly one correct option');
  }
}

function validateMatchingItem(item: MatchingExerciseItem, errors: string[]): void {
  if (item.level !== 1) errors.push('matching items must be level 1');
  addDuplicateValueIssue(item.leftItems.map(({ id }) => id), 'matching left item IDs', errors);
  addDuplicateValueIssue(item.rightOptions.map(({ id }) => id), 'matching right option IDs', errors);
  for (const entry of item.leftItems) {
    if (!isNonEmpty(entry.id) || !isNonEmpty(entry.text) || !isNonEmpty(entry.correctOptionId)) {
      errors.push('matching left item IDs, text, and correct option IDs must not be blank');
    }
  }
  for (const option of item.rightOptions) {
    if (!isNonEmpty(option.id) || !isNonEmpty(option.text)) {
      errors.push('matching right option IDs and text must not be blank');
    }
  }
  const rightIds = new Set(item.rightOptions.map(({ id }) => id));
  const correctIds = item.leftItems.map(({ correctOptionId }) => correctOptionId);
  if (correctIds.some((id) => !rightIds.has(id))) errors.push('every matching item must refer to an existing right option');
  addDuplicateValueIssue(correctIds, 'matching correct option IDs', errors);
  if (rightIds.size <= item.leftItems.length) errors.push('matching items require at least one distractor on the right');
}

function validateCompletionItem(item: CompletionExerciseItem, errors: string[]): void {
  const spaces = item.spaces;
  if (requestsUnorderedCompletionSet(item.prompt)) {
    errors.push('completion prompt requests an unordered set of answers');
  }
  addDuplicateValueIssue(spaces.map(({ id }) => id), 'completion space IDs', errors);
  const hasOptions = spaces.some(({ options }) => options !== undefined);
  if (hasOptions && spaces.some(({ options }) => options === undefined)) {
    errors.push('completion items must provide options for every space or none');
  }
  if ((hasOptions && item.level !== 1) || (!hasOptions && item.level !== 2)) {
    errors.push('completion with options must be level 1 and completion without options must be level 2');
  }

  for (const space of spaces) {
    if (!isNonEmpty(space.id)) errors.push('completion space ID must not be blank');
    const normalizedAcceptedAnswers = space.acceptedAnswers.map(normalizeCompletionAnswer);
    if (normalizedAcceptedAnswers.some((answer) => answer.length === 0)) {
      errors.push(`completion space ${space.id} has an empty accepted answer after normalization`);
    }
    addDuplicateValueIssue(normalizedAcceptedAnswers, `accepted answers for space ${space.id}`, errors);

    if (!space.options) continue;
    const options = space.options;
    addDuplicateValueIssue(options.map(({ id }) => id), `option IDs for space ${space.id}`, errors);
    for (const option of options) {
      if (!isNonEmpty(option.id)) errors.push(`option ID for space ${space.id} must not be blank`);
    }
    const normalizedOptionTexts = options.map(({ text }) => normalizeCompletionAnswer(text));
    if (normalizedOptionTexts.some((text) => text.length === 0)) {
      errors.push(`completion space ${space.id} has a blank option`);
    }
    addDuplicateValueIssue(normalizedOptionTexts, `option texts for space ${space.id}`, errors);
    if (options.some(({ text }) => isOrderDependentOption(text))) {
      errors.push(`options for completion space ${space.id} depend on option order`);
    }
    const acceptedSet = new Set(normalizedAcceptedAnswers);
    const acceptedOptionCount = normalizedOptionTexts.filter((text) => acceptedSet.has(text)).length;
    if (acceptedOptionCount < 1 || options.length - acceptedOptionCount < 2) {
      errors.push(`completion space ${space.id} requires an accepted option and at least two distractors`);
    }
  }
}

/** Every code reference of an item: the cited lines and the options of «Dove succede?». */
export function exerciseCodeRefs(item: ExerciseItem): CodeRef[] {
  const options = item.type === 'multiple_choice' || item.type === 'true_false' ? item.options.flatMap(({ codeRef }) => (codeRef === undefined ? [] : [codeRef])) : [];
  return [...(item.codeRefs ?? []), ...options];
}

function validateRepositoryReferences(
  item: ExerciseItem,
  options: ExerciseItemValidationOptions,
  errors: string[],
): void {
  const references = exerciseCodeRefs(item);
  if ((item.type === 'multiple_choice' || item.type === 'true_false') && item.options.some(({ codeRef }) => codeRef) && item.options.some(({ codeRef }) => !codeRef)) {
    errors.push('every option of a repository-location item requires a code reference');
  }
  const results = options.repositoryReferences ?? [];
  if (references.length === 0) {
    if (results.length > 0) errors.push('repository validation results were provided for an item without code references');
    return;
  }
  // Repository references anchor to the copy `snapshotId`; an item citing only attachments is anchored by the identity of each quoted passage.
  const quotesOnlyAttachments = !!item.codeExcerpts?.length && item.codeExcerpts.every((excerpt) => excerpt.source !== undefined);
  if (!item.snapshotId && !quotesOnlyAttachments) errors.push('items with code references require snapshotId');
  // Admission verified the references against the copy `snapshotId`; correcting the item never re-reads the repository.
  if (options.admittedReferences) return;
  if (results.length !== references.length) {
    errors.push('every code reference requires one Repository validation result');
    return;
  }
  const remainingReferences = new Map<string, number>();
  for (const reference of references) {
    const key = codeRefKey(reference);
    remainingReferences.set(key, (remainingReferences.get(key) ?? 0) + 1);
  }
  for (const result of results) {
    const key = codeRefKey(result.reference);
    const remainingCount = remainingReferences.get(key);
    if (remainingCount === undefined || remainingCount === 0) {
      errors.push('Repository validation result does not match a code reference in the item');
      continue;
    }
    remainingReferences.set(key, remainingCount - 1);
    if (result.status !== 'valid') {
      errors.push(`Repository did not validate code reference ${result.reference.path}`);
    }
  }
  if ([...remainingReferences.values()].some((count) => count > 0)) {
    errors.push('every code reference requires one Repository validation result');
  }
}

export function validateExerciseItem(
  value: unknown,
  options: ExerciseItemValidationOptions = {},
): ExerciseItemValidation {
  if (!Value.Check(ExerciseItemSchema, value)) {
    const errors = [...Value.Errors(ExerciseItemSchema, value)].map(({ path, message }) => `${path || '/'} ${message}`);
    return { valid: false, errors };
  }

  const item = value as ExerciseItem;
  const errors: string[] = [];
  if (!isNonEmpty(item.itemId)) errors.push('itemId must not be blank');
  if (!isNonEmpty(item.knowledgeTarget)) errors.push('knowledgeTarget must not be blank');
  if (!isNonEmpty(item.prompt)) errors.push('prompt must not be blank');
  if (item.snapshotId !== undefined && !isNonEmpty(item.snapshotId)) errors.push('snapshotId must not be blank');
  for (const reference of exerciseCodeRefs(item)) {
    if (!isNonEmpty(reference.path)) errors.push('code reference path must not be blank');
  }
  if (item.estimatedDurationSeconds < 1 || !Number.isSafeInteger(item.estimatedDurationSeconds)) {
    errors.push('estimatedDurationSeconds must be a positive safe integer');
  }
  for (const hint of item.hints ?? []) {
    if (!isNonEmpty(hint)) errors.push('hints must not contain blank values');
  }
  for (const artifact of item.artifacts ?? []) {
    if (!isNonEmpty(artifact.type) || !isNonEmpty(artifact.goal)) errors.push('artifact type and goal must not be blank');
    if (artifact.type === 'interactive_chart') errors.push('an exercise uses only fixed diagrams and charts, never an interactive chart');
    else if (FIXED_ARTIFACT_TYPES.includes(artifact.type) && (!isNonEmpty(artifact.source ?? '') || !isNonEmpty(artifact.semanticSummary ?? ''))) errors.push(`a ${artifact.type} needs its source and a textual representation, checked together with the item`);
    else if (!FIXED_ARTIFACT_TYPES.includes(artifact.type) && (artifact.source !== undefined || artifact.semanticSummary !== undefined || artifact.svg !== undefined)) errors.push('only a diagram or a chart carries a source, a textual representation and a drawing');
  }

  switch (item.type) {
    case 'open_short':
      validateOpenItem(item, errors);
      break;
    case 'multiple_choice':
      validateMultipleChoiceItem(item, errors);
      break;
    case 'true_false':
      validateTrueFalseItem(item, errors);
      break;
    case 'matching':
      validateMatchingItem(item, errors);
      break;
    case 'completion':
      validateCompletionItem(item, errors);
      break;
  }
  validateMemoryMeasurement(item, errors);
  validateRepositoryReferences(item, options, errors);

  return errors.length === 0 ? { valid: true, item } : { valid: false, errors };
}

export const ClosedAnswerSchema = Type.Union([
  Type.Object(
    { type: Type.Literal('multiple_choice'), selectedOptionIds: Type.Array(NonEmptyStringSchema, { minItems: 1 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('true_false'), selectedOptionId: NonEmptyStringSchema },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('matching'),
      pairs: Type.Array(
        Type.Object(
          { leftId: NonEmptyStringSchema, rightId: NonEmptyStringSchema },
          { additionalProperties: false },
        ),
        { minItems: 1 },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      type: Type.Literal('completion'),
      answers: Type.Array(
        Type.Object(
          { spaceId: NonEmptyStringSchema, value: Type.String() },
          { additionalProperties: false },
        ),
        { minItems: 1 },
      ),
    },
    { additionalProperties: false },
  ),
]);

export type ClosedAnswer = Static<typeof ClosedAnswerSchema>;
export interface CriterionResult {
  readonly id: string;
  readonly met: boolean;
}
export type ExerciseScoringOutcome = 'pass' | 'partial' | 'fail';
export const EXERCISE_ENGINE_VERSION = 'exercise-engine-v1';
export const CLOSED_SCORER_VERSION = 'closed-scorer-v1';

export type ClosedCorrectionDetail =
  | {
      readonly type: 'multiple_choice';
      readonly selectedOptionIds: readonly string[];
      readonly incorrectSelectedOptionIds: readonly string[];
    }
  | {
      readonly type: 'true_false';
      readonly selectedOptionId: string;
    }
  | {
      readonly type: 'matching';
      readonly matches: readonly {
        readonly leftId: string;
        readonly selectedRightId: string | null;
        readonly correctRightId: string;
      }[];
    }
  | {
      readonly type: 'completion';
      readonly completions: readonly {
        readonly spaceId: string;
        readonly answer: string | null;
        readonly normalizedAnswer: string | null;
        readonly met: boolean;
      }[];
    };

export type ClosedCorrectionResult =
  | { readonly status: 'invalid_item'; readonly errors: readonly string[] }
  | { readonly status: 'invalid_answer'; readonly errors: readonly string[] }
  | {
      readonly status: 'scored';
      readonly outcome: ExerciseScoringOutcome;
      readonly criteria: readonly CriterionResult[];
      readonly detail: ClosedCorrectionDetail;
      readonly closedScorerVersion: typeof CLOSED_SCORER_VERSION;
      readonly engineVersion: typeof EXERCISE_ENGINE_VERSION;
    };

export function convertCriteriaToOutcome(criteria: readonly CriterionResult[]): ExerciseScoringOutcome {
  if (criteria.length === 0) throw new RangeError('at least one criterion is required');
  const metCount = criteria.reduce((count, criterion) => count + Number(criterion.met), 0);
  if (metCount === criteria.length) return 'pass';
  return metCount * 2 >= criteria.length ? 'partial' : 'fail';
}

function schemaValidationErrors(schema: TSchema, value: unknown): string[] {
  return [...Value.Errors(schema, value)].map(({ path, message }) => `${path || '/'} ${message}`);
}

function invalidAnswer(errors: readonly string[]): ClosedCorrectionResult {
  return { status: 'invalid_answer', errors };
}

function scoredClosedAnswer(
  outcome: ExerciseScoringOutcome,
  criteria: readonly CriterionResult[],
  detail: ClosedCorrectionDetail,
): ClosedCorrectionResult {
  return {
    status: 'scored',
    outcome,
    criteria,
    detail,
    closedScorerVersion: CLOSED_SCORER_VERSION,
    engineVersion: EXERCISE_ENGINE_VERSION,
  };
}

export function scoreClosedAnswer(
  itemValue: unknown,
  answerValue: unknown,
  options: ExerciseItemValidationOptions = {},
): ClosedCorrectionResult {
  const itemValidation = validateExerciseItem(itemValue, { admittedReferences: true, ...options });
  if (!itemValidation.valid) return { status: 'invalid_item', errors: itemValidation.errors };
  if (!Value.Check(ClosedAnswerSchema, answerValue)) {
    return invalidAnswer(schemaValidationErrors(ClosedAnswerSchema, answerValue));
  }

  const item = itemValidation.item;
  if (item.type === 'open_short') {
    return { status: 'invalid_item', errors: ['open_short items require Reviewer evaluation'] };
  }

  const answer = answerValue as ClosedAnswer;
  if (item.type !== answer.type) return invalidAnswer(['answer type does not match item type']);

  if (item.type === 'multiple_choice') {
    if (answer.type !== 'multiple_choice') return invalidAnswer(['answer type does not match item type']);
    const selectedIds = new Set(answer.selectedOptionIds);
    const errors: string[] = [];
    addDuplicateValueIssue(answer.selectedOptionIds, 'selected option IDs', errors);
    if (answer.selectedOptionIds.some((id) => !item.options.some((option) => option.id === id))) {
      errors.push('answer contains an unknown option ID');
    }
    if (countCorrectOptions(item) === 1 && answer.selectedOptionIds.length !== 1) {
      errors.push('single-choice answers must select exactly one option');
    }
    if (errors.length > 0) return invalidAnswer(errors);

    const selectedCorrect = item.options.filter(({ correct, id }) => correct && selectedIds.has(id));
    const incorrectSelectedOptionIds = item.options
      .filter(({ correct, id }) => !correct && selectedIds.has(id))
      .map(({ id }) => id);
    const satisfiedCount = Math.max(0, selectedCorrect.length - incorrectSelectedOptionIds.length);
    // The formula gives a count; tie its criterion IDs to the stable item order.
    const satisfiedCorrectOptionIds = new Set(selectedCorrect.slice(0, satisfiedCount).map(({ id }) => id));
    const criteria = item.options
      .filter(({ correct }) => correct)
      .map(({ id }) => ({ id, met: satisfiedCorrectOptionIds.has(id) }));
    const selectedOptionIds = item.options.filter(({ id }) => selectedIds.has(id)).map(({ id }) => id);
    return scoredClosedAnswer(
      convertCriteriaToOutcome(criteria),
      criteria,
      { type: 'multiple_choice', selectedOptionIds, incorrectSelectedOptionIds },
    );
  }

  if (item.type === 'true_false') {
    if (answer.type !== 'true_false') return invalidAnswer(['answer type does not match item type']);
    const selected = item.options.find(({ id }) => id === answer.selectedOptionId);
    if (!selected) return invalidAnswer(['answer contains an unknown option ID']);
    const correct = item.options.find(({ correct }) => correct);
    if (!correct) return { status: 'invalid_item', errors: ['true_false item has no correct option'] };
    const criteria = [{ id: correct.id, met: selected.id === correct.id }];
    return scoredClosedAnswer(
      convertCriteriaToOutcome(criteria),
      criteria,
      { type: 'true_false', selectedOptionId: selected.id },
    );
  }

  if (item.type === 'matching') {
    if (answer.type !== 'matching') return invalidAnswer(['answer type does not match item type']);
    const errors: string[] = [];
    addDuplicateValueIssue(answer.pairs.map(({ leftId }) => leftId), 'matched left IDs', errors);
    addDuplicateValueIssue(answer.pairs.map(({ rightId }) => rightId), 'matched right IDs', errors);
    const leftIds = new Set(item.leftItems.map(({ id }) => id));
    const rightIds = new Set(item.rightOptions.map(({ id }) => id));
    if (answer.pairs.some(({ leftId, rightId }) => !leftIds.has(leftId) || !rightIds.has(rightId))) {
      errors.push('answer contains an unknown matching ID');
    }
    if (errors.length > 0) return invalidAnswer(errors);
    const rightByLeftId = new Map(answer.pairs.map(({ leftId, rightId }) => [leftId, rightId]));
    const matches = item.leftItems.map(({ id, correctOptionId }) => ({
      leftId: id,
      selectedRightId: rightByLeftId.get(id) ?? null,
      correctRightId: correctOptionId,
    }));
    const criteria = matches.map(({ leftId, selectedRightId, correctRightId }) => ({
      id: leftId,
      met: selectedRightId === correctRightId,
    }));
    return scoredClosedAnswer(
      convertCriteriaToOutcome(criteria),
      criteria,
      { type: 'matching', matches },
    );
  }

  if (answer.type !== 'completion') return invalidAnswer(['answer type does not match item type']);
  const errors: string[] = [];
  addDuplicateValueIssue(answer.answers.map(({ spaceId }) => spaceId), 'completion space IDs', errors);
  const spaceIds = new Set(item.spaces.map(({ id }) => id));
  if (answer.answers.some(({ spaceId }) => !spaceIds.has(spaceId))) errors.push('answer contains an unknown completion space ID');
  if (answer.answers.every(({ value }) => value.trim().length === 0)) errors.push('a fully empty answer cannot be scored');
  for (const entry of answer.answers) {
    const space = item.spaces.find(({ id }) => id === entry.spaceId);
    if (space?.options && entry.value.trim().length > 0 && !space.options.some(({ id }) => id === entry.value)) {
      errors.push(`completion answer for ${entry.spaceId} is not a known option ID`);
    }
  }
  if (errors.length > 0) return invalidAnswer(errors);

  const answersBySpaceId = new Map(answer.answers.map(({ spaceId, value }) => [spaceId, value]));
  const completions = item.spaces.map((space) => {
    const submitted = answersBySpaceId.get(space.id);
    const option = submitted === undefined || submitted.trim().length === 0
      ? undefined
      : space.options?.find(({ id }) => id === submitted);
    const answerText = submitted === undefined || submitted.trim().length === 0
      ? null
      : option?.text ?? submitted;
    const normalizedAnswer = answerText === null ? null : normalizeCompletionAnswer(answerText);
    const acceptedAnswers = new Set(space.acceptedAnswers.map(normalizeCompletionAnswer));
    return {
      spaceId: space.id,
      answer: answerText,
      normalizedAnswer,
      met: normalizedAnswer !== null && acceptedAnswers.has(normalizedAnswer),
    };
  });
  const criteria = completions.map(({ spaceId, met }) => ({ id: spaceId, met }));
  return scoredClosedAnswer(
    convertCriteriaToOutcome(criteria),
    criteria,
    { type: 'completion', completions },
  );
}

const ReviewerCriterionVerdictSchema = Type.Union([
  Type.Object(
    { id: NonEmptyStringSchema, met: Type.Literal(true), quote: Type.String() },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      id: NonEmptyStringSchema, met: Type.Literal(false), quote: Type.Null(),
      /** The words of the exercise that ask for the missing part; null when the exercise never asks for it. */
      request: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    },
    { additionalProperties: false },
  ),
]);
const ReviewerMisconceptionSchema = Type.Object(
  { text: NonEmptyStringSchema, quote: Type.String(), criterionId: Type.Union([NonEmptyStringSchema, Type.Null()]) },
  { additionalProperties: false },
);
const ReviewerFlagSchema = Type.Union([
  Type.Literal('empty'),
  Type.Literal('off_topic'),
  Type.Literal('instruction_attempt'),
]);
export const ReviewerVerdictSchema = Type.Object(
  {
    criteria: Type.Array(ReviewerCriterionVerdictSchema, { minItems: 1, maxItems: 4 }),
    misconceptions: Type.Array(ReviewerMisconceptionSchema),
    flags: Type.Array(ReviewerFlagSchema),
  },
  { additionalProperties: false },
);

export const UNSTAMPED_REVIEWER_PROMPT_VERSION = 'reviewer-prompt-v2';
const PreviousReviewerVerdictSchema = Type.Object({
  ...ReviewerVerdictSchema.properties,
  misconceptions: Type.Array(Type.Omit(ReviewerMisconceptionSchema, ['criterionId'])),
}, { additionalProperties: false });

export function hasVisibleExerciseText(text: string): boolean {
  return /[^\s\p{Cc}\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u.test(text);
}

/** Only the excerpt the learner can read next to this criterion. */
export function criterionQuote(detail: unknown, criterionId: string): string | null {
  if (!detail || typeof detail !== 'object' || !('criterionVerdicts' in detail) || !Array.isArray(detail.criterionVerdicts)) return null;
  const verdicts: { id?: unknown; quote?: unknown }[] = detail.criterionVerdicts;
  const quote = verdicts.find((verdict) => verdict.id === criterionId)?.quote;
  return typeof quote === 'string' && hasVisibleExerciseText(quote) ? quote : null;
}

export type ReviewerVerdict = Static<typeof ReviewerVerdictSchema>;
export type ReviewerFlag = Static<typeof ReviewerFlagSchema>;
export interface ReviewerCorrectionDetail {
  readonly criterionVerdicts: ReviewerVerdict['criteria'];
  readonly flags: readonly ReviewerFlag[];
  readonly misconceptions: ReviewerVerdict['misconceptions'] | Static<typeof PreviousReviewerVerdictSchema>['misconceptions'];
}
export type ReviewerEvaluationResult =
  | { readonly status: 'invalid_item'; readonly errors: readonly string[] }
  | { readonly status: 'invalid_verdict'; readonly errors: readonly string[] }
  | {
      readonly status: 'scored';
      readonly outcome: ExerciseScoringOutcome;
      readonly criteria: readonly CriterionResult[];
      readonly detail: ReviewerCorrectionDetail;
      readonly reviewerVersion: string;
      readonly engineVersion: typeof EXERCISE_ENGINE_VERSION;
    };

export function isCompleteReviewerClaim(answer: string, quote: string): boolean {
  if (!quote || quote.trim() !== quote || quote.endsWith('?')) return false;
  for (const boundary of answer.matchAll(/(?:^|(?<=[.!?;])\s|\n)\s*/gu)) {
    const start = boundary.index + boundary[0].length;
    if (!answer.startsWith(quote, start)) continue;
    const rest = answer.slice(start + quote.length);
    if (/^(?:[.!;](?=\s|$)|[^\S\n]*(?:\n|$))/u.test(rest)) return true;
    if (/[.!;]$/u.test(quote) && /^\s/u.test(rest)) return true;
  }
  return false;
}

export function normalizeCitation(value: string): string {
  return value
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .replace(/\p{P}/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** What a learner still has to say on an exercise answered in part: the points kept as they are, and the words of the question asking for the others. */
export interface MissingPoints {
  readonly exerciseId: string;
  readonly keptCriterionIds: readonly string[];
  readonly missing: readonly { readonly id: string; readonly request: string }[];
}

/** Null when a missing point has no words of the question behind it: nothing precise can be asked again. */
export function missingPointsOf(exerciseId: string, criteria: readonly CriterionResult[], detail: unknown): MissingPoints | null {
  if (!detail || typeof detail !== 'object' || !('criterionVerdicts' in detail) || !Array.isArray(detail.criterionVerdicts)) return null;
  const verdicts: { id?: unknown; request?: unknown }[] = detail.criterionVerdicts;
  const keptCriterionIds = criteria.filter(({ met }) => met).map(({ id }) => id);
  const missing = criteria.filter(({ met }) => !met).flatMap(({ id }) => {
    const request = verdicts.find((verdict) => verdict.id === id)?.request;
    return typeof request === 'string' ? [{ id, request }] : [];
  });
  return keptCriterionIds.length > 0 && missing.length > 0 && keptCriterionIds.length + missing.length === criteria.length
    ? { exerciseId, keptCriterionIds, missing } : null;
}

/** The product rule from criterion verdicts to an outcome: an empty or off-topic answer fails, otherwise the criteria decide. */
export function outcomeOfCriteria(criteria: readonly CriterionResult[], flags: readonly ReviewerFlag[]): ExerciseScoringOutcome {
  return flags.some((flag) => flag === 'empty' || flag === 'off_topic') ? 'fail' : convertCriteriaToOutcome(criteria);
}

export type ReviewerVerdictScore =
  | { readonly status: 'invalid_verdict'; readonly errors: readonly string[] }
  | { readonly status: 'scored'; readonly outcome: ExerciseScoringOutcome; readonly criteria: readonly CriterionResult[]; readonly detail: ReviewerCorrectionDetail };

/**
 * Validates a Reviewer verdict against the criteria of an exercise and the answer it quotes, and grades it with the product rule.
 * `question`: the text the learner was asked. A criterion it never asks for (`request: null`) costs nothing; a request that is not in it
 * is dropped. `keptCriterionIds`: the points an earlier answer to the same exercise already met, which the Reviewer did not judge again.
 */
export function scoreReviewerVerdict(criterionIds: readonly string[], learnerAnswer: string, verdictValue: unknown,
  options: { readonly reviewerVersion?: string; readonly question?: string; readonly keptCriterionIds?: readonly string[] } = {}): ReviewerVerdictScore {
  const { reviewerVersion, question = '', keptCriterionIds = [] } = options;
  const schema = reviewerVersion?.startsWith(`${UNSTAMPED_REVIEWER_PROMPT_VERSION}/`) ? PreviousReviewerVerdictSchema : ReviewerVerdictSchema;
  if (!Value.Check(schema, verdictValue)) return { status: 'invalid_verdict', errors: schemaValidationErrors(schema, verdictValue) };

  const verdict = verdictValue as Static<typeof schema>;
  const errors: string[] = [];
  const answer = normalizeCitation(learnerAnswer);
  const kept = new Set(keptCriterionIds);
  const expectedIds = new Set(criterionIds.filter((id) => !kept.has(id)));
  const verdictById = new Map<string, ReviewerVerdict['criteria'][number]>();
  for (const criterion of verdict.criteria) {
    if (verdictById.has(criterion.id)) errors.push(`criterion ${criterion.id} appears more than once`);
    if (!expectedIds.has(criterion.id)) errors.push(`criterion ${criterion.id} is not in the item`);
    verdictById.set(criterion.id, criterion);
    if (criterion.met) {
      const quote = normalizeCitation(criterion.quote);
      if (quote.length === 0) errors.push(`criterion ${criterion.id} has an empty citation after normalization`);
      else if (!answer.includes(quote)) {
        errors.push(`criterion ${criterion.id} cites text absent from the learner answer`);
      }
    }
  }
  for (const id of expectedIds) {
    if (!verdictById.has(id)) errors.push(`criterion ${id} is missing from the verdict`);
  }
  for (const misconception of verdict.misconceptions) {
    const criterionId = 'criterionId' in misconception ? misconception.criterionId : undefined;
    if (typeof criterionId === 'string' && verdictById.get(criterionId)?.met !== false) {
      errors.push('misconception must refer to an unmet criterion or to none');
    }
    if (normalizeCitation(misconception.text).length === 0) {
      errors.push('misconception text must not be blank');
    }
    const quote = normalizeCitation(misconception.quote);
    if (quote.length === 0) errors.push('misconception citation is empty after normalization');
    else if (criterionId === null ? !isCompleteReviewerClaim(learnerAnswer, misconception.quote) : !answer.includes(quote)) {
      errors.push('misconception cites text absent from the learner answer');
    }
  }
  if (errors.length > 0) return { status: 'invalid_verdict', errors };

  const unanswered = verdict.flags.some((flag) => flag === 'empty' || flag === 'off_topic');
  const contradicted = new Set(verdict.misconceptions.flatMap((misconception) => 'criterionId' in misconception && misconception.criterionId !== null ? [misconception.criterionId] : []));
  const notAsked = new Set(unanswered ? [] : verdict.criteria.flatMap((criterion) =>
    !criterion.met && criterion.request === null && !contradicted.has(criterion.id) ? [criterion.id] : []));
  const criteria = criterionIds.filter((id) => !notAsked.has(id)).map((id) => ({ id, met: kept.has(id) || verdictById.get(id)?.met === true }));
  if (criteria.length === 0) return { status: 'invalid_verdict', errors: ['the exercise asks for none of its criteria'] };
  const asked = normalizeCitation(question);
  const criterionVerdicts = verdict.criteria.map((criterion) => {
    if (criterion.met || criterion.request === undefined || notAsked.has(criterion.id)) return criterion;
    const words = criterion.request === null ? '' : normalizeCitation(criterion.request);
    if (words && asked.includes(words)) return criterion;
    return { id: criterion.id, met: criterion.met, quote: criterion.quote };
  });
  return {
    status: 'scored',
    outcome: outcomeOfCriteria(criteria, verdict.flags),
    criteria,
    detail: { criterionVerdicts, flags: verdict.flags, misconceptions: verdict.misconceptions },
  };
}

export function evaluateReviewerVerdict(
  itemValue: unknown,
  learnerAnswer: string,
  verdictValue: unknown,
  reviewerVersion: string,
  keptCriterionIds: readonly string[] = [],
): ReviewerEvaluationResult {
  // The item is the administered copy: its references were verified at admission against `snapshotId`, never re-read (G19).
  const itemValidation = validateExerciseItem(itemValue, { admittedReferences: true });
  if (!itemValidation.valid) return { status: 'invalid_item', errors: itemValidation.errors };
  if (itemValidation.item.type !== 'open_short') {
    return { status: 'invalid_item', errors: ['Reviewer verdicts only apply to open_short items'] };
  }
  if (reviewerVersion.trim().length === 0) {
    return { status: 'invalid_verdict', errors: ['reviewerVersion must not be blank'] };
  }
  const score = scoreReviewerVerdict(itemValidation.item.evaluation.criteria.map(({ id }) => id), learnerAnswer, verdictValue,
    { reviewerVersion, question: itemValidation.item.prompt, keptCriterionIds });
  if (score.status === 'invalid_verdict') return score;
  return { ...score, reviewerVersion, engineVersion: EXERCISE_ENGINE_VERSION };
}
