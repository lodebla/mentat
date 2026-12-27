import { describe, expect, it } from 'vitest';
import { recall, startRecall, type RecallEvent, type RecallState } from './spontaneous-recall';

const run = (...events: RecallEvent[]) => events.reduce(recall, startRecall());
const written = { type: 'write', text: '  Tutte le copie?\nAnche quelle locali.  ' } as const;
const correction = { type: 'note', text: 'No, soltanto le copie aggiornate.' } as const;

describe('richiamo spontaneo', () => {
  it.each(['', ' \t\n', '…?', '\u200b\u2060', '\u3164'])('non inventa un ricordo dal testo %j', (text) => {
    const draft = run({ type: 'write', text }, { type: 'commit' }, { type: 'read' });
    expect(draft).toEqual({ phase: 'recall', draft: text });
    const empty = recall(draft, { type: 'blank' });
    expect(recall(empty, correction)).toEqual({ phase: 'compare', first: null, note: correction.text });
  });

  it.each(['0', '≤', '雨', written.text])('non scarta né riscrive il primo tentativo %j', (text) => {
    const draft = run({ type: 'write', text }, { type: 'blank' }, correction);
    expect(draft).toEqual({ phase: 'recall', draft: text });
    const frozen = recall(draft, { type: 'commit' });
    expect(frozen).toEqual({ phase: 'compare', first: text, note: '' });
    const reading = recall(recall(frozen, correction), { type: 'read' });
    expect(reading).toEqual({ phase: 'reading', first: text, note: correction.text });
    const late: RecallEvent[] = [{ type: 'note', text: 'altro' }, { type: 'back' }, { type: 'write', text: 'dal testo' },
      { type: 'blank' }, { type: 'commit' }, { type: 'back' }];
    expect(late.reduce(recall, reading)).toEqual({ phase: 'compare', first: text, note: correction.text });
  });

  it('un cambio di contesto elimina i testi e blocca gli eventi tardivi in ogni fase', () => {
    const events: RecallEvent[] = [written, { type: 'commit' }, correction, { type: 'read' }, { type: 'back' }];
    let state: RecallState = startRecall();
    for (const event of events) {
      state = recall(state, event);
      const closed = recall(state, { type: 'expire' });
      expect(closed).toEqual({ phase: 'expired' });
      for (const late of events) expect(recall(closed, late)).toEqual({ phase: 'expired' });
    }
  });
});
