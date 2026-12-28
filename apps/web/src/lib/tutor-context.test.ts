import { describe, expect, it } from 'vitest';
import type { PretestOrientation, RoadmapProposal } from '@mentat/engine';
import { tutorMap, tutorNode, tutorTurnContext, type NodeEvidenceRow, type TutorActionFact } from './tutor-context';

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

// LEARNQA: the Tutor reads how many of its latest messages proposed no graded exercise. Only a graded exercise moves a target towards
// «learned»; the prompt closes the turn with one from three such messages on.
describe('tutorTurnContext: the Tutor’s messages in a row with no graded exercise', () => {
  const said = (...actions: string[]): TutorActionFact[] => actions.map((action) => ({ action, targetIds: [] }));
  const context = (tutorActions: readonly TutorActionFact[], review: unknown = null) => tutorTurnContext({
    roadmap, nodeId: 'joins', goal: null, node: null, learning: null, targetStates: [], pretestOrientations: [], tutorActions,
    questions: { solved: [], open: null }, attachments: [], returnFact: null, suspendedAt: null, reviewsAtResumption: [], nodeChange: null,
    reviewReport: null, rephrase: null, rephraseDays: 30, rephraseCounts: {}, artifactOutcomes: [], review, reviewPrerequisites: undefined,
    conversation: { conversation: {} },
  });

  it('counts the latest actions back to the last graded exercise or change of node', () => {
    // The actions come the latest first.
    expect(context([]).messaggiSenzaProva).toBe(0);
    expect(context(said('explain', 'ask', 'explain')).messaggiSenzaProva).toBe(3);
    expect(context(said('explain', 'artifact', 'exercise', 'ask', 'explain')).messaggiSenzaProva).toBe(2);
    expect(context(said('exercise', 'explain', 'explain', 'explain')).messaggiSenzaProva).toBe(0);
    // A `next` the Tutor proposed and the learner did not take is a turn with no exercise too.
    expect(context(said('explain', 'next', 'explain', 'exercise', 'explain')).messaggiSenzaProva).toBe(3);
    // A new node starts from zero, whoever opened it: the messages of the node before, and the `open_node` that left it, do not count.
    expect(context(said('explain', 'node_change', 'open_node', 'explain', 'explain', 'explain')).messaggiSenzaProva).toBe(1);
    expect(context(said('node_change', 'explain', 'explain', 'explain')).messaggiSenzaProva).toBe(0);
  });

  it('is not given in a review, where the Tutor administers no exercise', () => {
    expect(context(said('explain', 'explain', 'explain'), { reviewId: 'review' })).not.toHaveProperty('messaggiSenzaProva');
  });
});

describe('D11: the node the Tutor reads', () => {
  const row = { id: 'a', targetId: 't1', targetRevision: '2', level: 2, outcome: 'fail', answered_at: new Date('2026-03-01T10:00:00Z'),
    review: null, recent: { item: { type: 'open_short' }, answer: { kind: 'dont_know' }, criteria: [], detail: {},
      reviewerVersion: null, engineVersion: '1', closedScorerVersion: null } } as const;
  const node = (...evidence: NodeEvidenceRow[]) => tutorNode({ roadmap, concept: roadmap.concepts[0]!, learning: null, evidence, inactive: new Map() });
  const mistake = { ...row, recent: { ...row.recent, answer: { kind: 'answer', response: { type: 'open_short', text: 'Scarto la sinistra' } } },
    review: { rubric: [{ id: 'c', text: 'Mantiene la sinistra' }], criteria: [{ id: 'c', met: false }],
    misconceptions: [{ criterionId: 'c', quote: 'Scarto la sinistra', text: 'Drops unmatched left rows' }] } };

  it('stores no current error for a declined answer, even after an explicit error or with a contested latest assessment', () => {
    const prior = { ...mistake, id: 'prior' };
    expect(node(row).recentErrors).toEqual([]);
    expect(node(row, prior).recentErrors).toEqual([]);
    expect(node({ ...row, recent: null }, prior).recentErrors).toEqual([]);
    expect(node({ ...row, recent: null }, prior).recentEvidence).toEqual([expect.objectContaining({ evidenceId: 'prior' })]);
  });

  it('keeps the previous answer in the chronology, not in the guidance after a success', () => {
    const graded = node({ ...mistake, id: 'next', outcome: 'pass',
      recent: { ...row.recent, answer: { kind: 'answer', response: { type: 'open_short', text: 'Mantengo la sinistra' } } },
      review: { ...mistake.review, criteria: [{ id: 'c', met: true }], misconceptions: [] } }, mistake);
    expect(graded.recentErrors).toEqual([]);
    expect(graded.recentEvidence).toEqual([expect.objectContaining({ evidenceId: 'next', outcome: 'pass' }),
      expect.objectContaining({ evidenceId: 'a', outcome: 'fail' })]);
  });
});
