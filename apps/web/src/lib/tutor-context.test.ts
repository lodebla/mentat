import { describe, expect, it } from 'vitest';
import type { PretestOrientation, RoadmapProposal } from '@mentat/engine';
import { tutorMap } from './tutor-context';

// TUTORCTX after PRETEST: the map says «verificato», and opens the node's targets from a problem, only when the node's own pretest probe
// passed on a current revision (`probeVerifiedConceptIds`), the qualification the coverage gate and the ladder read.
const roadmap = {
  version: '1',
  concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
  targets: [
    { id: 't1', conceptId: 'joins', revision: '2', statement: 'Spiegare una LEFT JOIN', requiredLevel: 2 },
    { id: 't2', conceptId: 'joins', revision: '1', statement: 'Spiegare una INNER JOIN', requiredLevel: 2 },
  ],
  performances: [],
} as unknown as RoadmapProposal;

const verified = (responses: PretestOrientation['supportResponses']): PretestOrientation => ({
  id: 'orientation', conceptId: 'joins', origin: 'direct', status: 'verified_l2', roadmapVersion: '1', targetRevisions: [], supportEvidenceIds: [],
  supportOrientationIds: [], supportResponses: responses, occurredAt: '2026-12-10T00:00:00.000Z',
});
const response = (source: 'pretest' | 'exercise', targetRevision: string) =>
  ({ evidenceId: `${source}-${targetRevision}`, targetId: 't1', targetRevision, response: 'correct', verdict: 'pass', occurredAt: '2026-12-10T00:00:00.000Z', source }) as const;

const joinsTargets = (orientation: PretestOrientation) => {
  const [node] = tutorMap({ roadmap, nodeId: 'joins', learning: null, targetStates: [], pretestOrientations: [orientation], tutorActions: [] }) as { obiettivi: { pretest: string; partenza: string }[] }[];
  return node!.obiettivi.map(({ pretest, partenza }) => [pretest, partenza]);
};

describe('tutorMap: where a target of a node verified by the pretest starts', () => {
  it('starts from a problem only when the node’s own probe passed on a current revision', () => {
    expect(joinsTargets(verified([response('pretest', '2')]))).toEqual([['verificato', 'problema'], ['verificato', 'problema']]);
    // Verified only by study passes, or by a probe on a revision since replaced: no pretest result, an explanation first.
    expect(joinsTargets(verified([response('exercise', '2')]))).toEqual([['non valutato', 'spiegazione'], ['non valutato', 'spiegazione']]);
    expect(joinsTargets(verified([response('pretest', '1')]))).toEqual([['non valutato', 'spiegazione'], ['non valutato', 'spiegazione']]);
  });
});
