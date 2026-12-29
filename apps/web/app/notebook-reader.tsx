'use client';

import { Fragment, memo, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { NOTEBOOK_LIMITS, type NotebookChange, type NotebookDocument, type NotebookLink, type NotebookMark, type NotebookPassage } from '@mentat/contract';
import { Icon } from './icons';
import { Field, fieldHintIds } from './ui';
import { firstVisibleOffset, passageRects, rangeFor, segmentElements, selectionSpan, type ReaderRect } from './notebook-reader-dom';
import {
  adjacentSentence, excerpt, markerOffset, passageItems, passageText, quoteMarkdown, readerBlocks, readerImages, readerPlan, trimPassage, validSpan,
  type ReaderBlock, type ReaderBlockPlan, type ReaderImage, type ReaderMarker, type ReaderSegment, type ReaderSpan,
} from './notebook-reader-text';

export interface NotebookReaderProps {
  document: NotebookDocument;
  marks: readonly NotebookMark[];
  links: readonly NotebookLink[];
  focus: NotebookPassage | null;
  focusRequest: number;
  reattach?: { mark: NotebookMark; cancel: () => void };
  onChat: (link: NotebookLink) => void;
  onAsk: (passage: NotebookPassage, quote: string) => Promise<string>;
  onChange: (change: NotebookChange) => Promise<void>;
}

type Panel =
  | { mode: 'closed' }
  | { mode: 'selection'; span: ReaderSpan }
  | { mode: 'items'; span: ReaderSpan; at: number | null }
  | { mode: 'note'; span: ReaderSpan; draft: string }
  | { mode: 'editNote'; span: ReaderSpan; markId: string; draft: string }
  | { mode: 'remove'; span: ReaderSpan; markId: string }
  | { mode: 'explain'; span: ReaderSpan; draft: string; compare: boolean }
  | { mode: 'done'; action: string; span: ReaderSpan; text: string; offerExplain: boolean };

type OverlayKind = 'focus' | 'pending' | 'cover' | 'preview';
interface Overlay { kind: OverlayKind; rects: readonly ReaderRect[] }

const SELECTION_SETTLE_MS = 200;
const NARROW_WIDTH = 640;
const KIND_LABEL: Record<NotebookMark['kind'], string> = { highlight: 'Evidenziato', underline: 'Sottolineato', note: 'Nota' };
const REMOVED: Record<NotebookMark['kind'], string> = { highlight: 'Evidenziazione rimossa.', underline: 'Sottolineatura rimossa.', note: 'Nota rimossa.' };
const FAILED = 'Non è stato possibile completare l’operazione. Riprova.';

const GLYPHS = {
  highlight: <><path d="m9.75 2.5 3.75 3.75-5.75 5.75H4v-3.75Z" /><path d="M2.5 14h6" /></>,
  underline: <path d="M4.5 2.5v4.25a3.5 3.5 0 0 0 7 0V2.5M3.5 13.75h9" />,
  note: <><path d="M3 2.5h10v6.75L9.25 13H3Z" /><path d="M9.25 13V9.25H13M5.5 5.5h5M5.5 8h2.5" /></>,
  explain: <><path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2Z" /><path d="M5.5 6.25h5M5.5 8.25h3" /></>,
  appunti: <><path d="M4 1.75h6l2.5 2.5v10H4Z" /><path d="M8 7v4.5M5.75 9.25h4.5" /></>,
} as const;

function Glyph({ name }: { name: keyof typeof GLYPHS }) {
  return (
    <svg className="icon" viewBox="0 0 16 16" width={16} height={16} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {GLYPHS[name]}
    </svg>
  );
}

function count(n: number, one: string, many: string) {
  return `${n} ${n === 1 ? one : many}`;
}

function markerLabel(marker: ReaderMarker) {
  const parts = [marker.notes > 0 ? count(marker.notes, 'nota', 'note') : '', marker.links > 0 ? count(marker.links, 'messaggio', 'messaggi') : ''];
  return `Apri ${parts.filter(Boolean).join(' e ')} su questo passaggio`;
}

const recognitionLabels = {
  recognized: 'Testo riconosciuto (OCR) · Confrontalo con l’immagine',
  native: 'Testo già presente nel PDF',
  off: 'Riconoscimento disattivato · Testo dell’immagine non cercabile',
  empty: 'Nessun testo riconosciuto nell’immagine',
  failed: 'Riconoscimento non riuscito · Testo dell’immagine non cercabile',
  limit: 'Limite di riconoscimento raggiunto · Testo dell’immagine non cercabile',
} as const;

function Picture({ src, alt, figure }: { src: string; alt: string; figure: boolean }) {
  const [unreadable, setUnreadable] = useState(false);
  if (unreadable) return <span className="nr-image-missing">Immagine non leggibile{alt ? `: ${alt}` : ''}</span>;
  return <>
    <img src={src} alt={alt || 'Immagine senza descrizione'} onError={() => setUnreadable(true)} draggable={false} decoding="async" />
    {figure && alt && <span className="nr-caption" aria-hidden="true">{alt}</span>}
  </>;
}

function Segment({ segment, text, image, figure }: { segment: ReaderSegment; text: string; image: ReaderImage | undefined; figure: boolean }) {
  const decorations = {
    'data-o': segment.start, 'data-e': segment.end,
    'data-hl': segment.highlight > 0 ? Math.min(segment.highlight, 2) : undefined,
    'data-ul': segment.underline || undefined,
    'data-note': segment.note || undefined,
    'data-marked': segment.marked || undefined,
  };
  if (!segment.image) return <span className="nr-seg" {...decorations}>{text.slice(segment.start, segment.end)}</span>;
  const status = image?.ocr && recognitionLabels[image.ocr];
  return (
    <span className="nr-seg nr-image" data-img="" role="button" tabIndex={0} data-testid={`notebook-reader-image-${segment.start}`}
      aria-label={`Seleziona immagine: ${image?.alt || 'senza descrizione'}${status ? `. ${status}` : ''}`} {...decorations}>
      {image?.src
        ? <Picture src={image.src} alt={image.alt} figure={figure} />
        : <span className="nr-image-missing">{image?.alt ? `[Immagine: ${image.alt}]` : '[Immagine]'}</span>}
      {status && <span className="nr-caption nr-recognition" aria-hidden="true">{status}</span>}
    </span>
  );
}

function BlockView({ block, plan, text, images }: { block: ReaderBlock; plan: ReaderBlockPlan; text: string; images: ReadonlyMap<number, ReaderImage> }) {
  const content = plan.segments.map((segment) => (
    <Fragment key={segment.start}>
      <Segment segment={segment} text={text} image={segment.image ? images.get(segment.start) : undefined} figure={block.kind === 'figure'} />
      {segment.marker && (
        <button type="button" className="nr-marker" data-at={segment.marker.at} aria-haspopup="dialog" aria-label={markerLabel(segment.marker)}
          title={markerLabel(segment.marker)} data-testid="notebook-reader-marker">
          {segment.marker.notes > 0 && <Glyph name="note" />}
          {segment.marker.links > 0 && <Icon name="chat" />}
          {segment.marker.links > 1 && <span className="nr-marker-count" aria-hidden="true">{segment.marker.links}</span>}
        </button>
      )}
    </Fragment>
  ));
  if (block.kind === 'heading') {
    return <p className="nr-block" data-kind="heading" data-level={block.level} data-start={block.start} role="heading" aria-level={Math.min(6, block.level + 2)}>{content}</p>;
  }
  if (block.kind === 'paragraph') return <p className="nr-block" data-kind="paragraph" data-start={block.start}>{content}</p>;
  return <div className="nr-block" data-kind={block.kind} data-start={block.start}>{content}</div>;
}

const Block = memo(BlockView, (before, after) => before.block === after.block && before.text === after.text && before.images === after.images
  && before.plan.signature === after.plan.signature);

export function NotebookReader({ document: source, marks, links, focus, focusRequest, reattach, onChat, onAsk, onChange }: NotebookReaderProps) {
  const { text } = source;
  const id = useId().replaceAll(':', '');
  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const textRef = useRef<HTMLElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const runsRef = useRef<HTMLElement[] | null>(null);
  const pointerRef = useRef(false);
  const settleRef = useRef(0);
  const busyRef = useRef(false);
  const focusPanelRef = useRef(false);
  const openerRef = useRef<HTMLElement | null>(null);
  const revealRef = useRef<ReaderSpan | null>(null);
  const previousVersion = useRef(source.version);
  const reattachingId = reattach?.mark.markId;

  const [panel, setPanel] = useState<Panel>({ mode: 'closed' });
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ text: string; retry: () => void } | null>(null);
  const [banner, setBanner] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [narrow, setNarrow] = useState(false);
  const [coarse, setCoarse] = useState(false);
  const [layout, setLayout] = useState(0);
  const [preview, setPreview] = useState<ReaderSpan | null>(null);
  const [overlays, setOverlays] = useState<readonly Overlay[]>([]);
  const [flash, setFlash] = useState(0);

  const ownCopy = focus !== null && focus.sourceId === source.sourceId && focus.version === source.version;
  const blocks = useMemo(() => readerBlocks(text), [text]);
  const images = useMemo(() => readerImages(source), [source]);
  const ownMarks = useMemo(() => marks.filter((mark) => mark.sourceId === source.sourceId && mark.version === source.version && validSpan(text, mark)),
    [marks, source.sourceId, source.version, text]);
  const ownLinks = useMemo(() => links.filter((link) => link.sourceId === source.sourceId && link.version === source.version && validSpan(text, link)),
    [links, source.sourceId, source.version, text]);
  const plan = useMemo(() => readerPlan(text, blocks, ownMarks, ownLinks), [text, blocks, ownMarks, ownLinks]);
  const body = useMemo(() => blocks.map((block, index) => <Block key={block.start} block={block} plan={plan[index]!} text={text} images={images} />),
    [blocks, plan, text, images]);
  const focusSpan = useMemo(() => (focus && ownCopy && validSpan(text, focus) ? { start: focus.start, end: focus.end } : null), [focus, ownCopy, text]);

  const runs = () => {
    runsRef.current ??= textRef.current ? segmentElements(textRef.current) : [];
    return runsRef.current;
  };
  useLayoutEffect(() => { runsRef.current = null; }, [body]);

  const passage = (span: ReaderSpan): NotebookPassage => ({ sourceId: source.sourceId, version: source.version, start: span.start, end: span.end });
  const quote = (span: ReaderSpan) => excerpt(passageText(text, images, span), 90);

  function show(next: Panel) {
    if (reattach && next.mode === 'selection') setBanner(null);
    setFailure(null);
    setPreview(null);
    setPanel(next);
  }

  function close(returnFocus: boolean) {
    show({ mode: 'closed' });
    if (!returnFocus) return;
    const opener = openerRef.current;
    openerRef.current = null;
    (opener?.isConnected ? opener : textRef.current)?.focus({ preventScroll: true });
  }

  function reveal(span: ReaderSpan, smooth: boolean) {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return;
    const edges = passageRects(runs(), content, span, true);
    const first = edges[0];
    const last = edges.at(-1);
    if (!first || !last) return;
    const height = last.top + last.height - first.top;
    const top = height > scroller.clientHeight - 48 ? first.top - 24 : first.top - (scroller.clientHeight - height) / 2;
    const motion = smooth && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    scroller.scrollTo({ top: Math.max(0, top), behavior: motion ? 'smooth' : 'instant' });
  }

  function inView(span: ReaderSpan) {
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!scroller || !content) return true;
    const edges = passageRects(runs(), content, span, true);
    const first = edges[0];
    const last = edges.at(-1);
    return !first || !last || (first.top >= scroller.scrollTop && last.top + last.height <= scroller.scrollTop + scroller.clientHeight);
  }

  const hasDraft = () => busyRef.current || ((panel.mode === 'note' || panel.mode === 'editNote' || panel.mode === 'explain') && panel.draft.trim() !== '');

  function readSelection(): boolean {
    const root = textRef.current;
    const selection = window.getSelection();
    if (!root || !selection) return false;
    if (selection.rangeCount === 0 || selection.isCollapsed) {
      if (panel.mode === 'selection' && !panelRef.current?.contains(document.activeElement)) show({ mode: 'closed' });
      return false;
    }
    const span = selectionSpan(root, text, selection.getRangeAt(0));
    if (!span || hasDraft()) return false;
    if (panel.mode !== 'selection' || panel.span.start !== span.start || panel.span.end !== span.end) show({ mode: 'selection', span });
    return true;
  }

  const settle = useEffectEvent(() => { readSelection(); });
  const onSelectionChange = useEffectEvent(() => {
    window.clearTimeout(settleRef.current);
    if (!pointerRef.current) settleRef.current = window.setTimeout(() => settle(), SELECTION_SETTLE_MS);
  });
  const onPointerRelease = useEffectEvent(() => {
    if (!pointerRef.current) return;
    pointerRef.current = false;
    window.clearTimeout(settleRef.current);
    settleRef.current = window.setTimeout(() => settle(), 0);
  });
  useEffect(() => {
    document.addEventListener('selectionchange', onSelectionChange);
    window.addEventListener('pointerup', onPointerRelease);
    window.addEventListener('pointercancel', onPointerRelease);
    return () => {
      window.clearTimeout(settleRef.current);
      document.removeEventListener('selectionchange', onSelectionChange);
      window.removeEventListener('pointerup', onPointerRelease);
      window.removeEventListener('pointercancel', onPointerRelease);
    };
  }, []);

  const onResize = useEffectEvent((width: number) => {
    setNarrow(width < NARROW_WIDTH);
    setLayout((tick) => tick + 1);
    // Images and fonts that arrive after a jump move the passage: keep it in place until the learner scrolls on their own.
    if (revealRef.current) reveal(revealRef.current, false);
  });
  useEffect(() => {
    const root = rootRef.current;
    const content = textRef.current;
    if (!root || !content) return;
    const observer = new ResizeObserver(() => onResize(root.clientWidth));
    observer.observe(root);
    observer.observe(content);
    if (scrollRef.current) observer.observe(scrollRef.current);
    const pointer = window.matchMedia('(pointer: coarse)');
    const coarseChange = () => setCoarse(pointer.matches);
    coarseChange();
    pointer.addEventListener('change', coarseChange);
    return () => {
      observer.disconnect();
      pointer.removeEventListener('change', coarseChange);
    };
  }, []);

  const resetPassage = useEffectEvent(() => {
    // Saving a clipping into the page we are reading advances its version. Keep the receipt, not any old selection.
    if (panel.mode !== 'done' || panel.action !== 'appunti') show({ mode: 'closed' });
  });
  useLayoutEffect(() => {
    revealRef.current = null;
    const changed = previousVersion.current !== source.version;
    previousVersion.current = source.version;
    setBanner(reattachingId && changed ? 'Gli Appunti sono cambiati. Seleziona di nuovo il passaggio.' : null);
    if (reattachingId) {
      window.getSelection()?.removeAllRanges();
      textRef.current?.focus();
    }
    resetPassage();
  }, [source.sourceId, source.version, reattachingId]);

  useLayoutEffect(() => {
    if (!focus) { revealRef.current = null; return; }
    if (!focusSpan) {
      setBanner('Il passaggio richiesto non è in questa versione del documento.');
      return;
    }
    setBanner(null);
    revealRef.current = focusSpan;
    reveal(focusSpan, true);
    setFlash((value) => value + 1);
    setAnnouncement(`Passaggio mostrato nel testo: ${quote(focusSpan)}`);
  }, [focus, focusSpan, focusRequest]);

  const pending = panel.mode === 'note' || panel.mode === 'editNote' || panel.mode === 'remove' || (panel.mode === 'explain' && panel.compare)
    || (panel.mode === 'selection' && reattach) ? panel.span : null;
  const cover = panel.mode === 'explain' && !panel.compare ? panel.span : null;
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;
    const wanted: [OverlayKind, ReaderSpan | null][] = [['focus', focusSpan], ['pending', pending], ['cover', cover], ['preview', preview]];
    setOverlays(wanted.flatMap(([kind, span]) => (span ? [{ kind, rects: passageRects(runs(), content, span) }] : [])));
  }, [focusSpan, pending, cover, preview, layout, body]);

  const docked = narrow || coarse || !!reattach || panel.mode === 'explain' || panel.mode === 'done';
  useLayoutEffect(() => {
    const element = panelRef.current;
    const scroller = scrollRef.current;
    const content = contentRef.current;
    if (!element || !scroller || !content || panel.mode === 'closed') return;
    if (!docked) {
      const edges = passageRects(runs(), content, panel.span, true);
      const first = edges[0];
      const last = edges.at(-1);
      const height = element.offsetHeight;
      const width = element.offsetWidth;
      const room = content.clientWidth;
      let top = scroller.scrollTop + 8;
      let anchor = room / 2;
      if (first && last) {
        const above = first.top - height - 10;
        const fitsAbove = above >= scroller.scrollTop + 4;
        top = fitsAbove ? above : last.top + last.height + 10;
        anchor = fitsAbove ? first.left + first.width / 2 : last.left + last.width / 2;
      }
      element.style.top = `${Math.max(0, top)}px`;
      element.style.left = `${Math.min(Math.max(8, anchor - width / 2), Math.max(8, room - width - 8))}px`;
    }
    if (focusPanelRef.current) {
      focusPanelRef.current = false;
      element.querySelector<HTMLElement>('button:not(:disabled), textarea')?.focus({ preventScroll: true });
    }
  }, [panel, docked, layout, busy, failure]);

  async function run(key: string, span: ReaderSpan, work: () => Promise<void | string>, success: string, offerExplain = false) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(key);
    setFailure(null);
    const keyboard = panelRef.current?.contains(document.activeElement) ?? false;
    try {
      const message = await work();
      window.getSelection()?.removeAllRanges();
      show({ mode: 'done', action: key, span, text: message ?? success, offerExplain });
      if (keyboard) focusPanelRef.current = true;
    } catch (error) {
      const text = error instanceof TypeError && key === 'reattach'
        ? 'Connessione interrotta. Riprova per verificare il collegamento.'
        : error instanceof Error && error.message.trim() ? error.message : FAILED;
      setFailure({ text, retry: () => void run(key, span, work, success, offerExplain) });
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }

  const mark = (span: ReaderSpan, kind: NotebookMark['kind'], success: string, note?: string) =>
    run(kind, span, () => onChange({ action: 'mark', passage: passage(span), kind, ...(note === undefined ? {} : { note }) }), success, kind !== 'note');

  function startExplain(span: ReaderSpan) {
    window.getSelection()?.removeAllRanges();
    focusPanelRef.current = true;
    show({ mode: 'explain', span, draft: '', compare: false });
    window.requestAnimationFrame(() => { if (!inView(span)) reveal(span, true); });
  }

  function moveSentence(direction: 1 | -1, extend: boolean) {
    const root = textRef.current;
    const scroller = scrollRef.current;
    const selection = window.getSelection();
    if (!root || !scroller || !selection) return;
    const current = selection.rangeCount > 0 && !selection.isCollapsed ? selectionSpan(root, text, selection.getRangeAt(0)) : null;
    let next: ReaderSpan | null;
    if (current && extend) {
      const edge = adjacentSentence(text, blocks, direction === 1 ? current.end : current.end - 1, direction);
      next = edge && edge.end > current.start ? { start: current.start, end: edge.end } : null;
    } else if (current) {
      next = adjacentSentence(text, blocks, direction === 1 ? current.end : current.start, direction);
    } else {
      next = adjacentSentence(text, blocks, firstVisibleOffset(root, scroller), 1);
    }
    if (!next) {
      setAnnouncement(direction === 1 ? 'Fine del testo.' : 'Inizio del testo.');
      return;
    }
    const range = rangeFor(runs(), next);
    if (!range) return;
    selection.removeAllRanges();
    selection.addRange(range);
    if (!inView(next)) reveal(next, false);
    setAnnouncement(`Selezionato: ${quote(next)}. Invio per le azioni.`);
  }

  function textKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      revealRef.current = null;
      moveSentence(event.key === 'ArrowDown' ? 1 : -1, event.shiftKey);
      return;
    }
    if (event.target instanceof HTMLElement && event.target.hasAttribute('data-img') && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      event.target.click();
      return;
    }
    if (event.target !== event.currentTarget) return;
    if (event.key === 'Enter') {
      if ((panel.mode === 'selection' || panel.mode === 'closed') && !readSelection()) return;
      event.preventDefault();
      focusPanelRef.current = true;
      openerRef.current = textRef.current;
      setLayout((tick) => tick + 1);
      return;
    }
    if (event.key === 'Escape' && panel.mode !== 'closed') {
      event.preventDefault();
      event.stopPropagation();
      close(false);
    }
  }

  function markerItems(at: number) {
    const matches = (item: ReaderSpan) => markerOffset(text, blocks, item) === at;
    return {
      marks: ownMarks.filter((item) => matches(item) && (item.kind === 'note' || item.note.trim() !== '')),
      links: ownLinks.filter(matches),
    };
  }

  function markerSpan(at: number): ReaderSpan {
    const items = markerItems(at);
    return { start: Math.min(at - 1, ...items.marks.map((item) => item.start), ...items.links.map((item) => item.start)), end: at };
  }

  function textClick(event: MouseEvent<HTMLElement>) {
    const target = event.target instanceof Element ? event.target : null;
    const marker = target?.closest<HTMLElement>('[data-at]');
    if (marker) {
      const at = Number(marker.dataset.at);
      openerRef.current = marker;
      focusPanelRef.current = true;
      show({ mode: 'items', span: markerSpan(at), at });
      return;
    }
    const selection = window.getSelection();
    const picture = target?.closest<HTMLElement>('[data-img]');
    if (picture && selection && !hasDraft()) {
      const range = document.createRange();
      range.selectNode(picture);
      selection.removeAllRanges();
      selection.addRange(range);
      openerRef.current = picture;
      focusPanelRef.current = event.detail === 0;
      readSelection();
      return;
    }
    if (selection && !selection.isCollapsed) return;
    const run = target?.closest<HTMLElement>('[data-marked]');
    if (run) {
      openerRef.current = null;
      show({ mode: 'items', span: { start: Number(run.dataset.o), end: Number(run.dataset.e) }, at: null });
      return;
    }
    if (panel.mode === 'selection' || panel.mode === 'items' || panel.mode === 'done') show({ mode: 'closed' });
  }

  function markerHover(event: { target: EventTarget }, entering: boolean) {
    const marker = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-at]') : null;
    if (!marker) return;
    setPreview(entering ? markerSpan(Number(marker.dataset.at)) : null);
  }

  function panelKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const toolbar = event.target instanceof Element ? event.target.closest('[role="toolbar"]') : null;
    if (!toolbar || !['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
    const buttons = [...toolbar.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
    const index = buttons.indexOf(event.target as HTMLButtonElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
    event.preventDefault();
    buttons[next]?.focus();
  }

  function keepSelection(event: MouseEvent<HTMLDivElement>) {
    if (event.target instanceof Element && event.target.closest('button')) event.preventDefault();
  }

  function busyProps(key: string) {
    return { 'aria-busy': busy === key || undefined, 'data-testid': `notebook-reader-${key}` };
  }

  function itemsList(span: ReaderSpan, at: number | null): ReactNode {
    const items = at === null ? passageItems(ownMarks, ownLinks, span) : markerItems(at);
    if (items.marks.length === 0 && items.links.length === 0) return null;
    return (
      <ul className="nr-items" aria-label="Su questo passaggio">
        {items.marks.map((item) => {
          const itemSpan = { start: item.start, end: item.end };
          const note = item.note.trim();
          return (
            <li key={item.markId} className="nr-item" onMouseEnter={() => setPreview(itemSpan)} onMouseLeave={() => setPreview(null)}>
              <p className="nr-item-head"><span className="nr-kind" data-kind={item.kind}>{KIND_LABEL[item.kind]}</span><q>{quote(itemSpan)}</q></p>
              {note && <p className="nr-note-text">{item.note}</p>}
              <div className="nr-row">
                <button type="button" className="small ghost" data-testid="notebook-reader-edit-note"
                  onClick={() => {
                    focusPanelRef.current = true;
                    show(note ? { mode: 'editNote', span: itemSpan, markId: item.markId, draft: item.note } : { mode: 'note', span: itemSpan, draft: '' });
                  }}>
                  <Glyph name="note" />{note ? 'Modifica nota' : 'Aggiungi nota'}
                </button>
                <button type="button" className="small ghost danger" {...busyProps(`remove-${item.markId}`)}
                  onClick={() => {
                    if (note) { focusPanelRef.current = true; show({ mode: 'remove', span: itemSpan, markId: item.markId }); return; }
                    void run(`remove-${item.markId}`, itemSpan, () => onChange({ action: 'unmark', markId: item.markId }), REMOVED[item.kind]);
                  }}>
                  <Icon name="trash" />Rimuovi
                </button>
              </div>
            </li>
          );
        })}
        {items.links.map((link) => (
          <li key={link.linkId} className="nr-item" onMouseEnter={() => setPreview({ start: link.start, end: link.end })} onMouseLeave={() => setPreview(null)}>
            <p className="nr-item-head" id={`${id}-message-${link.linkId}`}>
              <span className="nr-kind" data-kind="message">{link.clipped ? 'Ritaglio dal Tutor' : link.author === 'tutor' ? 'Tutor' : 'Tu'} · messaggio {link.seq}</span>
              <span className="nr-message">{excerpt(link.message, 160)}</span>
            </p>
            <button type="button" className="small" data-testid="notebook-reader-open-message" aria-describedby={`${id}-message-${link.linkId}`}
              onClick={() => { close(false); onChat(link); }}>
              <Icon name="chat" />Apri nella conversazione
            </button>
          </li>
        ))}
      </ul>
    );
  }

  function noteField(fieldId: string, label: string, hint: string, value: string, onValue: (value: string) => void, testId: string) {
    return (
      <Field id={fieldId} label={label} hint={hint} count={value.length} max={NOTEBOOK_LIMITS.passage}>
        <textarea id={fieldId} value={value} maxLength={NOTEBOOK_LIMITS.passage} rows={3} aria-describedby={fieldHintIds(fieldId, { hint })}
          data-testid={testId} onChange={(event) => onValue(event.target.value)} />
      </Field>
    );
  }

  function panelBody(): ReactNode {
    switch (panel.mode) {
      case 'closed':
        return null;
      case 'selection': {
        const span = panel.span;
        if (reattach) {
          const { markId, version: expectedVersion } = reattach.mark;
          const before = text.slice(Math.max(0, span.start - 40), span.start).toWellFormed().split('\n\n').at(-1);
          const after = text.slice(span.end, span.end + 40).toWellFormed().trimStart().split('\n\n')[0];
          return <div className="nr-row nr-target">
            <p id={`${id}-target`}>Nuovo punto: {before?.replaceAll('\uFFFC', '[immagine]')}<strong>«{quote(span)}»</strong> {after?.replaceAll('\uFFFC', '[immagine]')}</p>
            {!failure && <button type="button" className="primary" aria-describedby={`${id}-target`} disabled={!!busy} {...busyProps('reattach')}
              onClick={() => void run('reattach', span, () => onChange({ action: 'reattach', markId, expectedVersion, passage: passage(span) }), 'Passaggio ricollegato.')}>
              Collega qui
            </button>}
          </div>;
        }
        const hasText = /\S/.test(text.slice(span.start, span.end).replaceAll('\uFFFC', ''));
        const image = !hasText && span.end === span.start + 1 ? images.get(span.start) : undefined;
        const question = image?.ocrEnd ? trimPassage(text, span.end, Math.min(image.ocrEnd, span.end + 1100)) ?? span : span;
        return <>
          <div role="toolbar" aria-label="Azioni sul passaggio selezionato" className="nr-actions">
            <button type="button" {...busyProps('highlight')} onClick={() => void mark(span, 'highlight', 'Passaggio evidenziato.')}><Glyph name="highlight" />Evidenzia</button>
            <button type="button" {...busyProps('underline')} onClick={() => void mark(span, 'underline', 'Passaggio sottolineato.')}><Glyph name="underline" />Sottolinea</button>
            <button type="button" data-testid="notebook-reader-annotate" onClick={() => { focusPanelRef.current = true; show({ mode: 'note', span, draft: '' }); }}><Glyph name="note" />Annota</button>
            {(hasText || image?.src) && <button type="button" {...busyProps('ask')} onClick={() => void run('ask', span, () => onAsk(passage(question), text.slice(question.start, question.end)), 'Passaggio inviato al Tutor.')}>
              <Icon name="chat" />Chiedi al Tutor
            </button>}
            <button type="button" {...busyProps('appunti')} onClick={() => void run('appunti', span, () => onChange({ action: 'append', markdown: quoteMarkdown(source, images, span) }), 'Passaggio aggiunto agli Appunti.')}>
              <Glyph name="appunti" />Salva in Appunti
            </button>
            {hasText && <button type="button" data-testid="notebook-reader-explain" onClick={() => startExplain(span)}><Glyph name="explain" />A parole tue</button>}
          </div>
          {itemsList(span, null)}
        </>;
      }
      case 'items':
        return itemsList(panel.span, panel.at) ?? <p className="nr-muted">Su questo passaggio non c’è più niente.</p>;
      case 'note':
      case 'editNote': {
        const current = panel;
        const note = current.draft.trim();
        const key = current.mode === 'note' ? 'note' : 'edit-note';
        return <form className="nr-form" onSubmit={(event) => {
          event.preventDefault();
          if (!note) return;
          if (current.mode === 'note') void mark(current.span, 'note', 'Nota salvata.', note);
          else void run(key, current.span, () => onChange({ action: 'editNote', markId: current.markId, note }), 'Nota aggiornata.');
        }}>
          <p className="nr-quote"><q>{quote(current.span)}</q></p>
          {noteField(`${id}-note`, 'Nota', 'Resta accanto al passaggio; il Tutor la può cercare.', current.draft, (draft) => setPanel({ ...current, draft }), 'notebook-reader-note-field')}
          <div className="nr-row">
            <button type="submit" className="small" disabled={!note} {...busyProps(key)}>Salva nota</button>
            <button type="button" className="small ghost" data-testid="notebook-reader-cancel" onClick={() => close(true)}>Annulla</button>
          </div>
        </form>;
      }
      case 'remove': {
        const current = panel;
        return <div className="confirm-box nr-confirm">
          <p>La nota su «{quote(current.span)}» sarà rimossa, con il suo testo.</p>
          <div className="nr-row">
            <button type="button" className="small danger solid" {...busyProps('remove')}
              onClick={() => void run('remove', current.span, () => onChange({ action: 'unmark', markId: current.markId }), REMOVED.note)}>Rimuovi la nota</button>
            <button type="button" className="small ghost" data-testid="notebook-reader-cancel" onClick={() => close(true)}>Annulla</button>
          </div>
        </div>;
      }
      case 'explain': {
        const current = panel;
        const explanation = current.draft.trim();
        if (!current.compare) {
          return <form className="nr-form" onSubmit={(event) => { event.preventDefault(); if (explanation) setPanel({ ...current, compare: true }); }}>
            <h3 className="nr-panel-title"><Glyph name="explain" />A parole tue</h3>
            <p className="nr-prompt">Il passaggio è coperto. Perché è così? Come si collega a ciò che sai già?</p>
            {noteField(`${id}-explain`, 'La tua spiegazione', 'Scrivi da una a tre frasi. Confronterai tu i due testi, senza voto.', current.draft, (draft) => setPanel({ ...current, draft }), 'notebook-reader-explanation-field')}
            <div className="nr-row">
              <button type="submit" className="small" disabled={!explanation} data-testid="notebook-reader-compare">Confronta con il testo</button>
              <button type="button" className="small ghost" data-testid="notebook-reader-cancel" onClick={() => close(true)}>Annulla</button>
            </div>
          </form>;
        }
        return <form className="nr-form" onSubmit={(event) => { event.preventDefault(); if (explanation) void mark(current.span, 'note', 'Spiegazione salvata come nota.', explanation); }}>
          <h3 className="nr-panel-title"><Glyph name="explain" />A parole tue</h3>
          <div className="nr-compare">
            <section aria-label="Il testo"><h4>Il testo</h4><blockquote className="nr-source">{passageText(text, images, current.span)}</blockquote></section>
            <section aria-label="La tua spiegazione">
              {noteField(`${id}-explain`, 'La tua spiegazione', 'Che cosa manca o è diverso? Correggi pure prima di salvare.', current.draft, (draft) => setPanel({ ...current, draft }), 'notebook-reader-explanation-field')}
            </section>
          </div>
          <div className="nr-row">
            <button type="submit" className="small" disabled={!explanation} {...busyProps('note')}>Salva come nota</button>
            <button type="button" className="small ghost" data-testid="notebook-reader-cancel" onClick={() => close(true)}>Chiudi senza salvare</button>
          </div>
        </form>;
      }
      case 'done': {
        const current = panel;
        return <div className="nr-row nr-done">
          <p role="status">{current.text}</p>
          {current.offerExplain && <button type="button" className="small ghost" data-testid="notebook-reader-explain-after" onClick={() => startExplain(current.span)}>
            <Glyph name="explain" />Spiegalo a parole tue
          </button>}
          <button type="button" className="icon-button" aria-label="Chiudi" data-testid="notebook-reader-close" onClick={() => close(true)}><Icon name="x" /></button>
        </div>;
      }
    }
  }

  const panelNode = panel.mode === 'closed' ? null : (
    <div ref={panelRef} className="nr-panel" data-mode={panel.mode} data-docked={docked || undefined} role="group"
      aria-label={panel.mode === 'explain' ? 'A parole tue' : panel.mode === 'items' ? 'Note e messaggi sul passaggio' : 'Passaggio'}
      onKeyDown={panelKeyDown} onMouseDown={keepSelection} data-testid="notebook-reader-panel">
      {panelBody()}
      {failure && <div className="nr-row nr-failure">
        <p role="alert">{failure.text}</p>
        <button type="button" className="small" data-testid="notebook-reader-retry" onClick={failure.retry}><Icon name="repeat" />Riprova</button>
      </div>}
    </div>
  );

  return (
    <div ref={rootRef} className="notebook-reader" data-narrow={narrow || undefined}>
      {reattach && <div className="nr-reattach" data-testid="notebook-reattach">
        <div className="nr-row">
          <strong id={`${id}-instruction`}>{/\S/.test(text) ? 'Seleziona il nuovo passaggio' : 'Aggiungi un passaggio agli Appunti per ricollegare il segno.'}</strong>
          <button type="button" className="ghost" disabled={!!busy} data-testid="notebook-cancel-reattach" onClick={reattach.cancel}>Annulla</button>
        </div>
        <p>{KIND_LABEL[reattach.mark.kind]} su <q>{reattach.mark.quote.replaceAll('\uFFFC', '[immagine]')}</q>{reattach.mark.note && <> · {reattach.mark.note}</>}</p>
      </div>}
      <div ref={scrollRef} className="nr-scroll" onWheel={() => { revealRef.current = null; }} onTouchStart={() => { revealRef.current = null; }}
        onKeyDown={(event) => { if (event.key !== 'Enter') revealRef.current = null; }}>
        <div ref={contentRef} className="nr-content">
          <article ref={textRef} className="nr-text" tabIndex={0} aria-label={`Testo di «${source.title}»`}
            aria-describedby={reattach ? `${id}-instruction ${id}-keys` : `${id}-keys`}
            data-testid="notebook-reader-text" onKeyDown={textKeyDown} onClick={textClick}
            onPointerDown={(event) => { if (event.pointerType !== 'touch') pointerRef.current = true; revealRef.current = null; }}
            onMouseOver={(event) => markerHover(event, true)} onMouseOut={(event) => markerHover(event, false)}
            onFocus={(event) => markerHover(event, true)} onBlur={(event) => markerHover(event, false)}>
            {blocks.length > 0 ? body : <p className="nr-empty">Questo documento non contiene testo da leggere.</p>}
          </article>
          <div className="nr-overlays" aria-hidden="true">
            {overlays.map((overlay) => overlay.rects.map((rect, index) => (
              <span key={`${overlay.kind}-${overlay.kind === 'focus' ? flash : 0}-${index}`} className="nr-overlay" data-kind={overlay.kind}
                style={{ top: rect.top, left: rect.left, width: rect.width, height: rect.height }}>
                {overlay.kind === 'cover' && index === 0 ? 'Nascosto' : null}
              </span>
            )))}
          </div>
          {!docked && panelNode}
        </div>
      </div>
      <div className="nr-dock">
        {docked && panelNode}
        {banner && <div className="nr-row nr-banner">
          <p role="alert">{banner}</p>
          <button type="button" className="icon-button" aria-label="Chiudi l’avviso" data-testid="notebook-reader-banner-close" onClick={() => setBanner(null)}><Icon name="x" /></button>
        </div>}
        <p className="nr-keys" id={`${id}-keys`}>Alt+↓ e Alt+↑ selezionano una frase, con Maiusc la estendono; Invio apre le azioni; Esc le chiude.</p>
      </div>
      <p className="visually-hidden" role="status">{announcement}</p>
    </div>
  );
}
