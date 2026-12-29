import { describe, expect, it } from 'vitest';
import { notebookMarkdown } from '@mentat/contract';
import { personalPage, relocatedAnchors } from './notebook-text';

const a = '![Figura](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)';
const b = '![Figura](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUQAOw==)';

it('un altro ritaglio non cambia la didascalia Markdown né l’ordine dei byte', () => {
  const first = b.replace('Figura', String.raw`Distanza \[m\] \\ lato`);
  const input = `$d_1 < d_2$\n\n${first}\n\n${a}`;
  const original = personalPage(input);
  const file = notebookMarkdown({ format: 'appunti', ...original });
  expect(file).toBe(input);
  expect(personalPage(file + '\n\n> Misura')).toEqual({ ...original, text: original.text + '\n\n> Misura' });
});

function destination(before: string, after: string, start: number, length: number) {
  const page = personalPage(before);
  const quote = page.text.slice(start, start + length);
  return relocatedAnchors(page, personalPage(after), [{ id: 'm', start, quote }]).map((mark) => mark.start);
}

describe('riconoscere una selezione dopo una riscrittura di Appunti', () => {
  it.each([
    ['24 bar A', '24 bar B · 24 bar A', 0, 6],
    ['24 bar A · 24 bar B', '24 bar B', 0, 6],
    ['A: 24 bar', 'A: 24 bar · B: 24 bar', 3, 6],
    ['A: 24 bar · B: 24 bar', 'A: 24 bar', 15, 6],
    ['ABABA', 'ABA', 0, 3],
    ['ABA', 'ABABA', 0, 3],
  ] as const)('non decide tra le copie in %s → %s', (before, after, start, length) => {
    expect(destination(before, after, start, length)).toEqual([]);
  });

  it('conserva la seconda occorrenza a pagina invariata e sposta il solo brano univoco dopo caratteri astrali', () => {
    const page = personalPage('24 bar A · 24 bar B');
    const anchors = [{ id: 'copia', start: 11, quote: '24 bar' }, { id: 'intera', start: 11, quote: '24 bar B' }];
    expect(relocatedAnchors(page, personalPage(page.text), anchors)).toEqual([{ id: 'copia', start: 11 }, { id: 'intera', start: 11 }]);
    expect(relocatedAnchors(page, personalPage('𝞴 24 bar B · 24 bar A'), anchors)).toEqual([{ id: 'intera', start: 3 }]);
  });

  it('non identifica due copie della stessa figura dalla posizione o dalla didascalia', () => {
    expect(destination(a, `${a} ${a}`, 0, 1)).toEqual([]);
    expect(destination(`${a} ${a}`, a, 0, 1)).toEqual([]);
    expect(destination(`${a} ${b}`, `${a} ${a}`, 0, 1)).toEqual([]);
    expect(destination(`${a} ${a}`, `${a} ${a.replace('Figura', 'Altra')}`, 2, 1)).toEqual([]);
    expect(destination(`${a} ${a}`, `${a} ${a}`, 2, 1)).toEqual([2]);
  });

  it('distingue il carattere letterale dalle figure, anche all’interno di un gruppo', () => {
    expect(destination('\uFFFC', a, 0, 1)).toEqual([]);
    expect(destination(a, '\uFFFC', 0, 1)).toEqual([]);
    expect(destination(`${a}\uFFFC`, `${a}${b}`, 0, 2)).toEqual([]);
    expect(destination(`\uFFFC${a}`, `${b} \uFFFC${a}`, 0, 2)).toEqual([2]);
    expect(destination(`${a} e ${b}`, `${a} e ${a} e ${b}`, 0, 5)).toEqual([4]);
    expect(destination(`${a} e ${b}`, `${a} e ${a}`, 0, 5)).toEqual([]);
  });
});
