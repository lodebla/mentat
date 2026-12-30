import { describe, expect, it } from 'vitest';
import { notebookMarkdown, NOTEBOOK_LIMITS } from '@mentat/contract';
import { expandDraftImages } from './notebook-draft';

const images = [
  { offset: 0, alt: String.raw`Soglia \[kPa\]`, dataUrl: 'data:image/png;base64,AAAA' },
  { offset: 2, alt: String.raw`Soglia \[kPa\]`, dataUrl: 'data:image/png;base64,BBBB' },
];
const page = { text: '\uFFFC\n\uFFFC', format: 'appunti', images };

describe('immagini della copia aperta di Appunti', () => {
  it('risolve riferimenti ripetuti in ordine arbitrario senza toccare la formula, il collegamento o le barre', () => {
    const title = String.raw`Soglia \[kPa\] \\ A`;
    const heading = String.raw`$p_1 < p_2 \le 12$ [esempio](immagine:2)`;
    const draft = `${heading}\n![${title}](immagine:2) ![Soglia [kPa]](immagine:1) ![](immagine:2)`;
    const expected = `${heading}\n![${title}](${images[1]!.dataUrl}) ![Soglia \\[kPa\\]](${images[0]!.dataUrl}) ![](${images[1]!.dataUrl})`;
    expect(expandDraftImages(draft, images)).toEqual({ markdown: expected });
  });

  it('un richiamo assente non rende salvabile un file parziale; cancellarlo intenzionalmente è possibile', () => {
    const editor = notebookMarkdown(page, 'editor');
    for (const n of ['0', '3', 'x', '-1', '']) {
      expect(expandDraftImages(`${editor}\n![Altra](immagine:${n})`, images)).toEqual({ error: expect.stringContaining(`immagine:${n}`) });
    }
    expect(expandDraftImages('Senza figure', images)).toEqual({ markdown: 'Senza figure' });
  });

  it('non confonde il testo di origine con una didascalia già in Markdown', () => {
    const imported = { format: 'pdf', text: '\uFFFC', images: [{ ...images[0]!, alt: 'Soglia [kPa]' }] };
    expect(notebookMarkdown(imported)).toBe(`![Soglia \\[kPa\\]](${images[0]!.dataUrl})`);
    expect(notebookMarkdown(page, 'editor')).toBe('![Soglia \\[kPa\\]](immagine:1)\n![Soglia \\[kPa\\]](immagine:2)');
    expect(expandDraftImages(notebookMarkdown(page, 'editor'), images)).toEqual({ markdown: notebookMarkdown(page) });
  });

  it('interrompe l’espansione oltre il limite invece di allocare tutte le copie di una stessa immagine', () => {
    const dataUrl = 'a'.repeat(NOTEBOOK_LIMITS.imageUrls / 1024);
    const duplicate = '![a](immagine:1)'.repeat(2048);
    expect(expandDraftImages(duplicate, [{ ...images[0]!, dataUrl }])).toEqual({ error: expect.stringMatching(/troppo grande/) });
  });
});
