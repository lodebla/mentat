import { describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '@mentat/contract';
import { practiceGate, practiceOrder, stalePracticeOrder } from './practice-request';
import { matchingGoals } from './practice-search';

const session = { kind: 'study', sessionId: 'here', nodeId: 'joins' };
const chat = { sessionId: 'here', status: 'idle', turnId: 'physical', studyTurnId: 'earlier' };
const lesson = (change: object = {}) => ({
  focus: { activeSessionId: session.sessionId, activationVersion: 4, sessions: [session] },
  conversation: chat, roadmap: { status: 'approved' }, ...change,
} as ProjectSnapshot);
const target = { targetId: 't', revision: '2', covered: true };

describe('/practice', () => {
  it('keeps duplicates, literal signs, word order and accents when narrowing the goals', () => {
    const goals = ['C#', 'C++', 'X < Z e Z > Y', 'X > Y', 'C++', 'L’unità\ndi misura', 'x²', 'x2'].map((statement, id) => ({ statement, id }));
    const ids = (text: string) => matchingGoals(goals, text).map((g) => g.id);
    expect(ids('  c++ ')).toEqual([1, 4]);
    expect(ids('.*')).toEqual([]);
    expect(ids('x > y')).toEqual([3]);
    expect(ids('x2')).toEqual([7]);
    expect(ids("L'unita\u0300  DI")).toEqual([5]);
    expect(ids('x > z')).toEqual([]);
    expect(matchingGoals(goals, ' ')).toEqual(goals);
  });

  it('only a reservation for this chat holds a new exercise across reloads', () => {
    const pending = { status: 'pending', targetId: 'other' };
    for (const other of [pending, { ...pending, pendingSessionId: 'elsewhere' }, { ...pending, pendingSessionId: 'here', status: 'failed' }]) {
      expect(practiceGate(lesson({ exercisePreparations: [other] }), false).kind).toBe('ready');
    }
    const gate = practiceGate(lesson({ exercisePreparations: [{ ...pending, pendingSessionId: 'here' }] }), false);
    expect(gate.kind).toBe('preparing');
    for (const action of ['train', 'known', 'trial'] as const) {
      expect(practiceOrder(gate, { ...target, covered: action !== 'known' }, action, 'second')).toBeUndefined();
    }
  });

  it('distinguishes a pending standalone test-out from stock and an exercise in a suspended chat', () => {
    const assessment = lesson({ exercisePreparations: [{ status: 'pending', pendingTestOut: true }] });
    expect(practiceGate(assessment, false)).toMatchObject({ kind: 'preparing', reason: expect.stringMatching(/verifica/) });
    const suspended = lesson({ exercises: [{ phase: 'awaiting_answer', sessionId: 'other' }] });
    expect(practiceGate(suspended, false).kind).toBe('ready');
  });

  it('names the action needed when the Tutor cannot finish a turn on its own', () => {
    expect(practiceGate(lesson({ conversation: { ...chat, status: 'failed' } }), false)).toMatchObject({ kind: 'unavailable', reason: expect.stringMatching(/Riprova/) });
    expect(practiceGate(lesson({ conversation: { ...chat, turnId: undefined } }), false)).toMatchObject({ kind: 'unavailable', reason: expect.stringMatching(/Inizia/) });
  });

  it('leaves a trial on the previous node there, but not a fresh trial given in this section', () => {
    const view = (administeredSeq: number) => lesson({
      conversation: { ...chat, sections: [{ seq: 7 }] },
      roadmap: { status: 'approved', proposal: { targets: [{ id: 'key', conceptId: 'keys' }] } },
      exercises: [{ sessionId: 'here', targetId: 'key', phase: 'awaiting_answer', administeredSeq }],
    });
    expect(practiceGate(view(6), false).kind).toBe('ready');
    expect(practiceGate(view(8), false).kind).toBe('assessment');
  });

  it.each([
    { pretest: { status: 'running' } }, { testOut: { status: 'running' } },
    { exercises: [{ sessionId: 'here', phase: 'awaiting_answer' }] },
    { conversation: { ...chat, exerciseInFlight: true } },
    { conversation: { ...chat, status: 'responding' } },
    { conversation: { ...chat, commentingExercise: true } },
    { conversation: { ...chat, turnId: undefined } },
    { conversation: { ...chat, sessionId: 'there' } },
    { focus: { activeSessionId: 'here', sessions: [{ ...session, kind: 'review' }] } },
    { roadmap: { status: 'proposed' } },
  ])('does not open a picker outside a settled study turn: %j', (change) => {
    expect(practiceGate(lesson(change), false).kind).not.toBe('ready');
  });

  it.each(['train', 'trial'] as const)('only offers recovery within the original chat, turn and activation for %s', (action) => {
    const snapshot = lesson();
    const order = practiceOrder(practiceGate(snapshot, false), target, action, 'same-command')!;
    expect(stalePracticeOrder(order, snapshot)).toBe(false);
    expect(stalePracticeOrder(order, lesson({ conversation: { ...chat, turnId: 'newer' } }))).toBe(true);
    expect(stalePracticeOrder(order, lesson({ conversation: { ...chat, sessionId: 'other' } }))).toBe(true);
    expect(stalePracticeOrder(order, lesson({ focus: { ...snapshot.focus, activeSessionId: 'other' } }))).toBe(true);
    expect(stalePracticeOrder(order, lesson({ focus: { ...snapshot.focus, activationVersion: 5 } }))).toBe(true);
  });

  it('ties each explicit choice to the physical turn and never asks for a level or presumes coverage', () => {
    const gate = practiceGate(lesson(), false);
    const study = { sessionId: 'here', turnId: 'physical', targetRevision: '2', expectedActivationVersion: 4 };
    const id = { commandId: 'a', targetId: 't' };
    const unknown = { ...target, covered: false };
    expect(practiceOrder(gate, target, 'train', 'a')).toEqual({ ...id, ...study, action: 'practice' });
    expect(practiceOrder(gate, target, 'trial', 'a')).toEqual({ ...id, study });
    expect(practiceOrder(gate, unknown, 'known', 'a')).toEqual({ ...id, study, alreadyKnown: true });
    expect(practiceOrder(gate, target, 'known', 'a')).toBeUndefined();
    expect(practiceOrder(gate, unknown, 'train', 'a')).toBeUndefined();
    expect(practiceOrder(gate, unknown, 'trial', 'a')).toBeUndefined();
    expect(practiceOrder(practiceGate(lesson(), true), target, 'trial', 'a')).toBeUndefined();
  });
});
