import { describe, expect, it } from 'vitest';
import type { NotebookLink, NotebookMark } from '@mentat/contract';
import { adjacentSentence, passageText, quoteMarkdown, readerBlocks, readerImages, readerPlan, trimPassage } from './notebook-reader-text';

const sourceId = '00000000-0000-4000-8000-000000000001';
const markOf = (markId: string, kind: NotebookMark['kind'], start: number, end: number): NotebookMark =>
  ({ sourceId, version: 1, markId, kind, start, end, note: '', quote: '' });
const linkOf = (start: number, end: number): NotebookLink => ({
  sourceId, version: 1, start, end, entryId: '00000000-0000-4000-8000-0000000000e1', sessionId: '00000000-0000-4000-8000-0000000000a1',
  linkId: '00000000-0000-4000-8000-0000000000a2', clipped: false, seq: 1, author: 'tutor', message: 'Risposta', quote: '',
});

describe('the reader’s text model', () => {
  it('draws headings, paragraphs with their line breaks, whole code and formula blocks and a lone image as a figure', () => {
    const text = '# Titolo\n\nPrima riga\nseconda riga\n\n\n```js\na\n\nb\n```\n$$\nx^2\n$$\n\uFFFC\r\n';
    expect(readerBlocks(text)).toEqual([
      { kind: 'heading', level: 1, start: 0, end: 8 },
      { kind: 'paragraph', level: 0, start: text.indexOf('Prima'), end: text.indexOf('seconda riga') + 'seconda riga'.length },
      { kind: 'code', level: 0, start: text.indexOf('```js'), end: text.lastIndexOf('```') + 3 },
      { kind: 'formula', level: 0, start: text.indexOf('$$'), end: text.lastIndexOf('$$') + 2 },
      { kind: 'figure', level: 0, start: text.indexOf('\uFFFC'), end: text.indexOf('\uFFFC') + 1 },
    ]);
  });

  it('cuts overlapping marks into runs without ever splitting a character outside the BMP, and puts the marker at the passage end', () => {
    const text = 'ab😀cd';
    const [plan] = readerPlan(text, readerBlocks(text), [markOf('m1', 'highlight', 0, 4), markOf('m2', 'underline', 3, 6)], [linkOf(1, 4)]);
    expect(plan!.segments.map(({ start, end, highlight, underline, marker }) => ({ start, end, highlight, underline, marker }))).toEqual([
      { start: 0, end: 2, highlight: 1, underline: false, marker: null },
      { start: 2, end: 4, highlight: 1, underline: true, marker: { at: 4, notes: 0, links: 1 } },
      { start: 4, end: 6, highlight: 0, underline: true, marker: null },
    ]);
  });

  it('does not highlight the text before a passage', () => {
    const text = 'Una parola';
    const [plan] = readerPlan(text, readerBlocks(text), [markOf('m', 'highlight', 4, text.length)], []);
    expect(plan!.segments.filter((run) => run.highlight).map((run) => text.slice(run.start, run.end))).toEqual(['parola']);
  });

  it('trims a selection to whole characters without edge whitespace', () => {
    const text = ' \n😀x \n';
    expect(trimPassage(text, 0, text.length)).toEqual({ start: 2, end: 5 });
    expect(trimPassage(text, 3, 4)).toEqual({ start: 2, end: 4 });
    expect(trimPassage(text, 5, 7)).toBeNull();
  });

  it('moves by sentence across line breaks and blocks', () => {
    const text = 'Primo. Secondo!\nTerzo\n\nQuarto.';
    const blocks = readerBlocks(text);
    const said = (from: number, direction: 1 | -1) => {
      const span = adjacentSentence(text, blocks, from, direction);
      return span && text.slice(span.start, span.end);
    };
    expect([said(0, 1), said(6, 1), said(15, 1), said(21, 1), said(text.length, 1)]).toEqual(['Primo.', 'Secondo!', 'Terzo', 'Quarto.', null]);
    expect(said(text.indexOf('Quarto'), -1)).toBe('Terzo');
  });
});

describe('a passage saved in «Appunti»', () => {
  const text = 'La formula $a<b$ e $$\\frac{1}{2}$$ restano.\n\nVedi <script>alert(1)</script>, [sito](https://x.y), `<b>` e ![x](http://t/p.png)\n\uFFFC\uFFFC';
  const document = {
    title: 'Titolo <i>', format: 'markdown', text,
    images: [
      { offset: text.indexOf('\uFFFC'), alt: 'Grafico [1]', dataUrl: 'data:image/png;base64,AAAA' },
      { offset: text.indexOf('\uFFFC') + 1, alt: 'Logo', dataUrl: 'data:image/svg+xml;base64,AAAA' },
      { offset: 0, alt: 'Fuori posto', dataUrl: 'data:image/png;base64,AAAA' },
    ],
  };
  const images = readerImages(document);

  it('rileggere e ritagliare ancora una figura non accumula barre nelle unità o nel percorso', () => {
    const label = String.raw`Pressione \[kPa\] \\ A`;
    const src = document.images[0]!.dataUrl;
    const page = { format: 'appunti', text: '\uFFFC', images: [{ offset: 0, alt: label, dataUrl: src }] };
    const read = readerImages(page);
    expect(read.get(0)?.alt).toBe('Pressione [kPa] \\ A');
    expect(quoteMarkdown(page, read, { start: 0, end: 1 })).toBe(`> ![${label}](${src})\n\n— Tutor`);
  });

  it('keeps Markdown and TeX as written and escapes only HTML, links and remote images; images travel as their own data URL', () => {
    expect(quoteMarkdown(document, images, { start: 0, end: text.length })).toBe([
      String.raw`> La formula $a<b$ e $$\frac{1}{2}$$ restano.`,
      '>',
      String.raw`> Vedi \<script>alert(1)\</script>, [sito]\(https://x.y), ` + '`<b>`' + String.raw` e ![x]\(http://t/p.png)`,
      String.raw`> ![Grafico \[1\]](data:image/png;base64,AAAA)\[immagine: Logo\]`,
      '',
      String.raw`— da «Titolo \<i>»`,
    ].join('\n'));
  });

  it('names each image by its description where the text is read', () => {
    expect(images.size).toBe(2);
    expect(passageText(text, images, { start: text.indexOf('\uFFFC'), end: text.length })).toBe('[immagine: Grafico [1]][immagine: Logo]');
  });
});
