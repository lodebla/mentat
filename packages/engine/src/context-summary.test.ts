import { describe, expect, it } from 'vitest';
import { attachmentPlaceholder, planCompaction, renderSummaryText, summaryProse, type CompactionEntry } from './context-summary';

const entries = (count: number, from = 1): CompactionEntry[] => Array.from({ length: count }, (_, index) => ({
  entryId: `e${from + index}`, seq: (from + index) * 10, author: index % 2 === 0 ? 'learner' : 'tutor', action: index % 2 === 0 ? null : 'explain',
}));

describe('planCompaction', () => {
  it('does nothing up to the threshold and folds all but the most recent half beyond it', () => {
    expect(planCompaction(entries(6), 6)).toBeNull();
    expect(planCompaction(entries(7), 6)).toEqual({ foldThrough: 40, foldCount: 4 });
  });

  it('never folds the oldest unanswered Tutor question or anything after it', () => {
    const list = entries(10);
    list[3] = { ...list[3]!, action: 'ask' };
    expect(planCompaction(list, 6)).toEqual({ foldThrough: 30, foldCount: 3 });
    list[3] = { ...list[3]!, answeredBy: true };
    expect(planCompaction(list, 6)).toEqual({ foldThrough: 70, foldCount: 7 });
    list[0] = { ...list[0]!, author: 'tutor', action: 'ask' };
    expect(planCompaction(list, 6)).toBeNull();
  });

  it('refuses a threshold that could not keep a recent window', () => {
    expect(() => planCompaction(entries(3), 1)).toThrow(RangeError);
  });
});

describe('renderSummaryText', () => {
  const sheet = { attachmentId: 'a1', name: 'note.txt', status: 'active' as const };

  it('cites each dependency by project name and ID with the model\'s reason, ignoring names the model supplied', () => {
    const text = renderSummaryText(' Interessi: SQL. ', [sheet, { ...sheet, attachmentId: 'a2', name: 'altro.md' }], [{ attachmentId: 'a1', relevance: 'fissa\nil lessico\ndel dominio' }]);
    expect(text).toBe('Interessi: SQL.\n\nAllegati citati:\n- «note.txt» (ID a1): fissa il lessico del dominio\n- «altro.md» (ID a2): allegato nei messaggi riassunti');
  });

  it('adds nothing without dependencies', () => {
    expect(renderSummaryText('Solo testo', [], [])).toBe('Solo testo');
  });
});

describe('attachmentPlaceholder', () => {
  it('names archived and deleted attachments and leaves active ones to be cited', () => {
    expect(attachmentPlaceholder({ attachmentId: 'a', name: 'n.txt', status: 'archived' })).toBe('[allegato archiviato: n.txt]');
    expect(attachmentPlaceholder({ attachmentId: 'a', name: 'n.txt', status: 'deleted' })).toBe('[allegato cancellato: n.txt]');
    expect(attachmentPlaceholder({ attachmentId: 'a', name: 'n.txt', status: 'active' })).toBeNull();
  });
});

describe('summaryProse', () => {
  it('returns what the model wrote, dropping the citation block the code appended', () => {
    const rendered = renderSummaryText('Prima.\n\nSeconda.', [{ attachmentId: 'a1', name: 'note.txt', status: 'active' }], []);
    expect(summaryProse(rendered)).toBe('Prima.\n\nSeconda.');
    expect(summaryProse('Senza allegati')).toBe('Senza allegati');
  });
});
