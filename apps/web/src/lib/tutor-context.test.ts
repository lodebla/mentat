import { describe, expect, it } from 'vitest';
import type { PretestOrientation, RoadmapProposal } from '@mentat/engine';
import { openNodeRefusal, tutorContextEntries, tutorMap, tutorNode, tutorNotebookHit, tutorTurnContext, tutorWebResource, type NodeEvidenceRow, type TutorActionFact } from './tutor-context';

it('resumes study with the latest Teach Back exchange and an explicitly quoted older reply, not every draft', () => {
  const question = { entryId: 'question', seq: 1, text: 'Quanto manca?' };
  const practice = Array.from({ length: 31 }, (_, i) => [
    { entryId: `d${i}`, seq: 2 * i + 2, teachBack: {}, text: `Spiegazione ${i}` },
    { entryId: `r${i}`, seq: 2 * i + 3, teachBack: { entryId: `d${i}`, role: 'spiega' }, text: `Riscontro ${i}` },
  ]);
  const resume = { entryId: 'resume', seq: 64, replyToEntryId: 'r0', text: 'Ripartiamo dal primo esempio.' };
  const entries = [question, ...practice.flat(), resume];
  const context = tutorContextEntries({ entries }, null);
  expect(context.map((item) => item.entryId)).toEqual(['question', 'r0', 'd30', 'r30', 'resume']);
  expect(entries[3]).toMatchObject({ text: 'Spiegazione 1' });
});

describe('open_node: the learner chooses a destination, not merely a topic', () => {
  const map = {
    concepts: [
      { id: 'filtro', title: 'Filtrare le righe' }, { id: 'join', title: 'Join' }, { id: 'formule', title: 'C++' },
    ],
    targets: [
      { conceptId: 'filtro', statement: 'Usare WHERE in una SELECT' },
      { conceptId: 'join', statement: 'Scrivere una SELECT su più tabelle' },
    ],
  };
  const turn = { activeNodeId: 'join', conceptId: 'filtro', locked: false, idleSection: false, activeLearned: false, roadmap: map };

  it.each([
    ['Passiamo al nodo Filtrare le righe?', 'passiamo al nodo filtrare le righe'],
    ['Apri Filtro', 'Apri Filtro'],
    ['Per favore, torniamo a WHERE.', 'per favore, torniamo a where'],
    ['Possiamo fare Filtrare le righe?', 'Possiamo fare Filtrare le righe?'],
  ])('accepts a direct request with a unique destination: %s', (text, quote) => {
    expect(openNodeRefusal({ ...turn, latest: { text, canRequestMove: true }, quote })).toBeUndefined();
  });

  it.each([
    ['Non voglio aprire Filtro.', 'aprire Filtro'],
    ['«Apri Filtro»', 'Apri Filtro'],
    ['Apri Filtro, anzi no.', 'Apri Filtro'],
    ['Apri Filtro', 'Filtro'],
    ['Che cosa fa WHERE?', 'Che cosa fa WHERE?'],
    ['Possiamo fare un esempio sul filtro?', 'Possiamo fare un esempio sul filtro?'],
    ['Passiamo a C++?', 'Passiamo a C++?'],
    ['Passiamo a SELECT?', 'Passiamo a SELECT?'],
    ['Apri Filtro', undefined],
  ])('keeps the chat in place, even on a learned node: %s (%s)', (text, quote) => {
    for (const activeLearned of [true, false]) {
      expect(openNodeRefusal({ ...turn, activeLearned, latest: { text, canRequestMove: true }, quote })).toBeDefined();
    }
  });

  it('distinguishes punctuation in the target name and refuses ambiguous names', () => {
    const request = { ...turn, conceptId: 'formule', latest: { text: 'Apri C++', canRequestMove: true }, quote: 'Apri C++' };
    expect(openNodeRefusal(request)).toBeUndefined();
    expect(openNodeRefusal({ ...request, quote: 'Apri C' })).toBeDefined();
    const concepts = [...map.concepts, { id: 'altro', title: 'C++' }];
    expect(openNodeRefusal({ ...request, roadmap: { ...map, concepts } })).toBeDefined();
  });

  it('allows initiative on a learned node only outside a reply, without bypassing the section or prerequisite checks', () => {
    const result = { ...turn, activeLearned: true, latest: undefined, quote: undefined };
    expect(openNodeRefusal(result)).toBeUndefined();
    expect(openNodeRefusal({ ...result, idleSection: true })).toBeDefined();
    expect(openNodeRefusal({ ...result, locked: true })).toBeDefined();
    expect(openNodeRefusal({ ...result, activeLearned: false })).toBeDefined();
    expect(openNodeRefusal({ ...result, quote: 'Apri Filtro' })).toBeDefined();
    expect(openNodeRefusal({ ...result, latest: { text: 'Apri Filtro', canRequestMove: false }, quote: 'Apri Filtro' })).toBeDefined();
  });
});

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

it('keeps addresses in the local copy, even when repeated in a title or a note on a saved link', () => {
  const url = 'https://ateneo.example.org/lezioni/alfa';
  const title = `Deviazione del fascio — ${url}`;
  const resource = tutorWebResource({ resourceId: 'alfa', url, title, source: 'ateneo.example.org', contentType: 'video',
    learningTarget: 'Alfa', reasonForSelection: 'Un esempio', language: 'it', estimatedDuration: 150 });
  const passage = { sourceId: 'link', version: 1, title, start: 0, end: url.length, text: url };
  const bookmark = tutorNotebookHit({ ...passage, format: 'link', note: `Misurare la direzione: ${url}` });
  for (const result of [resource, bookmark]) {
    expect(JSON.stringify(result)).not.toContain(url);
    expect(result.title).toContain('Deviazione del fascio');
  }
  expect(bookmark.note).toContain('Misurare la direzione');
  expect(tutorNotebookHit({ ...passage, format: 'markdown' })).toMatchObject({ title, text: url });
});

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
