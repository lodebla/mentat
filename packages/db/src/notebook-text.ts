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

export const READ_PASSAGE_CHARS = 1_100;
const MIN_CHUNK_CHARS = 650;
const CHUNK_OVERLAP_CHARS = 120;

/** No chunk crosses a picture boundary. A match in a caption must not send an unrelated picture to the Tutor. */
export function notebookChunks({ text, title, images }: Pick<NotebookDocument, 'text' | 'title' | 'images'>) {
  const chunks: { start: number; end: number; body: string; words: string }[] = [];
  const heading = indexTerms(title).join(' ');
  const range = (first: number, last: number, titleTerms = heading) => {
    for (let start = first; start < last;) {
      let end = Math.min(start + READ_PASSAGE_CHARS, last);
      if (end < last) {
        const paragraph = text.lastIndexOf('\n', end - 1);
        if (paragraph > start + MIN_CHUNK_CHARS) end = paragraph + 1;
        if (/[\uDC00-\uDFFF]/.test(text[end]!)) end--;
      }
      const body = text.slice(start, end);
      if (body.trim()) chunks.push({ start, end, body, words: `${titleTerms} ${indexTerms(body).join(' ')}` });
      if (end === last) break;
      start = end - CHUNK_OVERLAP_CHARS;
      if (/[\uDC00-\uDFFF]/.test(text[start]!)) start--;
    }
  };
  let start = 0;
  for (const image of images) {
    range(start, image.offset);
    // A match on the document title alone does not identify a picture to send.
    if (image.ocrEnd) range(image.offset + 3, image.ocrEnd, '');
    start = image.ocrEnd ?? image.offset + 1;
  }
  range(start, text.length);
  return chunks;
}

type PersonalCopy = Pick<NotebookDocument, 'text' | 'images'>;

function imageAnchor(previous: PersonalCopy, next: PersonalCopy, start: number, quote: string): number | undefined {
  const first = quote.indexOf('\uFFFC');
  const image = previous.images.find((item) => item.offset === start + first);
  if (!image) return;
  const group = previous.images.filter((item) => item.offset >= start && item.offset < start + quote.length);
  let match: number | undefined;
  for (const [index, candidate] of next.images.entries()) {
    if (candidate.dataUrl !== image.dataUrl) continue;
    const offset = candidate.offset - first;
    if (offset < 0 || !next.text.startsWith(quote, offset)) continue;
    const same = group.every((item, position) => {
      const current = next.images[index + position];
      return current?.offset === offset + item.offset - start && current.dataUrl === item.dataUrl;
    });
    if (!same) continue;
    if (offset === start) return start;
    if (match !== undefined) return;
    match = offset;
  }
  return match;
}

export function relocatedAnchors(previous: PersonalCopy, next: PersonalCopy, anchors: { id: string; start: number; quote: string }[]) {
  if (!anchors.length) return [];
  const before = previous.text;
  const after = next.text;
  const shortest = Math.min(before.length, after.length);
  let prefix = 0;
  let suffix = 0;
  while (prefix < shortest && before[prefix] === after[prefix]) prefix++;
  while (suffix < shortest - prefix && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
  const moved: { id: string; start: number }[] = [];
  for (const { id, start, quote } of anchors) {
    if (quote.includes('\uFFFC')) {
      const offset = imageAnchor(previous, next, start, quote);
      if (offset !== undefined) moved.push({ id, start: offset });
    } else if (start + quote.length <= prefix) moved.push({ id, start });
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
