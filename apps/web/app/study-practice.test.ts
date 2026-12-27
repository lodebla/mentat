import { describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '@mentat/contract';
import { practiceTargets } from './study-practice';

type Preparation = NonNullable<ProjectSnapshot['exercisePreparations']>[number];

const preparation = (workId: string, status: Preparation['status'], extra: Partial<Preparation> = {}): Preparation => ({
  workId, targetId: 't1', targetRevision: '1', level: 2, status, itemId: status === 'admitted' ? `item-${workId}` : null, failure: null, ...extra,
});

/** A node with one goal the ladder asks at level 2, and the preparations of that goal. */
function snapshot(preparations: Preparation[]): ProjectSnapshot {
  return {
    roadmap: { status: 'approved', proposal: { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
      targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Unire due tabelle', requiredLevel: 2 }], performances: [] } },
    focus: { sessions: [] }, exercises: [], studyLevels: { t1: 2 }, coveredTargets: ['t1'], exercisePreparations: preparations,
  } as unknown as ProjectSnapshot;
}

// PRETEST: a probe is prepared for the pretest only, so its preparation never readies, holds or fails a study exercise.
describe('the study readiness of a goal', () => {
  it('does not advertise a training item as ready for a graded trial', () => {
    const training = preparation('a', 'admitted', { practiceOnly: true });
    expect(practiceTargets(snapshot([training]), 'joins')).toMatchObject([{ state: 'none' }]);
    expect(practiceTargets(snapshot([training, preparation('b', 'admitted')]), 'joins')).toMatchObject([{ state: 'ready' }]);
  });

  it('ignores a pending, admitted or failed pretest probe of the same goal and level', () => {
    for (const status of ['pending', 'admitted', 'failed'] as const) {
      expect(practiceTargets(snapshot([preparation(`p-${status}`, status, { purpose: 'pretest_probe' })]), 'joins')).toMatchObject([{ targetId: 't1', level: 2, state: 'none' }]);
    }
  });

  it('still reads the ordinary preparations beside a probe', () => {
    expect(practiceTargets(snapshot([preparation('s1', 'pending'), preparation('p1', 'admitted', { purpose: 'pretest_probe' })]), 'joins')).toMatchObject([{ state: 'preparing' }]);
    expect(practiceTargets(snapshot([preparation('p1', 'pending', { purpose: 'pretest_probe' }), preparation('s1', 'admitted')]), 'joins')).toMatchObject([{ state: 'ready' }]);
  });
});
