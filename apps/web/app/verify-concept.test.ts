import type { ExerciseView } from '@mentat/contract';
import { expect, it } from 'vitest';
import { currentVerification, matches, openVerification, suggest, transition, type VerifyAnchor, type VerifyEvent, type VerifySource, type VerifyState } from './verify-concept';

type Evaluated = Extract<ExerciseView, { phase: 'evaluated' }>;
const projectId = '0190a9a4-0000-7000-8000-000000000001';
const sessionId = '0190a9a4-0000-7000-8000-000000000002';
const copy = '0190a9a4-0000-7000-8000-000000000003';
const at = '2026-12-01T10:00:00.000Z';
const counts = { files: 1, bytes: 1, excluded: 0 };
const repositorySource: VerifySource['repositorySource'] = {
  sourceId: projectId, url: 'https://example.com/r.git', ref: 'main',
  snapshot: { snapshotId: copy, commit: 'a'.repeat(40), ref: 'main', createdAt: at, counts, importReport: { counts, excluded: [], excludedByReason: {} } },
};
const concepts = [{ id: 'a', title: 'Margine' }, { id: 'b', title: 'Margine' }, { id: 'c', title: 'Margine  lordo' }, { id: 'd', title: 'Perché il costo' }];
const roadmap: NonNullable<VerifySource['roadmap']> = {
  version: 3, status: 'approved', issues: [], performanceVersion: 1, failure: null, approvedAt: at,
  proposal: {
    version: 'v3', performances: [], concepts: concepts.map((concept) => ({ ...concept, estimatedMinutes: 10, prerequisiteIds: concept.id === 'b' ? ['c'] : [] })),
    targets: [{ id: 't1', conceptId: 'a', revision: 'r2', statement: 's', requiredLevel: 2 }, { id: 'tb', conceptId: 'b', revision: 'r1', statement: 's', requiredLevel: 2 }],
  },
};

function exercise(outcome: 'pass' | 'fail', change: Partial<Evaluated> = {}, evidence: Partial<Evaluated['evidence']> = {}): Evaluated {
  return {
    exerciseId: sessionId, projectId, sessionId, targetId: 't1', targetRevision: 'r2', version: 1, phase: 'evaluated',
    item: { itemId: 'i', version: 1, type: 'open_short', level: 2, prompt: 'p', estimatedDurationSeconds: 60 },
    answer: { kind: 'answer', response: { text: 'x' } }, answeredAt: at, workId: sessionId, evaluationRunId: sessionId,
    difficulty: { status: 'skipped', reason: 'cannot_say', reportedAt: at },
    evidence: { evidenceId: sessionId, outcome, criteria: [], ...evidence }, ...change,
  };
}
const source = (exercises: Evaluated[] = [], extra: Partial<VerifySource> = {}): VerifySource =>
  ({ projectId, roadmap, exercises, studyLevels: { t1: 2 }, repositorySource: null, ...extra });
const run = (state: VerifyState, events: VerifyEvent[], from = source()) => events.reduce((next, event) => transition(next, event, from), state);
const nodeA = { kind: 'node', id: 'a', title: 'Margine' } as const;
const pass = exercise('pass');
const fail = exercise('fail');

it('keeps homonyms apart and opens a plan only on a single whole-title match', () => {
  const all = matches(source(), '  ');
  expect(all.map(({ id }) => id)).toEqual(['a', 'b', 'c', 'd']);
  expect(matches(source(), ' MARGINE ')).toEqual(all.slice(0, 3));
  expect(matches(source(), 'margine lordo')).toMatchObject([{ id: 'c', title: 'Margine  lordo' }]);
  expect(matches(source(), 'PERCHE\u0301 IL COSTO')).toMatchObject([{ id: 'd' }]);
  expect(matches(source(), 'Perche')).toEqual([]);
  expect(matches(source(), 'a\u0000b')).toEqual([]);
  expect(matches(source([], { roadmap: { ...roadmap, status: 'proposed' } }), '')).toEqual([]);
  expect(openVerification(source([pass]), ' Margine ')).toEqual({ phase: 'search', query: 'Margine' });
  expect(openVerification(source(), 'margine LORDO')).toEqual({ phase: 'plan', subject: { kind: 'node', id: 'c', title: 'Margine  lordo' }, advice: 'none', start: 'recall' });
  expect(openVerification(source(), 'Perché')).toEqual({ phase: 'search', query: 'Perché' });
  const search = openVerification(source([pass]), 'Margine');
  expect(run(search, [{ type: 'search', query: 'Margine' }, { type: 'choose', id: 'b' }], source([pass]))).toEqual({ phase: 'plan', subject: { kind: 'node', id: 'b', title: 'Margine' }, advice: 'none', start: 'recall' });
  expect(run(search, [{ type: 'search', query: 'lordo' }, { type: 'choose', id: 'a' }])).toEqual({ phase: 'search', query: 'lordo' });
});

it('requires personal context for identical cues, even in a different order and with history', () => {
  const same = source([pass], { roadmap: { ...roadmap, proposal: {
    ...roadmap.proposal!, concepts: roadmap.proposal!.concepts.map((node) => {
      if (node.id === 'a') return { ...node, prerequisiteIds: ['d', 'c'] };
      if (node.id === 'b') return { ...node, title: ' MARGINE ', prerequisiteIds: ['c', 'd'] };
      return node;
    }),
  } } });
  const search = openVerification(same, 'Margine');
  expect(search).toEqual({ phase: 'search', query: 'Margine' });
  for (const id of ['a', 'b']) expect(transition(search, { type: 'choose', id }, same)).toEqual(search);
  expect(transition(search, { type: 'choose', id: 'c' }, same)).toMatchObject({ phase: 'plan', subject: { id: 'c' } });
  expect(transition(search, { type: 'own', context: 'in tipografia' }, same)).toEqual({
    phase: 'plan', subject: { kind: 'own', title: 'Margine', context: 'in tipografia' }, advice: 'none', start: 'recall',
  });
});

it.each<[string, Evaluated[], Partial<VerifySource>, string]>([
  ['a level two answer without clarification', [pass], {}, 'apply'],
  ['a pass reported as very hard', [exercise('pass', { difficulty: { status: 'recorded', value: 'very_hard', reportedAt: at } })], {}, 'recall'],
  ['a pass that took effort', [exercise('pass', { difficulty: { status: 'recorded', value: 'effortful', reportedAt: at } })], {}, 'apply'],
  ['a later unanswered exercise', [pass, exercise('fail', { answer: { kind: 'dont_know' } })], {}, 'recognize'],
  ['a miss at level one', [exercise('fail', { item: { ...pass.item!, level: 1 } })], {}, 'recognize'],
  ['a later fail after a pass', [pass, fail], {}, 'recall'],
  ['a pass from a different project', [exercise('pass', { projectId: sessionId })], {}, 'none'],
  ['a contested pass after a fail', [fail, exercise('pass', { contestation: { eventId: sessionId, contestedAt: at, reason: null, message: 'Contestato: non conta nelle stime; riceverai un altro esercizio su questo punto' } })], {}, 'recall'],
  ['a pretest pass after a fail', [fail, exercise('pass', { sessionId: null })], {}, 'recall'],
  ['a pass on an old revision after a fail', [fail, exercise('pass', { targetRevision: 'r1' })], {}, 'recall'],
  ['a pass of a copy the project lacks', [fail, exercise('pass', {}, { snapshotId: copy })], {}, 'recall'],
  ['a pass on another copy', [fail, exercise('pass', { item: { ...pass.item!, snapshotId: sessionId } })], { repositorySource }, 'recall'],
  ['a pass on the current copy', [fail, exercise('pass', { item: { ...pass.item!, snapshotId: copy } }, { snapshotId: copy })], { repositorySource }, 'apply'],
  ['a pass with two conflicting copies', [exercise('pass', { item: { ...pass.item!, snapshotId: copy } }, { snapshotId: sessionId })], { repositorySource }, 'none'],
  ['a pass after a clarification', [exercise('pass', {}, { afterClarification: true })], {}, 'recall'],
  ['a pass with clarifications', [exercise('pass', { clarifications: [{ clarificationId: sessionId, round: 1, question: 'q', status: 'explained', askedAt: at }] })], {}, 'recall'],
  ['a pass at level 1', [exercise('pass', { item: { ...pass.item!, level: 1 } })], {}, 'recall'],
  ['a pass without a current study level', [pass], { studyLevels: undefined }, 'recall'],
  ['a pass below the study level', [pass], { studyLevels: { t1: 1 } }, 'recall'],
  ['a pass of a homonym only', [exercise('pass', { targetId: 'tb', targetRevision: 'r1' })], {}, 'none'],
])('advises from the latest pertinent answer: %s', (_, exercises, extra, advice) => {
  expect(suggest(source(exercises, extra), nodeA)).toBe(advice);
});

it('plans the start from the advice without turning it into a grade', () => {
  const plan = run({ phase: 'search', query: 'Margine' }, [{ type: 'choose', id: 'a' }], source([pass]));
  expect(plan).toEqual({ phase: 'plan', subject: nodeA, advice: 'apply', start: 'apply' });
  expect(run(plan, [{ type: 'start', start: 'recall' }, { type: 'respond', event: { type: 'write', step: 'recall', answer: 'x' } }]))
    .toEqual({ phase: 'plan', subject: nodeA, advice: 'apply', start: 'recall' });
  expect(run(plan, [{ type: 'change' }])).toEqual({ phase: 'search', query: '' });
  expect(run(plan, [{ type: 'confirm', firstCase: 'audit' }])).toMatchObject({ subject: nodeA, path: { current: { step: 'audit' } } });
  const blank = source([exercise('fail', { answer: { kind: 'dont_know' } })]);
  const suggested = run({ phase: 'search', query: 'Margine' }, [{ type: 'choose', id: 'a' }], blank);
  expect(suggested).toMatchObject({ advice: 'recognize', start: 'recognize' });
  const chosen = run(suggested, [{ type: 'start', start: 'recall' }, { type: 'confirm', firstCase: 'apply' }]);
  expect(chosen).toMatchObject({ path: { current: { step: 'recall', answer: '' } } });
});

it('checks an own meaning only once compared, and never goes back to the question', () => {
  const own = { kind: 'own', title: 'Margine operativo', context: 'nel bilancio' } as const;
  const search: VerifyState = { phase: 'search', query: ' Margine operativo ' };
  expect(run(search, [{ type: 'own', context: ' margine   OPERATIVO ' }])).toBe(search);
  const plan = run(search, [{ type: 'own', context: ' nel bilancio ' }], source([pass]));
  expect(plan).toEqual({ phase: 'plan', subject: own, advice: 'none', start: 'recall' });
  const question = run(plan, [{ type: 'confirm', firstCase: 'apply' },
    { type: 'respond', event: { type: 'write', step: 'recall', answer: '  ' } },
    { type: 'respond', event: { type: 'compare', from: 'recall' } }]);
  expect(question).toMatchObject({ subject: own, path: { phase: 'question', current: { step: 'recall', answer: '  ' } } });
  const compared = run(question, [
    { type: 'respond', event: { type: 'write', step: 'recall', answer: ' Ricavi meno costi ' } },
    { type: 'respond', event: { type: 'compare', from: 'recall' } },
    { type: 'respond', event: { type: 'help', from: 'recall' } }, { type: 'change' }, { type: 'confirm', firstCase: 'apply' },
  ]);
  expect(compared).toMatchObject({ subject: own, path: { phase: 'compare', current: { step: 'recall', answer: ' Ricavi meno costi ' } } });
});

it.each(['', ' \n ', 'il primo passo'])('keeps the original attempt %j when practice is requested', (answer) => {
  const plan: VerifyState = { phase: 'plan', subject: nodeA, advice: 'none', start: 'recall' };
  const help = run(plan, [{ type: 'confirm', firstCase: 'apply' },
    { type: 'respond', event: { type: 'write', step: 'recall', answer } },
    { type: 'respond', event: { type: 'help', from: 'recall' } },
    { type: 'respond', event: { type: 'compare', from: 'recall' } }, { type: 'confirm', firstCase: 'apply' },
  ]);
  expect(help).toMatchObject({ path: { phase: 'help', current: { step: 'recall', answer } } });
});

it('expires the window when its context or the advice behind a plan changes', () => {
  const anchor: VerifyAnchor = { sessionId, expectedActivationVersion: 1, conceptId: 'a', afterTurnId: copy, projectId, roadmapVersion: 3, snapshotId: copy };
  const plan: VerifyState = { phase: 'plan', subject: nodeA, advice: 'apply', start: 'apply' };
  expect(currentVerification(anchor, { ...anchor }, plan, source([pass]))).toBe(true);
  const changes: Partial<VerifyAnchor>[] = [
    { sessionId: copy }, { expectedActivationVersion: 2 }, { conceptId: 'b' }, { afterTurnId: sessionId }, { projectId: copy }, { roadmapVersion: 4 }, { snapshotId: undefined },
  ];
  for (const change of changes) expect(currentVerification(anchor, { ...anchor, ...change }, plan, source([pass]))).toBe(false);
  expect(currentVerification(anchor, null, plan, source([pass]))).toBe(false);
  expect(currentVerification(anchor, anchor, plan, source([pass, fail]))).toBe(false);
  expect(currentVerification(anchor, anchor, run(plan, [{ type: 'confirm', firstCase: 'apply' }]), source([pass, fail]))).toBe(true);
});
