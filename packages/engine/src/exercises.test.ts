import { describe, expect, it } from 'vitest';

import { Value } from '@sinclair/typebox/value';
import {
  convertCriteriaToOutcome,
  evaluateReviewerVerdict,
  exerciseCodeRefs,
  ExerciseItemSchema,
  ReviewerVerdictSchema,
  missingPointsOf,
  scoreReviewerVerdict,
  scoreClosedAnswer,
  validateExerciseItem,
} from './index.js';

const openItem = {
  itemId: 'replication-lag/L2/003',
  knowledgeTarget: 'replication-lag',
  targetRevision: 1,
  memoryMeasurement: 'none',
  difficultyBand: 'intermediate',
  level: 2,
  type: 'open_short',
  prompt: 'Un utente modifica il proprio profilo e subito dopo lo rilegge da una replica. Quale comportamento potrebbe osservare e perché?',
  artifacts: [{ type: 'diagram', goal: 'Mostrare un primary e tre replica con replication lag su una replica', source: 'flowchart LR\n  Primary --> Replica1\n  Primary --> Replica2\n  Primary --> Replica3', semanticSummary: 'Un primary scrive su tre replica; la terza ha un replication lag.' }],
  estimatedDurationSeconds: 90,
  referenceAnswer: 'Potrebbe rivedere il profilo vecchio: la replica non ha ancora ricevuto la modifica dal primary (replication lag).',
  evaluation: {
    criteria: [
      { id: 'c1', text: 'Identifica la possibilità di leggere il dato precedente' },
      { id: 'c2', text: 'Collega il problema al replication lag' },
    ],
  },
  version: 1,
  status: 'validated',
};

const multipleChoiceItem = {
  itemId: 'replica-roles/L1/002',
  knowledgeTarget: 'replica-roles',
  targetRevision: 1,
  memoryMeasurement: 'none',
  difficultyBand: 'intermediate',
  level: 1,
  type: 'multiple_choice',
  prompt: 'In una configurazione primary-replica, dove vengono eseguite le scritture?',
  options: [
    { id: 'o1', text: 'Sul primary', correct: true },
    { id: 'o2', text: 'Su una replica scelta a caso', correct: false },
    { id: 'o3', text: 'Sulla replica meno carica', correct: false },
    { id: 'o4', text: 'Su tutte le replica in parallelo', correct: false },
  ],
  estimatedDurationSeconds: 20,
  version: 1,
  status: 'validated',
};

const whereItHappensItem = {
  itemId: 'outcome-calculation/L1/001',
  knowledgeTarget: 'outcome-calculation',
  targetRevision: 1,
  memoryMeasurement: 'none',
  difficultyBand: 'intermediate',
  level: 1,
  type: 'multiple_choice',
  prompt: 'Il Reviewer ha giudicato i criteri di una risposta aperta. In quale pacchetto si calcola l\'esito pass, partial o fail?',
  options: [
    { id: 'o1', text: 'packages/engine', correct: true, codeRef: { path: 'packages/engine' } },
    { id: 'o2', text: 'packages/llm', correct: false, codeRef: { path: 'packages/llm' } },
    { id: 'o3', text: 'apps/worker', correct: false, codeRef: { path: 'apps/worker' } },
    { id: 'o4', text: 'packages/db', correct: false, codeRef: { path: 'packages/db' } },
  ],
  snapshotId: 'snap-0012',
  estimatedDurationSeconds: 20,
  version: 1,
  status: 'validated',
};

const completionItem = {
  itemId: 'consistency/L2/001',
  knowledgeTarget: 'consistency',
  targetRevision: 1,
  memoryMeasurement: 'none',
  difficultyBand: 'intermediate',
  level: 2,
  type: 'completion',
  prompt: 'Completa la frase in ordine.',
  ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['read after write'] }],
  estimatedDurationSeconds: 30,
  version: 1,
  status: 'validated',
};

describe('validateExerciseItem', () => {
  it('accepts the approved roadmap revision identifier without loss', () => {
    expect(validateExerciseItem({ ...openItem, targetRevision: 'r1' }).valid).toBe(true);
  });

  it('accepts the normative open, single-choice, and repository-location items', () => {
    expect(validateExerciseItem(openItem).valid).toBe(true);
    expect(validateExerciseItem(multipleChoiceItem).valid).toBe(true);
    expect(validateExerciseItem(whereItHappensItem, {
      repositoryReferences: [
        { status: 'valid', reference: { path: 'packages/engine' }, kind: 'directory' },
        { status: 'valid', reference: { path: 'packages/llm' }, kind: 'directory' },
        { status: 'valid', reference: { path: 'apps/worker' }, kind: 'directory' },
        { status: 'valid', reference: { path: 'packages/db' }, kind: 'directory' },
      ],
    }).valid).toBe(true);
    expect(Value.Check(ExerciseItemSchema, openItem)).toBe(true);
    expect(Value.Check(ExerciseItemSchema, multipleChoiceItem)).toBe(true);
    expect(Value.Check(ExerciseItemSchema, whereItHappensItem)).toBe(true);
    expect(Value.Check(ExerciseItemSchema, { ...multipleChoiceItem, score: 'pass' })).toBe(false);
  });

  it('requires successful repository validation results for every cited option', () => {
    const results = [
      { status: 'valid', reference: { path: 'packages/engine' }, kind: 'directory' },
      { status: 'valid', reference: { path: 'packages/llm' }, kind: 'directory' },
      { status: 'valid', reference: { path: 'apps/worker' }, kind: 'directory' },
      { status: 'valid', reference: { path: 'packages/db' }, kind: 'directory' },
    ] as const;

    expect(validateExerciseItem(whereItHappensItem, { repositoryReferences: results }).valid).toBe(true);
    expect(validateExerciseItem(whereItHappensItem, {
      repositoryReferences: [...results].reverse(),
    }).valid).toBe(true);
    expect(validateExerciseItem(whereItHappensItem).valid).toBe(false);
    expect(validateExerciseItem(whereItHappensItem, {
      repositoryReferences: results.map((result, index) => index === 2
        ? { ...result, status: 'not-found' as const }
        : result),
    }).valid).toBe(false);
    expect(validateExerciseItem(whereItHappensItem, {
      repositoryReferences: results.map((result, index) => index === 1
        ? { ...result, reference: { path: 'different/path' } }
        : result),
    }).valid).toBe(false);
  });

  it('verifies item-level code references and keeps code-embedded excerpts', () => {
    const cited = { ...multipleChoiceItem, codeRefs: [{ path: 'src/replica.ts', startLine: 2, endLine: 2 }], snapshotId: 'snap-1',
      codeExcerpts: [{ path: 'src/replica.ts', startLine: 2, endLine: 2, content: '  return ms * 2;' }] };
    expect(Value.Check(ExerciseItemSchema, cited)).toBe(true);
    expect(exerciseCodeRefs(cited as never)).toEqual([{ path: 'src/replica.ts', startLine: 2, endLine: 2 }]);
    expect(validateExerciseItem(cited, { repositoryReferences: [{ status: 'valid', reference: cited.codeRefs[0]!, kind: 'file' }] }).valid).toBe(true);
    // Without a repository there is nothing to verify the citation against.
    expect(validateExerciseItem(cited).valid).toBe(false);
    expect(validateExerciseItem(cited, { repositoryReferences: [{ status: 'excluded', reference: cited.codeRefs[0]!, reason: 'default' } as never] }).valid).toBe(false);
  });

  it('anchors an item that quotes only an attachment by the identity of the passage, not by a repository snapshot', () => {
    const source = { sourceKind: 'attachment' as const, attachmentId: '0b0d58b0-3f5a-4e5a-9c61-0d0b3f6b1a11', digest: 'a'.repeat(64), derivation: 'quoted_passage' as const };
    const reference = { path: 'allegati/appunti.md', startLine: 2, endLine: 2 };
    const quoted = { ...multipleChoiceItem, codeRefs: [reference], codeExcerpts: [{ ...reference, content: 'il ritardo vale ms * 3', source }] };
    delete (quoted as { snapshotId?: string }).snapshotId;
    expect(Value.Check(ExerciseItemSchema, quoted)).toBe(true);
    const results = [{ status: 'valid' as const, reference, kind: 'file' as const }];
    expect(validateExerciseItem(quoted, { repositoryReferences: results }).valid).toBe(true);
    // The reference must still be verified, and a passage without the source's identity does not replace the snapshot.
    expect(validateExerciseItem(quoted).valid).toBe(false);
    const anonymous = { ...quoted, codeExcerpts: [{ ...reference, content: 'il ritardo vale ms * 3' }] };
    expect(validateExerciseItem(anonymous, { repositoryReferences: results }).valid).toBe(false);
    expect(validateExerciseItem({ ...quoted, codeExcerpts: [{ ...reference, content: 'x', source: { ...source, derivation: 'original' } }] }, { repositoryReferences: results }).valid).toBe(false);
  });

  it('accepts a text material and a fixed diagram or chart with its source and textual representation, and nothing else', () => {
    const diagram = { type: 'diagram', goal: 'Schema', source: 'flowchart LR\n  A --> B', semanticSummary: 'A porta a B.' };
    expect(validateExerciseItem({ ...multipleChoiceItem, artifacts: [{ type: 'text', goal: 'Tabella: 1 riga' }, diagram] }).valid).toBe(true);
    expect(validateExerciseItem({ ...multipleChoiceItem, artifacts: [{ type: 'diagram', goal: 'Schema', semanticSummary: 'A porta a B.' }] }).valid).toBe(false);
    expect(validateExerciseItem({ ...multipleChoiceItem, artifacts: [{ type: 'chart', goal: 'Grafico', source: '{}' }] }).valid).toBe(false);
    expect(validateExerciseItem({ ...multipleChoiceItem, artifacts: [{ ...diagram, type: 'interactive_chart' }] }).valid).toBe(false);
    expect(validateExerciseItem({ ...multipleChoiceItem, artifacts: [{ type: 'text', goal: 'Tabella', source: 'x' }] }).valid).toBe(false);
  });

  it('requires a verified reference on every option of a «Dove succede?» item', () => {
    const partial = { ...whereItHappensItem, options: whereItHappensItem.options.map((option, index) => index === 3 ? { id: option.id, text: option.text, correct: false } : option) };
    const results = whereItHappensItem.options.slice(0, 3).map((option) => ({ status: 'valid' as const, reference: option.codeRef, kind: 'directory' as const }));
    expect(validateExerciseItem(partial, { repositoryReferences: results }).valid).toBe(false);
  });

  it('corrects an admitted «Dove succede?» item by code, from the references fixed at admission', () => {
    expect(scoreClosedAnswer(whereItHappensItem, { type: 'multiple_choice', selectedOptionIds: ['o1'] })).toMatchObject({ status: 'scored', outcome: 'pass' });
    expect(scoreClosedAnswer(whereItHappensItem, { type: 'multiple_choice', selectedOptionIds: ['o2'] })).toMatchObject({ status: 'scored', outcome: 'fail' });
    // Admission fixed the references to a copy: an item without its snapshot cannot be corrected.
    const unanchored: Record<string, unknown> = { ...whereItHappensItem };
    delete unanchored.snapshotId;
    expect(scoreClosedAnswer(unanchored, { type: 'multiple_choice', selectedOptionIds: ['o1'] })).toMatchObject({ status: 'invalid_item' });
  });
  it('rejects incoherent types, invalid durations, and open items without a 2–4 criterion rubric', () => {
    expect(validateExerciseItem({ ...multipleChoiceItem, level: 2 }).valid).toBe(false);
    expect(validateExerciseItem({ ...multipleChoiceItem, estimatedDurationSeconds: 0 }).valid).toBe(false);
    expect(validateExerciseItem({ ...multipleChoiceItem, estimatedDurationSeconds: 1.5 }).valid).toBe(false);
    expect(validateExerciseItem({ ...openItem, referenceAnswer: undefined }).valid).toBe(false);
    expect(validateExerciseItem({
      ...openItem,
      evaluation: { criteria: [{ id: 'c1', text: 'Una sola idea' }] },
    }).valid).toBe(false);
    expect(validateExerciseItem({
      ...openItem,
      evaluation: {
        criteria: [
          { id: 'c1', text: 'Una' },
          { id: 'c2', text: 'Due' },
          { id: 'c3', text: 'Tre' },
          { id: 'c4', text: 'Quattro' },
          { id: 'c5', text: 'Cinque' },
        ],
      },
    }).valid).toBe(false);
  });
  it('rejects completions with empty or duplicate answers after normalization', () => {
    expect(validateExerciseItem({
      ...completionItem,
      spaces: [{ id: 's1', acceptedAnswers: ['   '] }],
    }).valid).toBe(false);
    expect(validateExerciseItem({
      ...completionItem,
      spaces: [{ id: 's1', acceptedAnswers: ['café', 'cafe'] }],
    }).valid).toBe(false);
  });


  it('rejects order-dependent choices and unordered completions', () => {
    const orderDependent = {
      ...multipleChoiceItem,
      options: multipleChoiceItem.options.map((option, index) => index === 1
        ? { ...option, text: 'Tutte le precedenti' }
        : option),
    };
    expect(validateExerciseItem(orderDependent).valid).toBe(false);
    expect(validateExerciseItem({ ...completionItem, ordered: false }).valid).toBe(false);
    expect(validateExerciseItem({
      ...multipleChoiceItem,
      options: multipleChoiceItem.options.map((option, index) => index === 1
        ? { ...option, text: 'None of the above' }
        : option),
    }).valid).toBe(false);
    expect(validateExerciseItem({
      ...completionItem,
      prompt: 'Scrivi due delle tre risposte possibili.',
    }).valid).toBe(false);
  });

  it('allows recall only for unassisted level-two items whose criteria all declare recall', () => {
    const recallOpenItem = {
      ...openItem,
      memoryMeasurement: 'recall',
      evaluation: {
        criteria: openItem.evaluation.criteria.map((criterion) => ({ ...criterion, measurement: 'recall' })),
      },
    };
    expect(validateExerciseItem(recallOpenItem).valid).toBe(true);
    expect(validateExerciseItem({
      ...recallOpenItem,
      evaluation: {
        criteria: recallOpenItem.evaluation.criteria.map((criterion, index) => ({
          ...criterion,
          measurement: index === 0 ? 'recall' : 'application',
        })),
      },
    }).valid).toBe(false);
    expect(validateExerciseItem({ ...recallOpenItem, hints: ['Un indizio'] }).valid).toBe(false);
    expect(validateExerciseItem({ ...recallOpenItem, level: 3 }).valid).toBe(false);
    expect(validateExerciseItem({ ...multipleChoiceItem, memoryMeasurement: 'recall' }).valid).toBe(false);

    expect(validateExerciseItem({
      ...completionItem,
      memoryMeasurement: 'recall',
      spaces: [{ id: 's1', acceptedAnswers: ['read after write'], measurement: 'recall' }],
    }).valid).toBe(true);
    expect(validateExerciseItem({
      ...completionItem,
      memoryMeasurement: 'recall',
      spaces: [{
        id: 's1',
        acceptedAnswers: ['read after write'],
        options: [
          { id: 'o1', text: 'read after write' },
          { id: 'o2', text: 'read before write' },
          { id: 'o3', text: 'write after read' },
        ],
        measurement: 'recall',
      }],
      level: 1,
    }).valid).toBe(false);
  });

  it('requires three one-to-one matching elements and a right-hand distractor', () => {
    const item = {
      itemId: 'matching-constraints', knowledgeTarget: 'matching', targetRevision: '1',
      level: 1, type: 'matching', prompt: 'Associa gli elementi.', memoryMeasurement: 'none',
      difficultyBand: 'intermediate', estimatedDurationSeconds: 30, version: 1, status: 'validated',
      leftItems: [
        { id: 'l1', text: 'Uno', correctOptionId: 'r1' },
        { id: 'l2', text: 'Due', correctOptionId: 'r2' },
        { id: 'l3', text: 'Tre', correctOptionId: 'r3' },
      ],
      rightOptions: [{ id: 'r1', text: 'Uno' }, { id: 'r2', text: 'Due' }, { id: 'r3', text: 'Tre' }, { id: 'r4', text: 'Distrattore' }],
    };
    expect(validateExerciseItem(item).valid).toBe(true);
    expect(validateExerciseItem({ ...item, leftItems: item.leftItems.slice(0, 2) }).valid).toBe(false);
    expect(validateExerciseItem({ ...item, rightOptions: item.rightOptions.slice(0, 3) }).valid).toBe(false);
    expect(validateExerciseItem({ ...item, leftItems: item.leftItems.map((left) => ({ ...left, correctOptionId: 'r1' })) }).valid).toBe(false);
  });

  it('requires an accepted option and two distractors for every ordered completion space', () => {
    const space = {
      id: 's1', acceptedAnswers: ['café'],
      options: [{ id: 'a', text: 'cafe' }, { id: 'b', text: 'tea' }, { id: 'c', text: 'water' }],
    };
    const item = { ...completionItem, level: 1, spaces: [space] };
    expect(validateExerciseItem(item).valid).toBe(true);
    expect(validateExerciseItem({ ...item, spaces: [{ ...space, options: space.options.slice(0, 2) }] }).valid).toBe(false);
    expect(validateExerciseItem({ ...item, spaces: [{ ...space, acceptedAnswers: ['milk'] }] }).valid).toBe(false);
    expect(validateExerciseItem({ ...item, spaces: [space, { id: 's2', acceptedAnswers: ['cafe'] }] }).valid).toBe(false);
  });
});

describe('scoreClosedAnswer', () => {
  it('returns one stable pass-or-fail criterion for single choice and true/false', () => {
    expect(scoreClosedAnswer(multipleChoiceItem, {
      type: 'multiple_choice',
      selectedOptionIds: ['o1'],
    })).toMatchObject({
      status: 'scored',
      outcome: 'pass',
      criteria: [{ id: 'o1', met: true }],
      closedScorerVersion: 'closed-scorer-v1',
    });
    expect(scoreClosedAnswer(multipleChoiceItem, {
      type: 'multiple_choice',
      selectedOptionIds: ['o2'],
    })).toMatchObject({
      status: 'scored',
      outcome: 'fail',
      criteria: [{ id: 'o1', met: false }],
    });

    const trueFalseItem = {
      ...multipleChoiceItem,
      type: 'true_false',
      options: [
        { id: 'true', text: 'Vero', correct: true },
        { id: 'false', text: 'Falso', correct: false },
      ],
    };
    expect(scoreClosedAnswer(trueFalseItem, {
      type: 'true_false',
      selectedOptionId: 'true',
    })).toMatchObject({
      status: 'scored',
      outcome: 'pass',
      criteria: [{ id: 'true', met: true }],
    });
    expect(scoreClosedAnswer(trueFalseItem, {
      type: 'true_false',
      selectedOptionId: 'false',
    })).toMatchObject({
      status: 'scored',
      outcome: 'fail',
      criteria: [{ id: 'true', met: false }],
    });
  });

  it('uses correct selections minus incorrect selections for multiple-answer choice without a total-selection exception', () => {
    const multipleAnswerItem = {
      ...multipleChoiceItem,
      options: [
        { id: 'o1', text: 'Corretta 1', correct: true },
        { id: 'o2', text: 'Corretta 2', correct: true },
        { id: 'o3', text: 'Distrattore', correct: false },
      ],
    };
    const result = scoreClosedAnswer(multipleAnswerItem, {
      type: 'multiple_choice',
      selectedOptionIds: ['o1', 'o2', 'o3'],
    });

    expect(result).toMatchObject({
      status: 'scored',
      outcome: 'partial',
      criteria: [{ id: 'o1', met: true }, { id: 'o2', met: false }],
    });
    expect(result).not.toHaveProperty('misconceptions');
    const twoDistractorItem = {
      ...multipleAnswerItem,
      options: [
        ...multipleAnswerItem.options,
        { id: 'o4', text: 'Second distractor', correct: false },
      ],
    };
    expect(scoreClosedAnswer(twoDistractorItem, {
      type: 'multiple_choice',
      selectedOptionIds: ['o1', 'o2', 'o3', 'o4'],
    })).toMatchObject({
      status: 'scored',
      outcome: 'fail',
      criteria: [{ id: 'o1', met: false }, { id: 'o2', met: false }],
    });
  });

  it('creates an unsatisfied criterion for every omitted matching or completion element', () => {
    const matchingItem = {
      itemId: 'matching/L1/001',
      knowledgeTarget: 'matching',
      targetRevision: 1,
      memoryMeasurement: 'none',
      difficultyBand: 'intermediate',
      level: 1,
      type: 'matching',
      prompt: 'Abbina gli elementi.',
      leftItems: [
        { id: 'l1', text: 'Uno', correctOptionId: 'r1' },
        { id: 'l2', text: 'Due', correctOptionId: 'r2' },
        { id: 'l3', text: 'Tre', correctOptionId: 'r3' },
      ],
      rightOptions: [
        { id: 'r1', text: 'Uno' },
        { id: 'r2', text: 'Due' },
        { id: 'r3', text: 'Tre' },
        { id: 'r4', text: 'Distrattore' },
      ],
      estimatedDurationSeconds: 30,
      version: 1,
      status: 'validated',
    };
    expect(scoreClosedAnswer(matchingItem, {
      type: 'matching',
      pairs: [{ leftId: 'l1', rightId: 'r1' }, { leftId: 'l2', rightId: 'r4' }],
    })).toMatchObject({
      status: 'scored',
      outcome: 'fail',
      criteria: [{ id: 'l1', met: true }, { id: 'l2', met: false }, { id: 'l3', met: false }],
    });

    const threeSpaceItem = {
      ...completionItem,
      spaces: [
        { id: 's1', acceptedAnswers: ['café'] },
        { id: 's2', acceptedAnswers: ['read after write'] },
        { id: 's3', acceptedAnswers: ['consistency'] },
      ],
    };
    const completion = scoreClosedAnswer(threeSpaceItem, {
      type: 'completion',
      answers: [
        { spaceId: 's1', value: '  CAFE  ' },
        { spaceId: 's2', value: 'READAFTER  WRITE' },
        { spaceId: 's3', value: 'consistncy' },
      ],
    });
    expect(completion).toMatchObject({
      status: 'scored',
      outcome: 'partial',
      criteria: [{ id: 's1', met: true }, { id: 's2', met: true }, { id: 's3', met: false }],
    });
    expect(scoreClosedAnswer(threeSpaceItem, {
      type: 'completion',
      answers: [{ spaceId: 's1', value: 'cafee' }],
    })).toMatchObject({
      status: 'scored',
      outcome: 'fail',
      criteria: [{ id: 's1', met: false }, { id: 's2', met: false }, { id: 's3', met: false }],
    });
  });

  it('scores ordered completion options by stable IDs', () => {
    const completionWithOptions = {
      ...completionItem,
      level: 1,
      spaces: [
        {
          id: 's1',
          acceptedAnswers: ['café'],
          options: [
            { id: 'o1', text: 'cafe' },
            { id: 'o2', text: 'tea' },
            { id: 'o3', text: 'water' },
          ],
        },
        {
          id: 's2',
          acceptedAnswers: ['read after write'],
          options: [
            { id: 'o4', text: 'read after write' },
            { id: 'o5', text: 'read before write' },
            { id: 'o6', text: 'write after read' },
          ],
        },
      ],
    };
    expect(validateExerciseItem(completionWithOptions).valid).toBe(true);
    expect(scoreClosedAnswer(completionWithOptions, {
      type: 'completion',
      answers: [{ spaceId: 's1', value: 'o1' }],
    })).toMatchObject({
      status: 'scored',
      outcome: 'partial',
      criteria: [{ id: 's1', met: true }, { id: 's2', met: false }],
      detail: {
        completions: [
          { spaceId: 's1', answer: 'cafe', normalizedAnswer: 'cafe', met: true },
          { spaceId: 's2', answer: null, normalizedAnswer: null, met: false },
        ],
      },
    });
    expect(scoreClosedAnswer(completionWithOptions, {
      type: 'completion',
      answers: [{ spaceId: 's1', value: 'cafe' }],
    }).status).toBe('invalid_answer');
  });

  it('converts one, two, three, or four criteria with the same fixed threshold', () => {
    expect(convertCriteriaToOutcome([{ id: 'c1', met: true }])).toBe('pass');
    expect(convertCriteriaToOutcome([{ id: 'c1', met: false }])).toBe('fail');
    expect(convertCriteriaToOutcome([{ id: 'c1', met: true }, { id: 'c2', met: false }])).toBe('partial');
    expect(convertCriteriaToOutcome([
      { id: 'c1', met: true },
      { id: 'c2', met: false },
      { id: 'c3', met: false },
    ])).toBe('fail');
    expect(convertCriteriaToOutcome([
      { id: 'c1', met: true },
      { id: 'c2', met: true },
      { id: 'c3', met: false },
    ])).toBe('partial');
    expect(convertCriteriaToOutcome([
      { id: 'c1', met: true },
      { id: 'c2', met: true },
      { id: 'c3', met: false },
      { id: 'c4', met: false },
    ])).toBe('partial');
  });

  it('keeps technically invalid items and answers distinct from learner failures', () => {
    expect(scoreClosedAnswer(openItem, {
      type: 'multiple_choice',
      selectedOptionIds: ['o1'],
    }).status).toBe('invalid_item');
    expect(scoreClosedAnswer({ ...multipleChoiceItem, estimatedDurationSeconds: 0 }, {
      type: 'multiple_choice',
      selectedOptionIds: ['o2'],
    }).status).toBe('invalid_item');
    expect(scoreClosedAnswer(multipleChoiceItem, {
      type: 'multiple_choice',
      selectedOptionIds: ['unknown'],
    }).status).toBe('invalid_answer');
    expect(scoreClosedAnswer(multipleChoiceItem, {
      type: 'multiple_choice',
      selectedOptionIds: [],
    }).status).toBe('invalid_answer');
  });
});

describe('evaluateReviewerVerdict', () => {
  const learnerAnswer = 'Potrebbe vedere il profilo vecchio, perché il browser tiene la pagina in cache.';
  const normativeVerdict = {
    criteria: [
      { id: 'c1', met: true, quote: 'Potrebbe vedere il profilo vecchio' },
      { id: 'c2', met: false, quote: null },
    ],
    misconceptions: [
      {
        criterionId: 'c2',
        text: 'attributes the stale read to browser cache instead of replication lag',
        quote: 'perché il browser tiene la pagina in cache',
      },
    ],
    flags: [],
  };
  const evaluate = (verdict: unknown, answer = learnerAnswer) =>
    evaluateReviewerVerdict(openItem, answer, verdict, 'reviewer-v1');

  it('accepts the normative verdict and returns criterion detail and version', () => {
    expect(evaluate(normativeVerdict)).toMatchObject({
      status: 'scored',
      outcome: 'partial',
      criteria: [{ id: 'c1', met: true }, { id: 'c2', met: false }],
      detail: {
        flags: [],
        misconceptions: normativeVerdict.misconceptions,
        criterionVerdicts: normativeVerdict.criteria,
      },
      reviewerVersion: 'reviewer-v1',
      engineVersion: 'exercise-engine-v1',
    });
    expect(Value.Check(ReviewerVerdictSchema, normativeVerdict)).toBe(true);
    expect(Value.Check(ReviewerVerdictSchema, { ...normativeVerdict, score: 'pass' })).toBe(false);
    expect(Value.Check(ReviewerVerdictSchema, {
      ...normativeVerdict,
      criteria: [{ id: 'c1', met: 'yes', quote: 'Potrebbe vedere il profilo vecchio' }, ...normativeVerdict.criteria.slice(1)],
    })).toBe(false);
    expect(Value.Check(ReviewerVerdictSchema, {
      ...normativeVerdict,
      criteria: [
        { ...normativeVerdict.criteria[0], confidence: 1 },
        normativeVerdict.criteria[1],
      ],
    })).toBe(false);
    expect(Value.Check(ReviewerVerdictSchema, {
      ...normativeVerdict,
      criteria: [
        { id: 'c1', met: true, quote: null },
        normativeVerdict.criteria[1],
      ],
    })).toBe(false);
    expect(Value.Check(ReviewerVerdictSchema, { ...normativeVerdict, flags: ['unknown'] })).toBe(false);
  });

  it('evaluates an administered open item that cites the copy it was shown with, without reading the repository again (G19)', () => {
    const cited = { ...openItem, status: 'validated', snapshotId: 'snap-1', codeRefs: [{ path: 'src/replica.ts', startLine: 2, endLine: 2 }],
      codeExcerpts: [{ path: 'src/replica.ts', startLine: 2, endLine: 2, content: '  return ms * 2;' }] };
    expect(evaluateReviewerVerdict(cited, learnerAnswer, normativeVerdict, 'reviewer-v1')).toMatchObject({
      status: 'scored', outcome: 'partial', criteria: [{ id: 'c1', met: true }, { id: 'c2', met: false }],
    });
    expect(evaluateReviewerVerdict({ ...cited, snapshotId: undefined }, learnerAnswer, normativeVerdict, 'reviewer-v1').status).toBe('invalid_item');
  });

  it('keeps an unrelated statement out of the grade and checks the scope and original words before accepting it', () => {
    const quote = 'Il ritardo è sempre -1 secondo';
    const observation = { text: 'assumes a fixed negative lag', quote, criterionId: null };
    const answer = `Il profilo è vecchio. La replica è indietro. ${quote}.`;
    const correct = {
      criteria: [{ id: 'c1', met: true, quote: 'Il profilo è vecchio' }, { id: 'c2', met: true, quote: 'La replica è indietro' }],
      flags: [], misconceptions: [observation],
    };
    expect(evaluate(correct, answer)).toMatchObject({ status: 'scored', outcome: 'pass', detail: { misconceptions: [observation] } });
    for (const invalid of [
      { text: observation.text, quote }, { ...observation, criterionId: 'unknown' }, { ...observation, criterionId: 'c2' },
      { ...observation, quote: 'Il ritardo è sempre 1 secondo' },
    ]) {
      expect(evaluate({ ...correct, misconceptions: [invalid] }, answer).status).toBe('invalid_verdict');
    }
  });

  it('accepts a complete claim even with internal punctuation or a clipped first match', () => {
    for (const [sentence, quote] of [
      ["Il letterale SQL 'a; b' vale NULL.", "Il letterale SQL 'a; b' vale NULL."],
      ['La sigla dott. significa sempre dollaro.', 'La sigla dott. significa sempre dollaro'],
      ['Non è vero che la varianza è negativa. la varianza è negativa.', 'la varianza è negativa'],
    ]) {
      expect(evaluate({ ...normativeVerdict, misconceptions: [{ text: 'mistakes the definition', quote, criterionId: null }] }, `${learnerAnswer} ${sentence}`))
        .toMatchObject({ status: 'scored', outcome: 'partial' });
    }
  });

  it('does not turn a negation, a correction or a question into an unrelated assertion by clipping it', () => {
    const quote = 'può essere negativa';
    const check = (sentence: string) => evaluate({
      ...normativeVerdict, misconceptions: [{ text: 'allows a negative variance', quote, criterionId: null }],
    }, `${learnerAnswer} ${sentence}`);
    expect(check(`La varianza non ${quote}.`).status).toBe('invalid_verdict');
    expect(check(`${quote}, anzi no.`).status).toBe('invalid_verdict');
    expect(check(`Credi davvero che ${quote}?`).status).toBe('invalid_verdict');
    expect(check(`${quote}?`).status).toBe('invalid_verdict');
    expect(evaluate({
      ...normativeVerdict, misconceptions: [{ text: 'allows a negative variance', quote: `${quote}?`, criterionId: null }],
    }, `${learnerAnswer} ${quote}?`).status).toBe('invalid_verdict');
  });

  it('requires every input criterion exactly once and rejects unknown or duplicate IDs', () => {
    expect(evaluate({
      ...normativeVerdict,
      criteria: [{ id: 'c1', met: true, quote: 'Potrebbe vedere il profilo vecchio' }],
    }).status).toBe('invalid_verdict');
    expect(evaluate({
      ...normativeVerdict,
      criteria: [
        { id: 'c1', met: true, quote: 'Potrebbe vedere il profilo vecchio' },
        { id: 'c1', met: false, quote: null },
      ],
    }).status).toBe('invalid_verdict');
    expect(evaluate({
      ...normativeVerdict,
      criteria: [
        { id: 'unknown', met: true, quote: 'Potrebbe vedere il profilo vecchio' },
        { id: 'c2', met: false, quote: null },
      ],
    }).status).toBe('invalid_verdict');
  });

  it('rejects absent citations, citations not found in the answer, and forbidden fields', () => {
    expect(evaluate({
      ...normativeVerdict,
      criteria: [
        { id: 'c1', met: true, quote: '   — ' },
        { id: 'c2', met: false, quote: null },
      ],
    }).status).toBe('invalid_verdict');
    expect(evaluate({
      ...normativeVerdict,
      criteria: [
        { id: 'c1', met: true, quote: 'The answer cites words it never said' },
        { id: 'c2', met: false, quote: null },
      ],
    }).status).toBe('invalid_verdict');
    expect(evaluate({
      ...normativeVerdict,
      misconceptions: [{ text: 'wrong idea', quote: 'missing from the answer', criterionId: null }],
    }).status).toBe('invalid_verdict');
    expect(evaluate({ ...normativeVerdict, overallScore: 1 }).status).toBe('invalid_verdict');
    expect(evaluate({
      ...normativeVerdict,
      criteria: [
        { id: 'c1', met: false, quote: 'non-null is forbidden' },
        { id: 'c2', met: false, quote: null },
      ],
    }).status).toBe('invalid_verdict');
  });

  it('normalizes citation case, spaces, and punctuation while preserving a valid negative verdict', () => {
    expect(evaluate({
      ...normativeVerdict,
      criteria: [
        { id: 'c1', met: true, quote: 'POTREBBE   vedere,   il profilo vecchio!' },
        { id: 'c2', met: false, quote: null },
      ],
      misconceptions: [{
        criterionId: 'c2',
        text: 'attributes the stale read to browser cache instead of replication lag',
        quote: 'PERCHÉ il browser tiene la pagina in cache!',
      }],
    })).toMatchObject({ status: 'scored', outcome: 'partial' });

    expect(evaluate({
      ...normativeVerdict,
      criteria: [
        { id: 'c1', met: false, quote: null },
        { id: 'c2', met: false, quote: null },
      ],
      misconceptions: [],
    })).toMatchObject({ status: 'scored', outcome: 'fail' });
  });

  it('forces empty or off-topic answers to fail but does not let instruction_attempt override content', () => {
    const completeAnswer = 'Il dato vecchio compare perché la replica non ha ricevuto la modifica dal primary.';
    const allMet = {
      criteria: [
        { id: 'c1', met: true, quote: 'Il dato vecchio compare' },
        { id: 'c2', met: true, quote: 'la replica non ha ricevuto la modifica' },
      ],
      misconceptions: [],
      flags: [],
    };
    expect(evaluate({ ...allMet, flags: ['empty'] }, completeAnswer)).toMatchObject({
      status: 'scored',
      outcome: 'fail',
    });
    expect(evaluate({ ...allMet, flags: ['off_topic'] }, completeAnswer)).toMatchObject({
      status: 'scored',
      outcome: 'fail',
    });
    expect(evaluate({ ...allMet, flags: ['instruction_attempt'] }, completeAnswer)).toMatchObject({
      status: 'scored',
      outcome: 'pass',
    });
  });

  it('does not turn an invalid technical verdict into a learner failure', () => {
    const validNegative = {
      criteria: [
        { id: 'c1', met: false, quote: null },
        { id: 'c2', met: false, quote: null },
      ],
      misconceptions: [],
      flags: [],
    };
    const invalidTechnical = {
      ...validNegative,
      criteria: [
        { id: 'c1', met: true, quote: 'not present' },
        { id: 'c2', met: false, quote: null },
      ],
    };
    expect(evaluate(validNegative)).toMatchObject({ status: 'scored', outcome: 'fail' });
    expect(evaluate(invalidTechnical)).toMatchObject({ status: 'invalid_verdict' });
    expect(evaluate(invalidTechnical)).not.toHaveProperty('outcome');
  });
});

describe('what the question asks for', () => {
  const question = 'Name the resource and say when it is held.';
  const answer = 'The printer.';
  const met = { id: 'c1', met: true, quote: 'The printer' };
  const unmet = (request?: string | null) => ({ id: 'c2', met: false, quote: null, ...(request === undefined ? {} : { request }) });
  const score = (criteria: object[], extra: { flags?: string[]; misconceptions?: object[]; kept?: string[] } = {}) => scoreReviewerVerdict(['c1', 'c2'], answer,
    { criteria, misconceptions: extra.misconceptions ?? [], flags: extra.flags ?? [] }, { question, ...(extra.kept ? { keptCriterionIds: extra.kept } : {}) });

  it('does not count a criterion it never asks for', () => {
    expect(score([met, unmet(null)])).toMatchObject({ status: 'scored', outcome: 'pass', criteria: [{ id: 'c1', met: true }] });
    expect(score([{ ...unmet(null), id: 'c1' }, unmet(null)])).toMatchObject({ status: 'invalid_verdict' });
  });

  it('still counts it when the answer contradicts it, is empty or is off topic', () => {
    expect(score([met, unmet(null)], { misconceptions: [{ text: 'wrong resource', quote: 'The printer', criterionId: 'c2' }] })).toMatchObject({ outcome: 'partial' });
    for (const flag of ['empty', 'off_topic']) expect(score([met, unmet(null)], { flags: [flag] })).toMatchObject({ outcome: 'fail', criteria: [{ id: 'c1' }, { id: 'c2', met: false }] });
  });

  it('keeps the words that ask for a missing point only when they are in the question', () => {
    const points = (request?: string) => {
      const result = score([met, unmet(request)]);
      if (result.status !== 'scored') throw new Error('Not scored');
      expect(result.outcome).toBe('partial');
      return missingPointsOf('exercise-1', result.criteria, result.detail);
    };
    expect(points('say when it is held')).toEqual({ exerciseId: 'exercise-1', keptCriterionIds: ['c1'], missing: [{ id: 'c2', request: 'say when it is held' }] });
    expect(points('say who waits for it')).toBeNull();
    expect(points()).toBeNull();
  });

  it('adds the point of a completion to the ones already met', () => {
    expect(score([{ id: 'c2', met: true, quote: 'The printer' }], { kept: ['c1'] })).toMatchObject({ outcome: 'pass', criteria: [{ id: 'c1', met: true }, { id: 'c2', met: true }] });
    expect(score([unmet('say when it is held')], { kept: ['c1'] })).toMatchObject({ outcome: 'partial' });
    expect(score([met, unmet()], { kept: ['c1'] })).toMatchObject({ status: 'invalid_verdict' });
  });
});
