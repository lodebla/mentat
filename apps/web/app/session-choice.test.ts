import { describe, expect, it } from 'vitest';
import type { LearningSession, ProjectSnapshot } from '@mentat/contract';
import { nextStudyStep, studyOpening, suspendedStudySession } from './session-choice';

const session = (sessionId: string, nodeId: string, kind: LearningSession['kind'], status: LearningSession['status'], suspendedAt?: string): LearningSession => ({
  sessionId, nodeId, status, kind, activationVersion: 1, startedAt: '2026-02-02T08:00:00.000Z', activatedAt: '2026-02-02T08:00:00.000Z',
  ...(suspendedAt ? { suspendedAt } : {}), activities: [],
});
const review = session('00000000-0000-4000-8000-000000000001', 'joins', 'review', 'suspended', '2026-02-02T09:00:00.000Z');

// FIXV03, finding 10: «Studia questo nodo» and the pretest choice resume only a study session; start_review reopens a review.
describe('the session that «Studia questo nodo» resumes', () => {
  it('opens a new study session when the only suspended session on the node is a review', () => {
    expect(suspendedStudySession([review], 'joins')).toBeUndefined();
  });

  it('resumes the study session suspended on the node, the latest of several, and never one of another node or an active one', () => {
    const older = session('00000000-0000-4000-8000-000000000002', 'joins', 'study', 'suspended', '2026-02-02T08:30:00.000Z');
    const latest = session('00000000-0000-4000-8000-000000000003', 'joins', 'study', 'suspended', '2026-02-02T08:45:00.000Z');
    const elsewhere = session('00000000-0000-4000-8000-000000000004', 'subqueries', 'study', 'suspended', '2026-02-02T09:30:00.000Z');
    const active = session('00000000-0000-4000-8000-000000000005', 'joins', 'study', 'active');
    expect(suspendedStudySession([review, older, latest, elsewhere, active], 'joins')).toBe(latest);
    expect(suspendedStudySession([latest, review, older], 'joins')).toBe(latest);
    expect(suspendedStudySession([active], 'joins')).toBeUndefined();
  });
});

const concepts = [{ id: 'joins', title: 'Join' }, { id: 'subqueries', title: 'Sottoquery' }];
const ready = (conceptId: string): ProjectSnapshot['focus']['availability'][number] => ({
  conceptId, availability: 'available', progress: 'unseen', recommendation: 'standard', isOpen: false, targetCount: 1,
  learnedTargetCount: 0, reconfirmTargetIds: [], prerequisites: [],
});
const joins = ready('joins');
const subqueries = ready('subqueries');
const pretest = { status: 'concluded', proposal: { conceptId: subqueries.conceptId, reason: 'Obiettivo ancora da verificare' }, selectedConceptId: null } as const;
const focus = { sessions: [], activeSessionId: null, availability: [joins, subqueries] };

describe('the step a learner opens from the project', () => {
  it('uses the current proposal, even with reserve, before the first available node or an earlier attempt', () => {
    const relaxed = { ...subqueries, availability: 'available_relaxed', recommendation: 'relaxed' } as const;
    const interrupted = { ...joins, progress: 'learning' } as const;
    expect(nextStudyStep(concepts, { ...focus, availability: [interrupted, relaxed] }, pretest))
      .toMatchObject({ nodeId: 'subqueries', title: 'Sottoquery', source: 'pretest' });
    expect(nextStudyStep(concepts, focus, { ...pretest, proposal: { conceptId: 'joins', reason: 'Dopo la rettifica' } }))
      .toMatchObject({ nodeId: 'joins', source: 'pretest' });
  });

  it('keeps the active study node even if a new pretest suggests another, never treating a review as study', () => {
    const active = session('chat', 'joins', 'study', 'active');
    const studying = { ...focus, sessions: [active], activeSessionId: active.sessionId };
    expect(nextStudyStep(concepts, studying, pretest)).toMatchObject({ nodeId: 'joins', source: 'active' });
    expect(nextStudyStep(concepts, { ...studying, sessions: [{ ...active, kind: 'review' }] }, pretest))
      .toMatchObject({ nodeId: 'subqueries', source: 'pretest' });
  });

  it('resumes the last unfinished study, not the first choice recorded by the pretest, and lets a new pretest reorient a pause', () => {
    const first = session('first', 'subqueries', 'study', 'suspended', '2026-02-02T09:00:00.000Z');
    const last = session('last', 'joins', 'study', 'suspended', '2026-02-02T09:15:00.000Z');
    const paused = { ...focus, sessions: [last, first] };
    const chosen = { ...pretest, selectedConceptId: 'subqueries' };
    expect(nextStudyStep(concepts, paused, chosen)).toMatchObject({ nodeId: 'joins', source: 'paused' });
    expect(nextStudyStep(concepts, paused, pretest)).toMatchObject({ nodeId: 'subqueries', source: 'pretest' });
    expect(nextStudyStep(concepts, { ...paused, availability: [{ ...joins, progress: 'learned' }, subqueries] }, chosen))
      .toMatchObject({ nodeId: 'subqueries', source: 'paused' });
  });

  it('drops advice which is now locked, learned or outside the roadmap', () => {
    expect(nextStudyStep(concepts, { ...focus, availability: [joins, { ...subqueries, availability: 'locked', recommendation: null }] }, pretest))
      .toMatchObject({ nodeId: 'joins', source: 'available' });
    expect(nextStudyStep(concepts, { ...focus, availability: [joins, { ...subqueries, progress: 'learned' }] }, pretest))
      .toMatchObject({ nodeId: 'joins', source: 'available' });
    expect(nextStudyStep([concepts[0]!], focus, pretest)).toMatchObject({ nodeId: 'joins', source: 'available' });
    expect(nextStudyStep(concepts, { ...focus, availability: [] }, pretest)).toBeNull();
  });

  it('without advice keeps roadmap order, favoring unfinished work over a new node', () => {
    expect(nextStudyStep(concepts, { ...focus, availability: [subqueries, joins] })).toMatchObject({ nodeId: 'joins', source: 'available' });
    expect(nextStudyStep(concepts, { ...focus, availability: [joins, { ...subqueries, progress: 'learning' }] }))
      .toMatchObject({ nodeId: 'subqueries', source: 'learning' });
  });
});

it('opens only the exact study requested, never a later activation or a review on the same node', () => {
  const request = { nodeId: 'subqueries', atVersion: 3 };
  const study = { nodeId: 'subqueries', title: 'Sottoquery', source: 'active' } as const;
  expect(studyOpening(request, 2, null)).toBe('pending');
  expect(studyOpening(request, 3, study)).toBe('open');
  expect(studyOpening(request, 4, study)).toBe('discard');
  expect(studyOpening(request, 3, { ...study, nodeId: 'joins' })).toBe('discard');
  const reviewing = { ...focus, sessions: [session('review', 'subqueries', 'review', 'active')], activeSessionId: 'review' };
  expect(studyOpening(request, 3, nextStudyStep(concepts, reviewing, pretest))).toBe('discard');
});
