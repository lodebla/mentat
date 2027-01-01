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

function uniqueStart(text: string, quote: string, accepts?: (offset: number) => boolean) {
  let match = -1;
  // Advancing by one also finds overlapping occurrences, e.g. ABA in ABABA.
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + 1)) {
    if (accepts && !accepts(at)) continue;
    if (match >= 0) return -1;
    match = at;
  }
  return match;
}

function pictures(page: PersonalCopy) {
  return new Map(page.images.map(({ offset, dataUrl }) => [offset, dataUrl]));
}

export function relocatedAnchors(previous: PersonalCopy, next: PersonalCopy, anchors: { id: string; start: number; quote: string }[]) {
  if (!anchors.length) return [];
  if (previous.text === next.text && previous.images.length === next.images.length && previous.images.every((image, i) => {
    const other = next.images[i]!;
    return image.offset === other.offset && image.dataUrl === other.dataUrl && image.alt === other.alt;
  })) return anchors.map(({ id, start }) => ({ id, start }));

  const moved: { id: string; start: number }[] = [];
  const plain = new Map<string, number>();
  let before: Map<number, string> | undefined;
  let after: Map<number, string> | undefined;
  for (const { id, start, quote } of anchors) {
    let offset: number;
    if (quote.includes('\uFFFC')) {
      before ??= pictures(previous);
      after ??= pictures(next);
      const original = before;
      const current = after;
      // A literal object replacement character has no picture at that offset.
      const matches = (images: Map<number, string>, at: number) => {
        for (let i = quote.indexOf('\uFFFC'); i >= 0; i = quote.indexOf('\uFFFC', i + 1)) {
          if (original.get(start + i) !== images.get(at + i)) return false;
        }
        return true;
      };
      if (uniqueStart(previous.text, quote, (at) => matches(original, at)) !== start) continue;
      offset = uniqueStart(next.text, quote, (at) => matches(current, at));
    } else {
      let destination = plain.get(quote);
      if (destination === undefined) {
        destination = uniqueStart(previous.text, quote) === start ? uniqueStart(next.text, quote) : -1;
        plain.set(quote, destination);
      }
      offset = destination;
    }
    if (offset >= 0) moved.push({ id, start: offset });
  }
  return moved;
}
