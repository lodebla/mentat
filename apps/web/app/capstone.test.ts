import type { ProjectSnapshot, ProjectSessionFocus } from '@mentat/contract';
import { describe, expect, it } from 'vitest';
import { assignment, competencies, draftKey, workNotes } from './capstone';
import { advanceWork, restoreWork, startWork, type Work } from './capstone-work';

const concepts = [
  { id: 'a', title: 'Misure', prerequisiteIds: [], estimatedMinutes: 20 },
  { id: 'b', title: 'Area', prerequisiteIds: ['a'], estimatedMinutes: 30 },
  { id: 'c', title: 'Taglio', prerequisiteIds: ['a'], estimatedMinutes: 40 },
  { id: 'd', title: 'Prezzo', prerequisiteIds: [], estimatedMinutes: 10 },
];
const roadmap: NonNullable<ProjectSnapshot['roadmap']> = {
  version: 3, status: 'approved', failure: null, approvedAt: '2026-01-03T11:00:00Z', issues: [], performanceVersion: 1,
  proposal: {
    version: 'v3', concepts,
    targets: concepts.map(({ id, title }) => ({ id: `${id}1`, conceptId: id, statement: `Verifica ${title}`, revision: '1', requiredLevel: 2 })),
    performances: [
      { id: 'p', description: 'Posare il parquet in città', conceptIds: ['b', 'c'] },
      { id: 'q', description: 'Posare il parquet in città', conceptIds: ['d'] },
    ],
  },
};
type Progress = ProjectSessionFocus['availability'][number];
function learned(conceptId: string): Progress {
  return { conceptId, isOpen: true, availability: 'available', progress: 'learned', targetCount: 1, learnedTargetCount: 1,
    reconfirmTargetIds: [], prerequisites: [] };
}
const ready = ['a', 'b', 'c'].map(learned);

describe('choosing a final task', () => {
  it('keeps homonyms distinct and matches only approved goals', () => {
    expect(competencies(roadmap, '  IN   CITTA\u0300  ')).toMatchObject([
      { id: 'p', number: 1, nodes: ['Area', 'Taglio'] }, { id: 'q', number: 2, nodes: ['Prezzo'] },
    ]);
    expect(competencies(roadmap, 'nessuna')).toEqual([]);
    expect(competencies({ ...roadmap, status: 'proposed' }, '')).toEqual([]);
    expect(assignment({ ...roadmap, status: 'pending' }, ready, 'p')).toBeNull();
    expect(assignment(roadmap, ready, 'removed')).toBeNull();
  });

  it('requires each contributing node once, including a shared prerequisite but not an unrelated goal', () => {
    const task = assignment(roadmap, ready, 'p');
    expect(task?.ready).toBe(true);
    expect(task?.nodes.map((node) => node.title)).toEqual(['Misure', 'Area', 'Taglio']);
    expect(assignment(roadmap, ready, 'q')?.ready).toBe(false);
    for (const id of ['a', 'b', 'c']) {
      const others = ready.filter((node) => node.conceptId !== id);
      expect(assignment(roadmap, others, 'p')?.ready).toBe(false);
      const changes: Partial<Progress>[] = [
        { availability: 'available_relaxed', recommendation: 'relaxed', progress: 'learning' },
        { progress: 'unseen', learnedTargetCount: 0 }, { learnedTargetCount: 0 },
        { targetCount: 2, learnedTargetCount: 2 }, { reconfirmTargetIds: [`${id}1`] },
      ];
      for (const change of changes) {
        const blocked = assignment(roadmap, [...others, { ...learned(id), ...change }], 'p');
        expect(blocked?.ready, `${id} ${JSON.stringify(change)}`).toBe(false);
        expect(blocked?.nodes.filter((node) => !node.ready).map((node) => node.id)).toEqual([id]);
      }
    }
  });

  it('binds a draft to the goal, project, roadmap and repository rather than to the current node or turn', () => {
    const anchor = { projectId: 'p', sessionId: 'a', expectedActivationVersion: 2, conceptId: 'a', afterTurnId: 't', roadmapVersion: 4, snapshotId: 'copy' };
    const key = draftKey(anchor, 'goal');
    expect(draftKey({ ...anchor, conceptId: 'c', afterTurnId: 't2', sessionId: 'new' }, 'goal')).toBe(key);
    expect(draftKey(anchor, 'different')).not.toBe(key);
    for (const diff of [{ projectId: 'q' }, { roadmapVersion: 5 }, { snapshotId: 'other' }, { snapshotId: undefined }]) {
      expect(draftKey({ ...anchor, ...diff }, 'goal')).not.toBe(key);
    }
    expect(draftKey({ ...anchor, snapshotId: 'a:b' }, 'c')).not.toBe(draftKey({ ...anchor, snapshotId: 'a' }, 'b:c'));
  });
});

const product = 'Per il posatore\nOrdina 24 piastrelle.';
const prediction = 'Il pavimento coprirà 6 m².';
const adaptation = 'Con i nuovi formati servono 96 piastrelle.';
const reason = 'Il lato si dimezza, l’area diventa un quarto.';
const observation = 'Il campione lascia una fessura sul fondo.';
const first: Work = { phase: 'compose', product, prediction };
const second: Work = { phase: 'adapt', product, prediction, adaptation, reason };
const check: Work = { phase: 'check', product, prediction, adaptation, reason, observation };

describe('final task and evidence', () => {
  it('keeps earlier work intact and cannot skip a decision by repeating the preceding action', () => {
    expect(advanceWork(first, { type: 'record' })).toEqual(first);
    const fixed = advanceWork(first, { type: 'submit' });
    expect(fixed).toEqual({ ...second, adaptation: '', reason: '' });
    expect(advanceWork(fixed, { type: 'submit' })).toEqual(fixed);
    expect(advanceWork(fixed, { type: 'write', field: 'prediction', text: observation })).toEqual(fixed);
    expect(advanceWork(second, { type: 'apply' })).toEqual({ ...check, observation: '' });
    expect(advanceWork(check, { type: 'write', field: 'adaptation', text: product })).toEqual(check);
    const recorded = advanceWork(check, { type: 'record' });
    expect(recorded).toEqual({ ...check, phase: 'recorded' });
    expect(advanceWork(recorded, { type: 'write', field: 'observation', text: 'Tutto bene' })).toEqual(recorded);
    for (const state of [startWork(), first, fixed, second, check, recorded]) expect(restoreWork(JSON.stringify(state))).toEqual(state);
  });

  it('rejects empty or recycled evidence but keeps unconfirmed edits recoverable', () => {
    for (const text of ['', ' ...\u200B!', product.toUpperCase() + '!', prediction]) {
      const draft = { ...second, adaptation: text };
      expect(advanceWork(draft, { type: 'apply' })).toEqual(draft);
      expect(restoreWork(JSON.stringify(draft))).toEqual(draft);
      expect(restoreWork(JSON.stringify({ ...check, adaptation: text }))).toBeNull();
    }
    const pair = { ...second, reason: adaptation };
    expect(advanceWork(pair, { type: 'apply' })).toEqual(pair);
    expect(advanceWork({ ...first, prediction: product }, { type: 'submit' }).phase).toBe('compose');
    expect(advanceWork({ ...check, observation: prediction }, { type: 'record' }).phase).toBe('check');
    expect(advanceWork({ ...first, product: 'x²', prediction: 'x2' }, { type: 'submit' }).phase).toBe('adapt');
    for (const raw of ['{', 'null', '[]', '{}', JSON.stringify({ ...second, product: 1 }), JSON.stringify({ ...first, observation }),
      JSON.stringify({ ...check, phase: 'recorded', observation: '' }), JSON.stringify({ ...first, phase: 'adapt' })]) {
      expect(restoreWork(raw)).toBeNull();
    }
  });

  it('exports the criteria, both versions and the original prediction without promoting a draft to an observation', () => {
    const task = assignment(roadmap, ready, 'p')!;
    const draft = workNotes(task, check);
    for (const part of ['Posare il parquet', 'Verifica Misure', 'Verifica Taglio', 'Verifica Area', product, prediction, adaptation, reason,
      'Nessun riscontro registrato', 'Appunto da verificare', observation]) expect(draft).toContain(part);
    expect(draft).not.toContain('Verifica Prezzo');
    const record = workNotes(task, advanceWork(check, { type: 'record' }));
    expect(record).toContain('Riscontro riferito');
    expect(record).not.toContain('Appunto da verificare');
    expect(record).toContain(observation);
    expect(record).toContain('Nessun voto');
  });
});
