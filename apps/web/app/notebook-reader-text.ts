import { notebookImageLabel, personalImageAlt, type NotebookDocument, type NotebookLink, type NotebookMark } from '@mentat/contract';

export const IMAGE_PLACEHOLDER = '\uFFFC';

export interface ReaderSpan { readonly start: number; readonly end: number }

export type ReaderBlockKind = 'paragraph' | 'heading' | 'code' | 'formula' | 'figure';
export interface ReaderBlock extends ReaderSpan { readonly kind: ReaderBlockKind; readonly level: number }

export interface ReaderMarker { readonly at: number; readonly notes: number; readonly links: number }
export interface ReaderSegment extends ReaderSpan {
  readonly image: boolean;
  readonly highlight: number;
  readonly underline: boolean;
  readonly note: boolean;
  readonly marked: boolean;
  readonly marker: ReaderMarker | null;
}
export interface ReaderBlockPlan { readonly segments: readonly ReaderSegment[]; readonly signature: string }

export interface ReaderImage {
  readonly alt: string;
  readonly src: string | null;
  readonly ocr: NotebookDocument['images'][number]['ocr'];
  readonly ocrEnd: number | undefined;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}(#{1,6})[ \t]+\S/;
const FORMULA_FENCE = /^\s*\$\$\s*$/;
const WHITESPACE = /\s/;
const SAFE_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|avif|bmp);base64,[A-Za-z0-9+/]+={0,2}$/;

const splitsPair = (text: string, at: number) => {
  if (at <= 0 || at >= text.length) return false;
  const high = text.charCodeAt(at - 1);
  const low = text.charCodeAt(at);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
};
const clamp = (text: string, at: number) => Math.min(Math.max(0, Math.trunc(at)), text.length);

export function snapDown(text: string, at: number): number {
  const offset = clamp(text, at);
  return splitsPair(text, offset) ? offset - 1 : offset;
}
export function snapUp(text: string, at: number): number {
  const offset = clamp(text, at);
  return splitsPair(text, offset) ? offset + 1 : offset;
}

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

const blockEnd = (text: string, end: number) => (end > 0 && text[end - 1] === '\r' ? end - 1 : end);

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

export function readerImages(document: Pick<NotebookDocument, 'text' | 'images' | 'format'>): ReadonlyMap<number, ReaderImage> {
  const images = new Map<number, ReaderImage>();
  for (const image of document.images) {
    if (document.text[image.offset] !== IMAGE_PLACEHOLDER) continue;
    const alt = document.format === 'appunti' ? personalImageAlt(image.alt) : image.alt;
    images.set(image.offset, { alt: alt.trim(), src: SAFE_IMAGE.test(image.dataUrl) ? image.dataUrl : null, ocr: image.ocr, ocrEnd: image.ocrEnd });
  }
  return images;
}

export function blockAfter(blocks: readonly ReaderSpan[], offset: number): number {
  let low = 0;
  let high = blocks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (blocks[middle]!.end > offset) high = middle; else low = middle + 1;
  }
  return low;
}

export function validSpan<T extends ReaderSpan>(text: string, span: T): boolean {
  return Number.isInteger(span.start) && Number.isInteger(span.end) && span.start >= 0 && span.end <= text.length && span.start < span.end;
}

const hasNote = (mark: NotebookMark) => mark.kind === 'note' || mark.note.trim() !== '';

export function markerOffset(text: string, blocks: readonly ReaderBlock[], span: ReaderSpan): number | null {
  let index = blockAfter(blocks, span.start);
  let last = -1;
  while (index < blocks.length && blocks[index]!.start < span.end) { last = index; index += 1; }
  if (last === -1) return null;
  const block = blocks[last]!;
  return Math.max(snapDown(text, Math.min(span.end, block.end)), Math.min(block.end, snapUp(text, block.start + 1)));
}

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

export function passageItems(marks: readonly NotebookMark[], links: readonly NotebookLink[], span: ReaderSpan) {
  const touches = (item: ReaderSpan) => item.start < span.end && item.end > span.start;
  const order = (a: ReaderSpan, b: ReaderSpan) => a.start - b.start || a.end - b.end;
  return { marks: marks.filter(touches).sort(order), links: links.filter(touches).sort(order) };
}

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

export function excerpt(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, snapDown(flat, max - 1));
  const space = cut.lastIndexOf(' ');
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`;
}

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

const HTML_START = /<(?=[A-Za-z/!?])/g;
/** Inside TeX `<` is an operator: only a sequence that reads as a whole tag is broken, with a space TeX ignores. */
const HTML_TAG_IN_MATH = /<(?=[/!?]|[A-Za-z][A-Za-z0-9-]*[\s/>])/g;
const LINK_DESTINATION = /\]\(/g;
const LINK_DEFINITION = /^(\s{0,3})\[(?=[^\]]*\]:)/;

const safeText = (text: string) => text.replace(HTML_START, '\\<').replace(LINK_DESTINATION, ']\\(');
const safeMath = (tex: string) => tex.replace(HTML_TAG_IN_MATH, '< ');

function escapedAt(line: string, index: number): boolean {
  let slashes = 0;
  for (let at = index - 1; at >= 0 && line[at] === '\\'; at -= 1) slashes += 1;
  return slashes % 2 === 1;
}

interface MarkdownState { fence: ((line: string) => boolean) | null; displayMath: boolean }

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
  const label = notebookImageLabel((image?.alt ?? '').replace(/\s+/g, ' '));
  if (image?.src) return `![${label || 'immagine'}](${image.src})`;
  return `\\[immagine${label ? `: ${label}` : ''}\\]`;
}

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
