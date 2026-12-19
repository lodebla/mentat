import { trimPassage, type ReaderSpan } from './notebook-reader-text';

/**
 * Between the reader's DOM and the document offsets. Every drawn run of text is one element with `data-o` (its first offset) and
 * `data-e` (its end), holding exactly `text.slice(o, e)` as one text node; an image run (`data-img`) is one placeholder character.
 * A marker button carries `data-at`, the offset it stands at. Nothing else in the text maps to an offset.
 */
export interface ReaderRect { readonly top: number; readonly left: number; readonly width: number; readonly height: number }

const startOf = (element: HTMLElement) => Number(element.dataset.o);
const endOf = (element: HTMLElement) => Number(element.dataset.e);

export function segmentElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('[data-o]')];
}

/** The index of the last run that starts at or before `offset`; -1 when every run starts after it. */
function lastStartingBy(elements: readonly HTMLElement[], offset: number): number {
  let low = 0;
  let high = elements.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (startOf(elements[middle]!) <= offset) low = middle + 1; else high = middle;
  }
  return low - 1;
}

function firstRun(node: Node): HTMLElement | null {
  if (!(node instanceof HTMLElement)) return null;
  return node.matches('[data-o]') ? node : node.querySelector<HTMLElement>('[data-o]');
}

function lastRun(node: Node): HTMLElement | null {
  if (!(node instanceof HTMLElement)) return null;
  if (node.matches('[data-o]')) return node;
  const all = node.querySelectorAll<HTMLElement>('[data-o]');
  return all[all.length - 1] ?? null;
}

/** The document offset of a DOM boundary point inside the reader's text, or null when the point maps to nothing. */
function boundaryOffset(root: HTMLElement, node: Node, offset: number): number | null {
  const element = node instanceof HTMLElement ? node : node.parentElement;
  const marker = element?.closest<HTMLElement>('[data-at]');
  if (marker && root.contains(marker)) return Number(marker.dataset.at);
  const run = element?.closest<HTMLElement>('[data-o]');
  if (run && root.contains(run)) {
    if (run.dataset.img !== undefined) return offset === 0 && (node === run || node === run.firstChild) ? startOf(run) : endOf(run);
    if (node.nodeType === Node.TEXT_NODE) return Math.min(endOf(run), startOf(run) + offset);
    return offset === 0 ? startOf(run) : endOf(run);
  }
  const children = node.childNodes;
  for (let index = offset; index < children.length; index += 1) {
    const next = firstRun(children[index]!);
    if (next) return startOf(next);
  }
  for (let index = Math.min(offset, children.length) - 1; index >= 0; index -= 1) {
    const previous = lastRun(children[index]!);
    if (previous) return endOf(previous);
  }
  return null;
}

/** The passage a DOM range covers in the text: clipped to the reader, trimmed of edge whitespace; null outside or empty. */
export function selectionSpan(root: HTMLElement, text: string, range: Range): ReaderSpan | null {
  if (!range.intersectsNode(root)) return null;
  const start = root.contains(range.startContainer) ? boundaryOffset(root, range.startContainer, range.startOffset) : 0;
  const end = root.contains(range.endContainer) ? boundaryOffset(root, range.endContainer, range.endOffset) : text.length;
  return start === null || end === null ? null : trimPassage(text, start, end);
}

function placePoint(range: Range, edge: 'start' | 'end', run: HTMLElement, offset: number) {
  const at = Math.min(Math.max(offset, startOf(run)), endOf(run));
  const text = run.firstChild;
  if (run.dataset.img === undefined && text?.nodeType === Node.TEXT_NODE) {
    if (edge === 'start') range.setStart(text, at - startOf(run)); else range.setEnd(text, at - startOf(run));
    return;
  }
  const before = at === startOf(run);
  if (edge === 'start') { if (before) range.setStartBefore(run); else range.setStartAfter(run); return; }
  if (before) range.setEndBefore(run); else range.setEndAfter(run);
}

/** A DOM range over the passage; a boundary between blocks moves to the nearest drawn text. */
export function rangeFor(elements: readonly HTMLElement[], span: ReaderSpan): Range | null {
  if (elements.length === 0) return null;
  let first = Math.max(0, lastStartingBy(elements, span.start));
  if (endOf(elements[first]!) <= span.start && first + 1 < elements.length) first += 1;
  const last = lastStartingBy(elements, span.end - 1);
  if (last < first) return null;
  const range = document.createRange();
  placePoint(range, 'start', elements[first]!, span.start);
  placePoint(range, 'end', elements[last]!, span.end);
  return range;
}

function runRects(run: HTMLElement, span: ReaderSpan): DOMRect[] {
  if (run.dataset.img !== undefined) return [(run.querySelector('img') ?? run).getBoundingClientRect()];
  const text = run.firstChild;
  if (text?.nodeType !== Node.TEXT_NODE) return [];
  const range = document.createRange();
  range.setStart(text, Math.max(span.start, startOf(run)) - startOf(run));
  range.setEnd(text, Math.min(span.end, endOf(run)) - startOf(run));
  return [...range.getClientRects()];
}

/**
 * The line boxes of a passage, relative to `container`, merged per line. `edges` asks only for the first and last line, enough to
 * place a panel beside a long passage without measuring all of it.
 */
export function passageRects(elements: readonly HTMLElement[], container: HTMLElement, span: ReaderSpan, edges = false): ReaderRect[] {
  const origin = container.getBoundingClientRect();
  const runs: HTMLElement[] = [];
  for (let index = Math.max(0, lastStartingBy(elements, span.start)); index < elements.length && startOf(elements[index]!) < span.end; index += 1) {
    if (endOf(elements[index]!) > span.start) runs.push(elements[index]!);
  }
  const measured = edges && runs.length > 2 ? [runs[0]!, runs.at(-1)!] : runs;
  const merged: ReaderRect[] = [];
  for (const rect of measured.flatMap((run) => runRects(run, span))) {
    if (rect.width === 0 && rect.height === 0) continue;
    const box = { top: rect.top - origin.top, left: rect.left - origin.left, width: rect.width, height: rect.height };
    const previous = merged.at(-1);
    if (previous && Math.abs(previous.top - box.top) < 2 && Math.abs(previous.height - box.height) < 2 && box.left <= previous.left + previous.width + 2 && box.left >= previous.left) {
      merged[merged.length - 1] = { ...previous, width: Math.max(previous.width, box.left + box.width - previous.left) };
    } else merged.push(box);
  }
  return edges && merged.length > 2 ? [merged[0]!, merged.at(-1)!] : merged;
}

/** The offset where the first block still in view starts: where keyboard selection begins when nothing is selected. */
export function firstVisibleOffset(root: HTMLElement, viewport: HTMLElement): number {
  const blocks = root.querySelectorAll<HTMLElement>('[data-start]');
  const top = viewport.getBoundingClientRect().top;
  let low = 0;
  let high = blocks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (blocks[middle]!.getBoundingClientRect().bottom > top) high = middle; else low = middle + 1;
  }
  const block = blocks[Math.min(low, blocks.length - 1)];
  return block ? Number(block.dataset.start) : 0;
}
