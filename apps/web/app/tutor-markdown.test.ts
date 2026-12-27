import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TutorMarkdown, tutorPlainText, leadParagraph, markdownBlocks } from './tutor-markdown';

const html = (text: string) => renderToStaticMarkup(createElement(TutorMarkdown, { text }));

describe('the Tutor’s Markdown', () => {
  it('keeps facts, not list numbers, link addresses or formatting, in the source of a clarification', () => {
    expect(tutorPlainText('1. Puoi entrare **solo se** hai *il pass*.\n2. Vedi [RFC 9110](https://example.test/rfc9110).'))
      .toBe('Puoi entrare solo se hai il pass.\nVedi RFC 9110.');
    expect(tutorPlainText('La foto\u00adsintesi\u200b richiede \u2066luce\u2069.')).toBe('La fotosintesi richiede luce.');
    expect(tutorPlainText('Usa `x * y * z`.\n```\n1. **dato**\n```')).toBe('Usa x * y * z.\n1. **dato**');
  });
  it('keeps a numbered list whole across blank lines, with the numbers as written', () => {
    expect(markdownBlocks('Passi:\n\n2. Primo\n\n3. Secondo\n   continua\n\nFine')).toEqual([
      { kind: 'paragraph', lines: ['Passi:'] },
      { kind: 'list', ordered: true, start: 2, items: ['Primo', 'Secondo\ncontinua'] },
      { kind: 'paragraph', lines: ['Fine'] },
    ]);
  });

  it('conserva gli elenchi storici di Allievo ma non interpreta i marcatori di una citazione', () => {
    const pupil = (text: string) => renderToStaticMarkup(createElement(TutorMarkdown, { text, literalParagraph: true }));
    expect(pupil('Un caso di ieri:\n- **Primo** valore\n- Secondo valore')).toContain('<ul><li><strong>Primo</strong> valore</li><li>Secondo valore</li></ul>');
    const quote = 'Applico la regola «Oltre **50 euro** uso `base + 2`».\nCaso ipotetico: una fattura da 58 euro.';
    expect(pupil(quote)).toContain(quote);
  });

  it('leaves the content of code literal, inline and in a block', () => {
    expect(html('Usa `a * b * c` e poi:\n```sql\nSELECT **tutto** FROM t;\n```')).toBe(
      '<div class="tutor-markdown"><p>Usa <code>a * b * c</code> e poi:</p><pre tabindex="0"><code>SELECT **tutto** FROM t;</code></pre></div>');
  });

  it('styles bold and emphasis but not identifiers, products or a lone asterisk', () => {
    expect(html('**Nota**: *solo* `x`, poi snake_case_name, 2 * 3 * 4 e <b>mai HTML</b>')).toBe(
      '<div class="tutor-markdown"><p><strong>Nota</strong>: <em>solo</em> <code>x</code>, poi snake_case_name, 2 * 3 * 4 e &lt;b&gt;mai HTML&lt;/b&gt;</p></div>');
  });

  it('splits an exercise prompt into its question and the blocks under it', () => {
    expect(leadParagraph('Quale colonna collega\nle due tabelle?\n```sql\nCREATE TABLE a (id int);\n```\n- prima\n- seconda')).toEqual({
      lead: 'Quale colonna collega le due tabelle?', rest: '```sql\nCREATE TABLE a (id int);\n```\n- prima\n- seconda',
    });
    expect(leadParagraph('Solo una domanda.')).toEqual({ lead: 'Solo una domanda.', rest: '' });
    // A prompt that opens with a block has no question of its own: the whole text stays under the heading.
    expect(leadParagraph('```sql\nSELECT 1;\n```\nChe cosa restituisce?')).toEqual({ lead: '', rest: '```sql\nSELECT 1;\n```\nChe cosa restituisce?' });
  });

  it('reads a table only when its rule follows the first row, and leaves a lone line between bars as text', () => {
    expect(markdownBlocks('Tre tabelle:\n| Tabella | Colonna |\n| --- | :-: |\n| prestiti | `id` |\n| opere | titolo |\nFine')).toEqual([
      { kind: 'paragraph', lines: ['Tre tabelle:'] },
      { kind: 'table', head: ['Tabella', 'Colonna'], rows: [['prestiti', '`id`'], ['opere', 'titolo']] },
      { kind: 'paragraph', lines: ['Fine'] },
    ]);
    expect(markdownBlocks('| non una tabella |\nseguito')).toEqual([{ kind: 'paragraph', lines: ['| non una tabella |', 'seguito'] }]);
  });
});
