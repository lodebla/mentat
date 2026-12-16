// In-page half of the opt-in layout audit (see audited-test.ts). `installLayoutAuditChecker` is serialized by
// `addInitScript`, so it must stay self-contained: no imports, no references to module scope.

export interface LayoutAuditRect { x: number; y: number; width: number; height: number }

/** One layout finding as the page reports it; rects are in viewport coordinates, `scroll` is the page scroll at that time. */
export interface LayoutAuditFinding {
  rule: 'wrapped-control' | 'misaligned-row' | 'clipped-text' | 'page-overflow' | 'overlap';
  key: string;
  path: string;
  text: string;
  rect: LayoutAuditRect;
  highlights: LayoutAuditRect[];
  scroll: { x: number; y: number };
  urlPath: string;
  viewport: { width: number; height: number };
  details: Record<string, unknown>;
}

/** Cost of the checks in one page: how much the audit slows the run. */
export interface LayoutAuditStats { runs: number; totalMs: number; maxMs: number }

declare global {
  interface Window { __mentatLayoutAudit?: { flush(): Promise<LayoutAuditStats>; current(key: string): boolean } }
}

export function installLayoutAuditChecker(bindingName: string): void {
  type Finding = LayoutAuditFinding;
  type Rect = LayoutAuditRect;
  const host = window as unknown as Record<string, unknown>;
  if (window.__mentatLayoutAudit) return;

  const OVERLAY = 'data-mentat-layout-audit';
  // Tests rarely leave a state on screen for long: a change is checked 150 ms after it, however many follow it.
  const CHECK_DELAY_MS = 150;
  const CONTROL = [
    'button', '[role="button"]', '[role="tab"]', '[role="menuitem"]', '[role="menuitemradio"]', '[role="menuitemcheckbox"]', 'summary',
    'a[class*="button"]', 'a[class*="btn"]', 'label[class*="button"]', 'label:has(> input.switch)',
    '.badge', '.tab-badge', '.node-tag', '[class*="chip"]:not([class*="chips"])',
  ].join(', ');
  const ALIGNABLE = 'button, [role="button"], a[class*="button"], a[class*="btn"], label[class*="button"], select, input';
  const INTERACTIVE = [
    'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary', 'label[class*="button"]',
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]', '[role="checkbox"]', '[role="switch"]', '[tabindex]:not([tabindex="-1"])',
  ].join(', ');
  const NON_TEXT_INPUTS = ['checkbox', 'radio', 'range', 'file', 'color', 'hidden', 'image'];

  const reported = new Set<string>();
  let checkTimer: number | undefined;
  let queue: Promise<void> = Promise.resolve();
  let canvas: CanvasRenderingContext2D | null = null;
  const stats: LayoutAuditStats = { runs: 0, totalMs: 0, maxMs: 0 };

  // Per-pass caches: layout does not change inside one synchronous pass, except where a probe restores it at once.
  let styles = new Map<Element, CSSStyleDeclaration>();
  let visibility = new Map<Element, boolean>();
  const style = (element: Element): CSSStyleDeclaration => {
    let value = styles.get(element);
    if (!value) { value = getComputedStyle(element); styles.set(element, value); }
    return value;
  };
  const rectOf = (rect: DOMRect): Rect => ({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });
  const intersects = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
  const isOverlay = (node: Node | null) => !!node && (node.nodeType === 1 ? (node as Element).closest(`[${OVERLAY}]`) !== null : !!node.parentElement?.closest(`[${OVERLAY}]`));

  function topModal(): Element | null {
    const modals = document.querySelectorAll('dialog:modal');
    return modals.length ? modals[modals.length - 1]! : null;
  }

  /**
   * Visible to a user: rendered, not transparent, not inert, not visually hidden, not clipped away, not off-screen, not behind a modal;
   * unless `rendered`, also not aria-hidden (text drawn inside a control, such as an aria-hidden icon glyph, counts as rendered).
   */
  function visible(element: Element, modal: Element | null, rendered = false): boolean {
    if (!rendered && element.closest('[aria-hidden="true"]')) return false;
    const cached = visibility.get(element);
    if (cached !== undefined) return cached;
    let result = true;
    const rect = element.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) result = false;
    else if (style(element).clipPath === 'inset(50%)' || style(element).clip === 'rect(0px, 0px, 0px, 0px)') result = false;
    else if (element.closest(`[inert], [${OVERLAY}]`)) result = false;
    else if (modal && !modal.contains(element) && !element.closest(':popover-open')) result = false;
    else if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) result = false;
    else if (rect.right + scrollX <= 0 || rect.bottom + scrollY <= 0) result = false;
    else {
      for (let ancestor = element.parentElement; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
        const ancestorStyle = style(ancestor);
        const clips = ancestorStyle.overflowX !== 'visible' || ancestorStyle.overflowY !== 'visible' || ancestorStyle.clipPath !== 'none';
        if (!clips) continue;
        const box = ancestor.getBoundingClientRect();
        if (box.width < 2 || box.height < 2 || !intersects(rect, box)) { result = false; break; }
      }
    }
    visibility.set(element, result);
    return result;
  }

  /** Text of `::before`/`::after` that a user reads (quoted strings only: counters, attr() and icons drawn with borders are skipped). */
  function pseudoText(element: Element): string {
    let text = '';
    for (const pseudo of ['::before', '::after']) {
      const content = getComputedStyle(element, pseudo).content;
      if (!content || content === 'none' || content === 'normal') continue;
      for (const match of content.matchAll(/"((?:[^"\\]|\\.)*)"/g)) text += ` ${match[1]!.replace(/\\(.)/g, '$1')}`;
    }
    return clean(text);
  }

  function visibleTextNodes(element: Element, modal: Element | null): Text[] {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement;
      if (!node.nodeValue?.trim() || !parent || !visible(parent, modal, true)) continue;
      nodes.push(node as Text);
    }
    return nodes;
  }

  function labelOf(element: Element): string {
    const own = clean(element.getAttribute('aria-label') ?? '') || clean((element as HTMLElement).innerText ?? element.textContent ?? '');
    return (own || clean(element.getAttribute('title') ?? '') || pseudoText(element)).slice(0, 80);
  }

  /** Number of distinct lines the visible text nodes of `element` occupy. */
  function textLines(nodes: Text[]): number {
    const centers: number[] = [];
    const range = document.createRange();
    for (const node of nodes) {
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.width > 0.5) centers.push(rect.top + rect.height / 2);
    }
    centers.sort((a, b) => a - b);
    let lines = 0;
    let last = -Infinity;
    for (const center of centers) { if (center - last > 4) lines += 1; last = center; }
    return lines;
  }

  /** Applies `declarations` inline, measures whether the content now overflows or the box grows, restores the attribute exactly. */
  function overflowsWith(element: HTMLElement, declarations: Record<string, string>): boolean {
    const before = element.getBoundingClientRect();
    const original = element.getAttribute('style');
    for (const [property, value] of Object.entries(declarations)) element.style.setProperty(property, value, 'important');
    const after = element.getBoundingClientRect();
    const overflows = element.scrollWidth > element.clientWidth + 1 || after.width > before.width + 1 || after.height < before.height - 1;
    if (original === null) element.removeAttribute('style'); else element.setAttribute('style', original);
    return overflows;
  }

  function pathOf(element: Element): string {
    const parts: string[] = [];
    for (let node: Element | null = element; node && node !== document.body && node !== document.documentElement && parts.length < 6; node = node.parentElement) {
      const testId = node.getAttribute('data-testid');
      if (testId) {
        const stable = testId.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '*').replace(/[0-9a-z]*\d[0-9a-z]{5,}/gi, '*');
        parts.unshift(`${node.localName}[data-testid="${stable}"]`);
        break;
      }
      const classes = [...node.classList].filter((name) => !/\d{3,}/.test(name)).slice(0, 3);
      const role = node.getAttribute('role');
      parts.unshift(node.localName + (classes.length ? `.${classes.join('.')}` : '') + (role && !classes.length ? `[role="${role}"]` : ''));
    }
    return parts.join(' > ');
  }

  // The element and box of each finding, so the fixture can tell whether its screenshot still shows it.
  const subjects = new Map<string, { element: Element; rect: Rect }>();
  function finding(rule: Finding['rule'], element: Element, text: string, highlights: DOMRect[], details: Record<string, unknown>): Finding {
    const path = pathOf(element);
    const label = text.slice(0, 80);
    const key = `${rule}|${path}|${label}`;
    const rect = rectOf(element.getBoundingClientRect());
    if (!reported.has(key)) subjects.set(key, { element, rect });
    return {
      rule, key, path, text: label, rect, highlights: highlights.map(rectOf),
      scroll: { x: Math.round(scrollX), y: Math.round(scrollY) }, urlPath: location.pathname,
      viewport: { width: document.documentElement.clientWidth, height: innerHeight }, details,
    };
  }
  /** Whether the element of a finding is still on screen where it was found: false means its screenshot came too late. */
  function current(key: string): boolean {
    const subject = subjects.get(key);
    if (!subject?.element.isConnected || !subject.element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const now = subject.element.getBoundingClientRect();
    return Math.abs(now.x - subject.rect.x) <= 2 && Math.abs(now.y - subject.rect.y) <= 2 && Math.abs(now.width - subject.rect.width) <= 2 && Math.abs(now.height - subject.rect.height) <= 2;
  }

  // wrapped-control: a short label that does not fit on one line, and a word broken in the middle in any control label.
  function wrappedControls(modal: Element | null, out: Finding[]) {
    for (const element of document.querySelectorAll<HTMLElement>(CONTROL)) {
      if (!visible(element, modal)) continue;
      const nodes = visibleTextNodes(element, modal);
      const pseudo = pseudoText(element);
      const label = clean(`${nodes.map((node) => node.nodeValue).join(' ')} ${pseudo}`);
      if (!label) continue;
      const short = label.length <= 32 && label.split(' ').length <= 4;
      const lines = textLines(nodes);
      const wrapped = lines > 1 || (pseudo !== '' && short && overflowsWith(element, { 'white-space': 'nowrap' }));
      if (!wrapped) continue;
      const brokenWord = overflowsWith(element, { 'overflow-wrap': 'normal', 'word-break': 'normal' });
      // A long label whose longest token (a commit hash, a path, a URL) is longer than 24 characters has to break somewhere on a phone.
      const unbreakable = Math.max(...label.split(' ').map((token) => token.length)) > 24;
      if (!short && (!brokenWord || unbreakable)) continue;
      out.push(finding('wrapped-control', element, label, [element.getBoundingClientRect()], { lines: Math.max(lines, 2), brokenWord, pseudoText: pseudo || undefined }));
    }
  }

  // misaligned-row: single-line controls side by side whose centres differ; a button far from the first text line of the field beside it.
  interface RowItem { element: Element; rect: DOMRect; kind: 'control' | 'field' }
  function rowItem(item: Element, modal: Element | null): RowItem | null {
    if (!visible(item, modal)) return null;
    if (item instanceof HTMLTextAreaElement) return { element: item, rect: item.getBoundingClientRect(), kind: 'field' };
    if (item.matches(ALIGNABLE)) return singleLine(item, modal) ? { element: item, rect: item.getBoundingClientRect(), kind: 'control' } : null;
    // A wrapper that only holds controls on one line (an attach label in a div, the send button in an actions group).
    const controls = [...item.querySelectorAll(ALIGNABLE)].filter((control) => visible(control, modal));
    if (controls.length === 0 || !controls.every((control) => singleLine(control, modal))) return null;
    const outside = visibleTextNodes(item, modal).some((node) => !controls.some((control) => control.contains(node)));
    if (outside) return null;
    const rects = controls.map((control) => control.getBoundingClientRect());
    const top = Math.min(...rects.map((rect) => rect.top));
    const bottom = Math.max(...rects.map((rect) => rect.bottom));
    if (rects.some((rect) => rect.bottom - rect.top < (bottom - top) / 2 && (rect.top > (top + bottom) / 2 || rect.bottom < (top + bottom) / 2))) return null;
    const union = new DOMRect(Math.min(...rects.map((rect) => rect.left)), top, Math.max(...rects.map((rect) => rect.right)) - Math.min(...rects.map((rect) => rect.left)), bottom - top);
    return { element: controls.length === 1 ? controls[0]! : item, rect: union, kind: 'control' };
  }
  function singleLine(control: Element, modal: Element | null): boolean {
    if (control instanceof HTMLInputElement && NON_TEXT_INPUTS.includes(control.type)) return false;
    const rect = control.getBoundingClientRect();
    return rect.height <= 56 && textLines(visibleTextNodes(control, modal)) <= 1;
  }
  function lineHeight(element: Element): number {
    const computed = style(element);
    const value = parseFloat(computed.lineHeight);
    return Number.isFinite(value) ? value : parseFloat(computed.fontSize) * 1.2;
  }
  /** Centre of the first text line of a textarea that is empty or holds one line; null when it holds more. */
  function firstLineCenter(field: HTMLTextAreaElement): number | null {
    const computed = style(field);
    const rect = field.getBoundingClientRect();
    const contentWidth = field.clientWidth - parseFloat(computed.paddingLeft) - parseFloat(computed.paddingRight);
    if (field.value.includes('\n')) return null;
    if (field.value) {
      canvas ??= document.createElement('canvas').getContext('2d');
      if (!canvas) return null;
      canvas.font = computed.font;
      if (canvas.measureText(field.value).width > contentWidth) return null;
    }
    return rect.top + field.clientTop + parseFloat(computed.paddingTop) + lineHeight(field) / 2;
  }
  function misalignedRows(modal: Element | null, out: Finding[]) {
    const containers = new Set<Element>();
    for (const control of document.querySelectorAll(`${ALIGNABLE}, textarea`)) {
      let node: Element | null = control;
      for (let depth = 0; node && depth < 3; depth += 1, node = node.parentElement) {
        const parent = node.parentElement;
        if (!parent) break;
        const computed = style(parent);
        if ((computed.display.endsWith('flex') && computed.flexDirection.startsWith('row')) || computed.display.endsWith('grid')) containers.add(parent);
      }
    }
    for (const container of containers) {
      if (!visible(container, modal)) continue;
      const items = [...container.children].map((child) => rowItem(child, modal)).filter((item): item is RowItem => item !== null);
      if (items.length < 2) continue;
      // Rows: items side by side whose vertical extents overlap by at least half the smaller one.
      const rows: RowItem[][] = [];
      for (const item of items) {
        const row = rows.find((candidate) => candidate.every((other) => {
          const overlap = Math.min(other.rect.bottom, item.rect.bottom) - Math.max(other.rect.top, item.rect.top);
          const sideBySide = Math.min(other.rect.right, item.rect.right) - Math.max(other.rect.left, item.rect.left) <= 1;
          return sideBySide && overlap >= Math.min(other.rect.height, item.rect.height) / 2;
        }));
        if (row) row.push(item); else rows.push([item]);
      }
      for (const row of rows) {
        const controls = row.filter((item) => item.kind === 'control');
        const centers = controls.map((item) => item.rect.top + item.rect.height / 2);
        const spread = centers.length > 1 ? Math.max(...centers) - Math.min(...centers) : 0;
        const fields = row.filter((item) => item.kind === 'field');
        const fieldGaps: { field: string; button: string; offset: number }[] = [];
        for (const field of fields) {
          const line = firstLineCenter(field.element as HTMLTextAreaElement);
          if (line === null) continue;
          for (const control of controls) {
            const offset = control.rect.top + control.rect.height / 2 - line;
            if (Math.abs(offset) > 6) fieldGaps.push({ field: labelOf(field.element) || (field.element as HTMLTextAreaElement).placeholder, button: labelOf(control.element), offset: Math.round(offset) });
          }
        }
        if (spread <= 3 && fieldGaps.length === 0) continue;
        const text = row.map((item) => item.kind === 'field' ? `[${(item.element as HTMLTextAreaElement).placeholder || 'campo'}]` : labelOf(item.element)).join(' | ');
        out.push(finding('misaligned-row', container, text, [container.getBoundingClientRect(), ...row.map((item) => item.rect)], {
          centerSpread: Math.round(spread * 10) / 10,
          centers: controls.map((item) => ({ label: labelOf(item.element), center: Math.round(item.rect.top + item.rect.height / 2), height: Math.round(item.rect.height) })),
          fieldFirstLine: fieldGaps.length ? fieldGaps : undefined,
          alignItems: style(container).alignItems,
        }));
      }
    }
  }

  // clipped-text: text cut by overflow hidden/clip without an ellipsis or a line clamp.
  function clippedText(modal: Element | null, out: Finding[]) {
    const range = document.createRange();
    for (const element of document.body.querySelectorAll('*')) {
      if (element instanceof SVGElement || element.matches('input, textarea, select, img, video, canvas, iframe')) continue;
      const computed = style(element);
      const clipX = (computed.overflowX === 'hidden' || computed.overflowX === 'clip') && computed.textOverflow !== 'ellipsis';
      const clipY = (computed.overflowY === 'hidden' || computed.overflowY === 'clip') && computed.webkitLineClamp === 'none';
      if (!clipX && !clipY) continue;
      if (element.scrollWidth <= element.clientWidth + 1 && element.scrollHeight <= element.clientHeight + 1) continue;
      if (!visible(element, modal)) continue;
      const box = element.getBoundingClientRect();
      const left = box.left + element.clientLeft;
      const top = box.top + element.clientTop;
      const right = left + element.clientWidth;
      const bottom = top + element.clientHeight;
      let cut = '';
      let excess = 0;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const parent = node.parentElement;
        if (!node.nodeValue?.trim() || !parent) continue;
        // Text inside a nested clipping or scrolling box is judged there.
        let nested = false;
        for (let ancestor: Element | null = parent; ancestor && ancestor !== element; ancestor = ancestor.parentElement) {
          const ancestorStyle = style(ancestor);
          if (ancestorStyle.overflowX !== 'visible' || ancestorStyle.overflowY !== 'visible') { nested = true; break; }
        }
        if (nested || parent.closest(`[aria-hidden="true"], [${OVERLAY}]`) || !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          if (rect.width < 0.5) continue;
          const beyond = Math.max(clipX ? rect.right - right : 0, clipX ? left - rect.left : 0, clipY ? rect.bottom - bottom : 0, clipY ? top - rect.top : 0);
          const tolerance = clipY && (rect.bottom - bottom > 2 || top - rect.top > 2) ? 3 : 2;
          if (beyond > tolerance && beyond > excess) { excess = beyond; cut = node.nodeValue; }
        }
      }
      if (!cut) continue;
      out.push(finding('clipped-text', element, clean(cut), [box], {
        excessPx: Math.round(excess), overflowX: computed.overflowX, overflowY: computed.overflowY,
        scroll: { width: element.scrollWidth, height: element.scrollHeight }, client: { width: element.clientWidth, height: element.clientHeight },
      }));
    }
  }

  // page-overflow: the document is wider than the viewport.
  function pageOverflow(modal: Element | null, out: Finding[]) {
    const root = document.documentElement;
    const width = root.clientWidth;
    if (root.scrollWidth <= width + 1) return;
    if (['hidden', 'clip'].includes(style(root).overflowX) || ['hidden', 'clip'].includes(style(document.body).overflowX)) return;
    const culprits: Element[] = [];
    for (const element of document.body.querySelectorAll('*')) {
      if (culprits.some((culprit) => culprit.contains(element))) continue;
      const rect = element.getBoundingClientRect();
      if (rect.right + scrollX <= width + 1 && rect.left + scrollX >= -1) continue;
      if (!visible(element, modal)) continue;
      let clipped = false;
      for (let ancestor = element.parentElement; ancestor && ancestor !== document.body; ancestor = ancestor.parentElement) if (style(ancestor).overflowX !== 'visible') { clipped = true; break; }
      if (!clipped) culprits.push(element);
    }
    const first = culprits[0] ?? document.body;
    out.push(finding('page-overflow', first, labelOf(first), culprits.slice(0, 5).map((culprit) => culprit.getBoundingClientRect()), {
      documentWidth: root.scrollWidth, viewportWidth: width, culprits: culprits.slice(0, 5).map((culprit) => ({ path: pathOf(culprit), right: Math.round(culprit.getBoundingClientRect().right + scrollX) })),
    }));
  }

  // overlap: two visible interactive elements, neither inside the other, whose boxes overlap.
  function scrollParent(element: Element): Element | null {
    for (let ancestor = element.parentElement; ancestor; ancestor = ancestor.parentElement) {
      const computed = style(ancestor);
      if (/(auto|scroll)/.test(computed.overflowX + computed.overflowY)) return ancestor;
    }
    return null;
  }
  function pinnedAncestor(element: Element): Element | null {
    for (let node: Element | null = element; node; node = node.parentElement) if (['fixed', 'sticky'].includes(style(node).position)) return node;
    return null;
  }
  function overlaps(modal: Element | null, out: Finding[]) {
    const elements = [...document.querySelectorAll(INTERACTIVE)].filter((element) => visible(element, modal)).map((element) => ({ element, rect: element.getBoundingClientRect() }));
    elements.sort((a, b) => a.rect.left - b.rect.left);
    for (let i = 0; i < elements.length; i += 1) {
      const a = elements[i]!;
      for (let j = i + 1; j < elements.length && elements[j]!.rect.left < a.rect.right; j += 1) {
        const b = elements[j]!;
        if (a.element.contains(b.element) || b.element.contains(a.element)) continue;
        if ((a.element as HTMLLabelElement).control === b.element || (b.element as HTMLLabelElement).control === a.element) continue;
        const width = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
        const height = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
        if (width <= 3 || height <= 3) continue;
        if (scrollParent(a.element) !== scrollParent(b.element) || pinnedAncestor(a.element) !== pinnedAncestor(b.element)) continue;
        const x = Math.max(a.rect.left, b.rect.left) + width / 2;
        const y = Math.max(a.rect.top, b.rect.top) + height / 2;
        const hit = document.elementFromPoint(x, y);
        if (hit && !a.element.contains(hit) && !b.element.contains(hit)) continue;
        const [first, second] = pathOf(a.element) <= pathOf(b.element) ? [a, b] : [b, a];
        out.push(finding('overlap', first.element, `${labelOf(first.element)} ↔ ${labelOf(second.element)}`, [first.rect, second.rect], {
          other: pathOf(second.element), overlapPx: { width: Math.round(width), height: Math.round(height) },
        }));
      }
    }
  }

  function check(): Finding[] {
    styles = new Map();
    visibility = new Map();
    if (!document.body) return [];
    const modal = topModal();
    const out: Finding[] = [];
    wrappedControls(modal, out);
    misalignedRows(modal, out);
    clippedText(modal, out);
    pageOverflow(modal, out);
    overlaps(modal, out);
    return out;
  }

  /** Finite animations and transitions still running: the layout is not settled yet. */
  function settling(): boolean {
    return document.getAnimations().some((animation) => animation.playState === 'running' && Number.isFinite(animation.effect?.getComputedTiming().endTime ?? Infinity));
  }

  async function report(found: Finding) {
    const overlays = found.highlights.map((rect, index) => {
      const overlay = document.createElement('div');
      overlay.setAttribute(OVERLAY, '');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.style.cssText = `position:fixed;left:${rect.x - 2}px;top:${rect.y - 2}px;width:${rect.width + 4}px;height:${rect.height + 4}px;`
        + `outline:2px ${index === 0 ? 'solid' : 'dashed'} #ff00d4;pointer-events:none;z-index:2147483647;box-sizing:border-box;`;
      (document.querySelector('dialog:modal') ?? document.body).append(overlay);
      return overlay;
    });
    try {
      const send = host[bindingName] as ((payload: Finding) => Promise<void>) | undefined;
      if (send) await send(found);
    } catch {
      // The page is closing or navigating: the finding is lost with it.
    } finally {
      for (const overlay of overlays) overlay.remove();
    }
  }

  /** Checks the page and queues the new findings; a scheduled run waits while finite animations are still moving the layout. */
  function run(force = false) {
    clearTimeout(checkTimer);
    checkTimer = undefined;
    if (!force && settling()) { schedule(); return queue.then(() => stats); }
    let found: Finding[] = [];
    const start = performance.now();
    try { found = check(); } catch (error) { console.warn('[layout-audit] check failed', error); }
    const elapsed = performance.now() - start;
    stats.runs += 1;
    stats.totalMs += elapsed;
    stats.maxMs = Math.max(stats.maxMs, elapsed);
    // Drops the records of the probes that check() applied and restored.
    observer.takeRecords();
    for (const item of found) {
      if (reported.has(item.key)) continue;
      reported.add(item.key);
      queue = queue.then(() => report(item));
    }
    return queue.then(() => stats);
  }

  function schedule() {
    checkTimer ??= window.setTimeout(run, CHECK_DELAY_MS);
  }

  const observer = new MutationObserver((records) => {
    if (records.every((record) => isOverlay(record.target) || (record.type === 'childList' && [...record.addedNodes, ...record.removedNodes].every(isOverlay)))) return;
    schedule();
  });
  observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  const resize = new ResizeObserver(schedule);
  const observeRoot = () => { if (document.documentElement) resize.observe(document.documentElement); };
  observeRoot();
  addEventListener('DOMContentLoaded', () => { observeRoot(); schedule(); });
  addEventListener('load', schedule);
  addEventListener('resize', schedule);
  addEventListener('transitionend', schedule, true);
  addEventListener('animationend', schedule, true);
  // :hover and :focus-within restyle without a mutation.
  addEventListener('focusin', schedule, true);
  addEventListener('pointerover', schedule, true);
  void document.fonts?.ready.then(schedule);

  // The fixture calls flush() before the context closes: it checks now and waits for the reports.
  window.__mentatLayoutAudit = { flush: () => run(true), current };
}
