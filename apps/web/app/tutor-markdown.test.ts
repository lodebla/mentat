import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { TutorMarkdown, markdownBlocks } from './tutor-markdown';

const html = (text: string) => renderToStaticMarkup(createElement(TutorMarkdown, { text }));

describe('the Tutor’s Markdown', () => {
  it('keeps a numbered list whole across blank lines, with the numbers as written', () => {
    expect(markdownBlocks('Passi:\n\n2. Primo\n\n3. Secondo\n   continua\n\nFine')).toEqual([
      { kind: 'paragraph', lines: ['Passi:'] },
      { kind: 'list', ordered: true, start: 2, items: ['Primo', 'Secondo\ncontinua'] },
      { kind: 'paragraph', lines: ['Fine'] },
    ]);
  });

  it('leaves the content of code literal, inline and in a block', () => {
    expect(html('Usa `a * b * c` e poi:\n```sql\nSELECT **tutto** FROM t;\n```')).toBe(
      '<div class="tutor-markdown"><p>Usa <code>a * b * c</code> e poi:</p><pre tabindex="0"><code>SELECT **tutto** FROM t;</code></pre></div>');
  });

  it('styles bold and emphasis but not identifiers, products or a lone asterisk', () => {
    expect(html('**Nota**: *solo* `x`, poi snake_case_name, 2 * 3 * 4 e <b>mai HTML</b>')).toBe(
      '<div class="tutor-markdown"><p><strong>Nota</strong>: <em>solo</em> <code>x</code>, poi snake_case_name, 2 * 3 * 4 e &lt;b&gt;mai HTML&lt;/b&gt;</p></div>');
  });
});
