import type { NotebookDocument } from '@mentat/contract';
import { indexTerms } from './notebook-rank';

export function personalPage(markdown: string): Pick<NotebookDocument, 'text' | 'images'> {
  const images: NotebookDocument['images'] = [];
  const image = /!\[((?:\\.|[^\]\\\r\n])*)\]\((data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/]+={0,2})\)/gi;
  let removed = 0;
  const text = markdown.replace(image, (tag: string, alt: string, dataUrl: string, position: number) => {
    images.push({ offset: position - removed, alt, dataUrl });
    removed += tag.length - 1;
    return '\uFFFC';
  });
  return { text, images };
}

/** Each passage fits the Tutor's read budget. A shared margin keeps sentences crossing a cut searchable. */
export function notebookChunks(text: string, title: string) {
  const chunks: { start: number; end: number; body: string; words: string }[] = [];
  const heading = indexTerms(title).join(' ');
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + 1100, text.length);
    if (end < text.length) {
      const paragraph = text.lastIndexOf('\n', end - 1);
      if (paragraph > start + 650) end = paragraph + 1;
      if (/[\uDC00-\uDFFF]/.test(text[end]!)) end--;
    }
    const body = text.slice(start, end);
    if (body.trim()) chunks.push({ start, end, body, words: `${heading} ${indexTerms(body).join(' ')}` });
    if (end === text.length) break;
    start = end - 120;
    if (/[\uDC00-\uDFFF]/.test(text[start]!)) start--;
  }
  return chunks;
}

/** Move only verifiable anchors: edits before or after a passage, or a uniquely identifiable moved quotation. */
export function relocatedAnchors<T extends { id: string; start: number; quote: string }>(before: string, after: string, anchors: T[]) {
  if (!anchors.length) return [];
  const shortest = Math.min(before.length, after.length);
  let prefix = 0;
  let suffix = 0;
  while (prefix < shortest && before[prefix] === after[prefix]) prefix++;
  while (suffix < shortest - prefix && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
  const moved: { id: string; start: number }[] = [];
  for (const { id, start, quote } of anchors) {
    if (start + quote.length <= prefix) moved.push({ id, start });
    else if (start >= before.length - suffix) moved.push({ id, start: start + after.length - before.length });
    else {
      const offset = after.indexOf(quote);
      if (offset >= 0 && after.indexOf(quote, offset + 1) < 0 && before.indexOf(quote) === start && before.indexOf(quote, start + 1) < 0) {
        moved.push({ id, start: offset });
      }
    }
  }
  return moved;
}
