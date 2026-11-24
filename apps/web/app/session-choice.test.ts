import { describe, expect, it } from 'vitest';
import type { LearningSession } from '@mentat/contract';
import { suspendedStudySession } from './session-choice';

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
