// T11: the text of an item that the Tutor may see in a clarification (and the learner in the panel) never carries what only
// the code may know, whatever the item type.
import { describe, expect, it } from 'vitest';
import type { ExerciseItem } from '../packages/engine/src/index';
import { learnerItem } from '../packages/db/src/index';

const SECRETS = ['RISPOSTA_RISERVATA', 'CRITERIO_RISERVATO', 'RAZIONALE_RISERVATO', 'INDIZIO_RISERVATO', 'ACCETTATA_RISERVATA'];
const base = { itemId: 'i', knowledgeTarget: 't1', targetRevision: '1', difficultyBand: 'intermediate', estimatedDurationSeconds: 60, version: 1, status: 'validated', hints: ['INDIZIO_RISERVATO'] } as const;

const items: Record<string, unknown> = {
  open_short: { ...base, memoryMeasurement: 'recall', level: 2, type: 'open_short', prompt: 'Testo aperto', referenceAnswer: 'RISPOSTA_RISERVATA', evaluation: { criteria: [{ id: 'c1', text: 'CRITERIO_RISERVATO' }, { id: 'c2', text: 'CRITERIO_RISERVATO' }] } },
  multiple_choice: { ...base, memoryMeasurement: 'none', level: 1, type: 'multiple_choice', prompt: 'Testo scelta', options: [{ id: 'o1', text: 'Uno', correct: true }, { id: 'o2', text: 'Due', correct: false, distractorRationale: 'RAZIONALE_RISERVATO' }] },
  true_false: { ...base, memoryMeasurement: 'none', level: 1, type: 'true_false', prompt: 'Testo vero falso', options: [{ id: 'v', text: 'Vero', correct: true }, { id: 'f', text: 'Falso', correct: false, distractorRationale: 'RAZIONALE_RISERVATO' }] },
  matching: { ...base, memoryMeasurement: 'none', level: 1, type: 'matching', prompt: 'Testo abbinamento',
    leftItems: [{ id: 'l1', text: 'A', correctOptionId: 'r1' }, { id: 'l2', text: 'B', correctOptionId: 'r2' }, { id: 'l3', text: 'C', correctOptionId: 'r3' }],
    rightOptions: [{ id: 'r1', text: 'Uno' }, { id: 'r2', text: 'Due' }, { id: 'r3', text: 'Tre' }, { id: 'r4', text: 'Quattro', distractorRationale: 'RAZIONALE_RISERVATO' }] },
  completion: { ...base, memoryMeasurement: 'recall', level: 2, type: 'completion', ordered: true, prompt: 'Testo completamento',
    spaces: [{ id: 's1', acceptedAnswers: ['ACCETTATA_RISERVATA'], options: [{ id: 'a', text: 'Alfa', distractorRationale: 'RAZIONALE_RISERVATO' }] }, { id: 's2', acceptedAnswers: ['ACCETTATA_RISERVATA'] }] },
};

describe('T11: the learner text of every item type', () => {
  it.each(Object.entries(items))('shows the prompt and the options of %s but nothing reserved', (_type, item) => {
    const shown = JSON.stringify(learnerItem(item as ExerciseItem));
    expect(shown).toContain((item as { prompt: string }).prompt);
    for (const secret of SECRETS) expect(shown).not.toContain(secret);
    expect(shown).not.toMatch(/"correct"|correctOptionId|acceptedAnswers|referenceAnswer|evaluation|hints/);
  });
});
