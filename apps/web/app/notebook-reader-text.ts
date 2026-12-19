import type { NotebookDocument, NotebookLink, NotebookMark } from '@mentat/contract';

/**
 * The reader's model of a document, free of the DOM. Every offset is a UTF-16 code unit in the exact text of the imported copy,
 * end excluded, as the contract says; an image is one U+FFFC in that text, at the offset its record names.
 */
export const IMAGE_PLACEHOLDER = '\uFFFC';

export interface ReaderSpan { readonly start: number; readonly end: number }

/** A block is drawn as one element; the blank lines between blocks are not drawn, a single line break inside a block is. */
export type ReaderBlockKind = 'paragraph' | 'heading' | 'code' | 'formula' | 'figure';
export interface ReaderBlock extends ReaderSpan { readonly kind: ReaderBlockKind; readonly level: number }

export interface ReaderMarker { readonly at: number; readonly notes: number; readonly links: number }
/** A run of text with one set of decorations; a marker after it opens the notes and messages whose passage ends there. */
export interface ReaderSegment extends ReaderSpan {
  readonly image: boolean;
  readonly highlight: number;
  readonly underline: boolean;
  readonly note: boolean;
  readonly marked: boolean;
  readonly marker: ReaderMarker | null;
}
export interface ReaderBlockPlan { readonly segments: readonly ReaderSegment[]; readonly signature: string }

export interface ReaderImage { readonly alt: string; readonly src: string | null }

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}(#{1,6})[ \t]+\S/;
const FORMULA_FENCE = /^\s*\$\$\s*$/;
const WHITESPACE = /\s/;
/** Only an inline raster image may be shown: nothing is fetched and no SVG (which can carry script) is drawn. */
const SAFE_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/]+={0,2}$/;

const splitsPair = (text: string, at: number) => {
  if (at <= 0 || at >= text.length) return false;
  const high = text.charCodeAt(at - 1);
  const low = text.charCodeAt(at);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
};
const clamp = (text: string, at: number) => Math.min(Math.max(0, Math.trunc(at)), text.length);

/** A boundary never falls between the two halves of a character outside the Basic Multilingual Plane. */
export function snapDown(text: string, at: number): number {
  const offset = clamp(text, at);
  return splitsPair(text, offset) ? offset - 1 : offset;
}
export function snapUp(text: string, at: number): number {
  const offset = clamp(text, at);
  return splitsPair(text, offset) ? offset + 1 : offset;
}

/** The passage a selection means: whitespace at its edges dropped, whole characters only; null when nothing is left. */
export function trimPassage(text: string, start: number, end: number): ReaderSpan | null {
  let from = snapDown(text, Math.min(start, end));
  let to = snapUp(text, Math.max(start, end));
  while (from < to && WHITESPACE.test(text[from]!)) from += 1;
  while (to > from && WHITESPACE.test(text[to - 1]!)) to -= 1;
  return from < to ? { start: from, end: to } : null;
}

interface Line { start: number; end: number; text: string }

function linesOf(text: string): Line[] {
  const lines: Line[] = [];
  let start = 0;
  for (;;) {
    const newline = text.indexOf('\n', start);
    const end = newline === -1 ? text.length : newline;
    lines.push({ start, end, text: text.slice(start, end) });
    if (newline === -1) return lines;
    start = newline + 1;
  }
}

function closingLine(lines: readonly Line[], from: number, closes: (line: string) => boolean): number {
  for (let index = from; index < lines.length; index += 1) if (closes(lines[index]!.text)) return index;
  return -1;
}

function fenceCloser(open: string): (line: string) => boolean {
  return (line) => {
    const trimmed = line.trim();
    return trimmed.length >= open.length && [...trimmed].every((char) => char === open[0]);
  };
}

/** A block that ends a line keeps its trailing carriage return out, so a CRLF text draws no stray break. */
const blockEnd = (text: string, end: number) => (end > 0 && text[end - 1] === '\r' ? end - 1 : end);

/**
 * Paragraphs split at blank lines; a fenced code block (``` or ~~~) and a formula between `$$` lines stay whole across their blank
 * lines; a one-line `# title` is a heading. The Markdown signs stay in the text, so the offsets of what is drawn are the offsets of
 * the document. A block that is only an image placeholder is a figure.
 */
export function readerBlocks(text: string): ReaderBlock[] {
  const lines = linesOf(text);
  const blocks: ReaderBlock[] = [];
  const opens = (line: string) => FENCE.test(line) || FORMULA_FENCE.test(line) || HEADING.test(line);
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.text.trim() === '') { index += 1; continue; }
    const fence = FENCE.exec(line.text);
    const closer = fence ? fenceCloser(fence[1]!) : FORMULA_FENCE.test(line.text) ? (next: string) => FORMULA_FENCE.test(next) : null;
    const close = closer ? closingLine(lines, index + 1, closer) : -1;
    if (close !== -1) {
      blocks.push({ kind: fence ? 'code' : 'formula', level: 0, start: line.start, end: blockEnd(text, lines[close]!.end) });
      index = close + 1;
      continue;
    }
    const heading = HEADING.exec(line.text);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, start: line.start, end: blockEnd(text, line.end) });
      index += 1;
      continue;
    }
    let last = index;
    while (last + 1 < lines.length && lines[last + 1]!.text.trim() !== '' && !opens(lines[last + 1]!.text)) last += 1;
    const end = blockEnd(text, lines[last]!.end);
    blocks.push({ kind: text.slice(line.start, end).trim() === IMAGE_PLACEHOLDER ? 'figure' : 'paragraph', level: 0, start: line.start, end });
    index = last + 1;
  }
  return blocks;
}

/** The images the reader may draw, by the offset of their placeholder; a record that does not point at a placeholder is ignored. */
export function readerImages(document: Pick<NotebookDocument, 'text' | 'images'>): ReadonlyMap<number, ReaderImage> {
  const images = new Map<number, ReaderImage>();
  for (const image of document.images) {
    if (document.text[image.offset] !== IMAGE_PLACEHOLDER) continue;
    images.set(image.offset, { alt: image.alt.trim(), src: SAFE_IMAGE.test(image.dataUrl) ? image.dataUrl : null });
  }
  return images;
}

/** The first block that ends after `offset`; `blocks.length` when none does. */
export function blockAfter(blocks: readonly ReaderSpan[], offset: number): number {
  let low = 0;
  let high = blocks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (blocks[middle]!.end > offset) high = middle; else low = middle + 1;
  }
  return low;
}

/** A passage on this copy, inside its text and not empty. */
export function validSpan<T extends ReaderSpan>(text: string, span: T): boolean {
  return Number.isInteger(span.start) && Number.isInteger(span.end) && span.start >= 0 && span.end <= text.length && span.start < span.end;
}

const hasNote = (mark: NotebookMark) => mark.kind === 'note' || mark.note.trim() !== '';

/** Where the marker of a passage sits: at its end, or at the end of the last block it touches when it ends between blocks. */
export function markerOffset(text: string, blocks: readonly ReaderBlock[], span: ReaderSpan): number | null {
  let index = blockAfter(blocks, span.start);
  let last = -1;
  while (index < blocks.length && blocks[index]!.start < span.end) { last = index; index += 1; }
  if (last === -1) return null;
  const block = blocks[last]!;
  return Math.max(snapDown(text, Math.min(span.end, block.end)), Math.min(block.end, snapUp(text, block.start + 1)));
}

/**
 * The segments of every block: cut wherever a mark starts or ends, around every image and at every marker, so that one element
 * carries one set of decorations and its text node is exactly `text.slice(start, end)`.
 */
export function readerPlan(text: string, blocks: readonly ReaderBlock[], marks: readonly NotebookMark[], links: readonly NotebookLink[]): ReaderBlockPlan[] {
  const blockMarks: NotebookMark[][] = blocks.map(() => []);
  const markers: Map<number, { notes: number; links: number }>[] = blocks.map(() => new Map());
  const place = (span: ReaderSpan, onBlock: (index: number) => void) => {
    let index = blockAfter(blocks, span.start);
    while (index < blocks.length && blocks[index]!.start < span.end) { onBlock(index); index += 1; }
  };
  const count = (span: ReaderSpan, field: 'notes' | 'links') => {
    const at = markerOffset(text, blocks, span);
    if (at === null) return;
    const index = blockAfter(blocks, at - 1);
    const marker = markers[index]?.get(at) ?? { notes: 0, links: 0 };
    marker[field] += 1;
    markers[index]?.set(at, marker);
  };
  for (const mark of marks) {
    place(mark, (index) => blockMarks[index]!.push(mark));
    if (hasNote(mark)) count(mark, 'notes');
  }
  for (const link of links) count(link, 'links');
  return blocks.map((block, index) => planBlock(text, block, blockMarks[index]!, markers[index]!));
}

function planBlock(text: string, block: ReaderBlock, marks: readonly NotebookMark[], markers: ReadonlyMap<number, { notes: number; links: number }>): ReaderBlockPlan {
  const cuts = new Set([block.start, block.end]);
  for (const mark of marks) { cuts.add(mark.start); cuts.add(mark.end); }
  for (const at of markers.keys()) cuts.add(at);
  for (let at = block.start; at < block.end; at++) {
    if (text[at] !== IMAGE_PLACEHOLDER) continue;
    cuts.add(at);
    cuts.add(at + 1);
  }
  const bounds = [...new Set([...cuts].map((cut) => snapDown(text, Math.min(Math.max(cut, block.start), block.end))))].sort((a, b) => a - b);
  const segments: ReaderSegment[] = [];
  for (let index = 0; index + 1 < bounds.length; index += 1) {
    const start = bounds[index]!;
    const end = bounds[index + 1]!;
    const covering = marks.filter((mark) => mark.start < end && mark.end > start);
    const counts = markers.get(end);
    const marker = counts ? { at: end, ...counts } : null;
    segments.push({
      start, end, marker,
      image: end - start === 1 && text[start] === IMAGE_PLACEHOLDER,
      highlight: covering.filter((mark) => mark.kind === 'highlight').length,
      underline: covering.some((mark) => mark.kind === 'underline'),
      note: covering.some((mark) => mark.kind === 'note'),
      marked: covering.length > 0,
    });
  }
  const signature = segments.length === 1 && !segments[0]!.marked && !segments[0]!.marker ? '' : segments.map((segment) =>
    `${segment.start}-${segment.end}:${segment.highlight}${segment.underline ? 'u' : ''}${segment.note ? 'n' : ''}${segment.marker ? `m${segment.marker.at}.${segment.marker.notes}.${segment.marker.links}` : ''}`).join(',');
  return { segments, signature };
}

/** Marks and messages whose passage touches the span, in reading order. */
export function passageItems(marks: readonly NotebookMark[], links: readonly NotebookLink[], span: ReaderSpan) {
  const touches = (item: ReaderSpan) => item.start < span.end && item.end > span.start;
  const order = (a: ReaderSpan, b: ReaderSpan) => a.start - b.start || a.end - b.end;
  return { marks: marks.filter(touches).sort(order), links: links.filter(touches).sort(order) };
}

/** The passage as a person reads it: each image named by its description, «[immagine: alt]», or «[immagine]» without one. */
export function passageText(text: string, images: ReadonlyMap<number, ReaderImage>, span: ReaderSpan): string {
  let out = '';
  let from = span.start;
  for (let at = text.indexOf(IMAGE_PLACEHOLDER, span.start); at !== -1 && at < span.end; at = text.indexOf(IMAGE_PLACEHOLDER, at + 1)) {
    const alt = images.get(at)?.alt;
    out += `${text.slice(from, at)}[immagine${alt ? `: ${alt}` : ''}]`;
    from = at + 1;
  }
  return out + text.slice(from, span.end);
}

/** One line for labels and lists: whitespace collapsed, cut at a word with an ellipsis. */
export function excerpt(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, snapDown(flat, max - 1));
  const space = cut.lastIndexOf(' ');
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`;
}

/** Sentences of a block, trimmed, by the Italian rules of `Intl.Segmenter`; a line break also ends one. */
export function sentences(text: string, block: ReaderSpan): ReaderSpan[] {
  const segmenter = new Intl.Segmenter('it', { granularity: 'sentence' });
  const found: ReaderSpan[] = [];
  let lineStart = block.start;
  for (const line of text.slice(block.start, block.end).split('\n')) {
    for (const sentence of segmenter.segment(line)) {
      const span = trimPassage(text, lineStart + sentence.index, lineStart + sentence.index + sentence.segment.length);
      if (span) found.push(span);
    }
    lineStart += line.length + 1;
  }
  return found;
}

/** The sentence after `from` (direction 1) or the one ending before it (direction -1), across blocks; null at the edge of the text. */
export function adjacentSentence(text: string, blocks: readonly ReaderBlock[], from: number, direction: 1 | -1): ReaderSpan | null {
  if (direction === 1) {
    for (let index = blockAfter(blocks, from); index < blocks.length; index += 1) {
      const next = sentences(text, blocks[index]!).find((sentence) => sentence.start >= from);
      if (next) return next;
    }
    return null;
  }
  for (let index = Math.min(blockAfter(blocks, from - 1), blocks.length - 1); index >= 0; index -= 1) {
    const previous = sentences(text, blocks[index]!).findLast((sentence) => sentence.end <= from);
    if (previous) return previous;
  }
  return null;
}

/** An HTML tag, comment, declaration or autolink could start here. */
const HTML_START = /<(?=[A-Za-z/!?])/g;
/** Inside TeX `<` is an operator: only a sequence that reads as a whole tag is broken, with a space TeX ignores. */
const HTML_TAG_IN_MATH = /<(?=[/!?]|[A-Za-z][A-Za-z0-9-]*[\s/>])/g;
const LINK_DESTINATION = /\]\(/g;
const LINK_DEFINITION = /^(\s{0,3})\[(?=[^\]]*\]:)/;

/** Plain Markdown text stays as written; only what could reach outside the note is escaped: HTML, links, images, link definitions. */
const safeText = (text: string) => text.replace(HTML_START, '\\<').replace(LINK_DESTINATION, ']\\(');
const safeMath = (tex: string) => tex.replace(HTML_TAG_IN_MATH, '< ');

function escapedAt(line: string, index: number): boolean {
  let slashes = 0;
  for (let at = index - 1; at >= 0 && line[at] === '\\'; at -= 1) slashes += 1;
  return slashes % 2 === 1;
}

interface MarkdownState { fence: ((line: string) => boolean) | null; displayMath: boolean }

/**
 * One line of the quotation: fenced code and code spans stay literal (they cannot carry HTML or links), `$…$` and `$$…$$` keep
 * their TeX, and the rest goes through `safeText`. A passage that starts inside a code block is treated as text: the safe side.
 */
function safeLine(line: string, state: MarkdownState): string {
  if (state.fence) {
    if (state.fence(line)) state.fence = null;
    return line;
  }
  const fence = state.displayMath ? null : FENCE.exec(line);
  if (fence) {
    state.fence = fenceCloser(fence[1]!);
    return line;
  }
  const source = state.displayMath ? line : line.replace(LINK_DEFINITION, '$1\\[');
  let out = '';
  let index = 0;
  while (index < source.length) {
    if (state.displayMath) {
      const close = source.indexOf('$$', index);
      const stop = close === -1 ? source.length : close + 2;
      out += safeMath(source.slice(index, stop));
      if (close !== -1) state.displayMath = false;
      index = stop;
      continue;
    }
    let next = index;
    while (next < source.length && !((source[next] === '`' || source[next] === '$') && !escapedAt(source, next))) next += 1;
    out += safeText(source.slice(index, next));
    if (next === source.length) break;
    if (source[next] === '`') {
      const ticks = /^`+/.exec(source.slice(next))![0];
      const close = new RegExp(`(?<!\`)${ticks}(?!\`)`, 'g');
      close.lastIndex = next + ticks.length;
      const end = close.exec(source);
      out += end ? source.slice(next, end.index + ticks.length) : ticks;
      index = end ? end.index + ticks.length : next + ticks.length;
    } else if (source.startsWith('$$', next)) {
      out += '$$';
      state.displayMath = true;
      index = next + 2;
    } else {
      let close = next + 1;
      while (close < source.length && !(source[close] === '$' && !escapedAt(source, close))) close += 1;
      const math = close < source.length && close > next + 1;
      out += math ? safeMath(source.slice(next, close + 1)) : '$';
      index = math ? close + 1 : next + 1;
    }
  }
  return out;
}

function imageMarkdown(image: ReaderImage | undefined): string {
  const alt = (image?.alt ?? '').replace(/\s+/g, ' ');
  if (image?.src) return `![${safeText(alt).replace(/[[\]]/g, '\\$&') || 'immagine'}](${image.src})`;
  return `\\[immagine${alt ? `: ${safeText(alt).replace(/[[\]]/g, '\\$&')}` : ''}\\]`;
}

/**
 * The passage as a Markdown quotation for «Appunti». The text stays as written, Markdown and TeX included, so a copied formula
 * reads the same in the notes; only HTML, links and images that would fetch from outside are escaped. Each image becomes its own
 * inline data URL (or its name when it cannot be shown), and the title of the source follows the quotation.
 */
export function quoteMarkdown(document: Pick<NotebookDocument, 'text'> & { title?: string }, images: ReadonlyMap<number, ReaderImage>, span: ReaderSpan): string {
  const state: MarkdownState = { fence: null, displayMath: false };
  const fragment = document.text.slice(span.start, span.end);
  const placeholders = [...fragment.matchAll(/\uFFFC/g)].map((match) => images.get(span.start + match.index));
  let image = 0;
  const quoted = fragment.split('\n')
    .map((raw) => safeLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw, state).replace(/\uFFFC/g, () => imageMarkdown(placeholders[image++])))
    .map((line) => (line.trim() === '' ? '>' : `> ${line}`))
    .join('\n');
  if (!document.title) return `${quoted}\n\n— Tutor`;
  return `${quoted}\n\n— da «${safeText(document.title.replace(/\s+/g, ' ').trim())}»`;
}
