import type { QuickJSContext, QuickJSHandle, QuickJSWASMModule, VmCallResult } from 'quickjs-emscripten-core';
import { boundedQuickJS } from './bounded-quickjs';
import { checkAttribute, checkCss, createAllowed, parseLab, restoreControls, SVG_NS } from './lab-dom';
import { GUEST_PRELUDE } from './lab-guest';

import { MAX_LAB_VALUES, validName, validValue, type LabValue as Value } from './lab-state';

const HEAP_BYTES = 24 * 1024 * 1024;
const STACK_BYTES = 512 * 1024;
const SCRIPT_MS = 1000;
const EVENT_MS = 200;
const FRAME_MS = 32;
const CALLBACK_BURST_MS = 120;
const CALLBACK_SHARE = 0.25;
const OPS_PER_ENTRY = 20_000;
const MAX_ELEMENTS = 10_000;
const MAX_LISTENERS = 500;
const MAX_TIMERS = 64;
const MAX_TEXT = 10_000;
const EVENTS = new Set(['click', 'input', 'change', 'keydown', 'keyup', 'pointerdown', 'pointermove', 'pointerup', 'mousedown', 'mousemove', 'mouseup']);
const ENUMS: Readonly<Record<string, readonly string[]>> = {
  textAlign: ['start', 'end', 'left', 'right', 'center'],
  textBaseline: ['top', 'hanging', 'middle', 'alphabetic', 'ideographic', 'bottom'],
  lineCap: ['butt', 'round', 'square'],
  lineJoin: ['round', 'bevel', 'miter'],
};

let quickjs: Promise<QuickJSWASMModule> | undefined;

function refuse(message: string): never { throw new Error(message); }

function finite(value: Value | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) refuse('Numero non valido');
  return value;
}

function text(value: Value | undefined, max: number): string {
  const result = typeof value === 'number' || typeof value === 'boolean' ? String(value) : value;
  if (typeof result !== 'string' || result.length > max) refuse('Testo non valido o troppo lungo');
  return result;
}

/** Explicit Canvas 2D drawing: each method by name with checked primitive arguments, nothing else. */
function draw(context: CanvasRenderingContext2D, name: string, a: readonly (Value | undefined)[]): Value | undefined {
  const n = (index: number): number => finite(a[index]);
  const rule = (): CanvasFillRule | undefined => a[0] === undefined ? undefined : a[0] === 'evenodd' || a[0] === 'nonzero' ? a[0] : refuse('Regola di riempimento non valida');
  switch (name) {
    case 'fillRect': context.fillRect(n(0), n(1), n(2), n(3)); return;
    case 'strokeRect': context.strokeRect(n(0), n(1), n(2), n(3)); return;
    case 'clearRect': context.clearRect(n(0), n(1), n(2), n(3)); return;
    case 'rect': context.rect(n(0), n(1), n(2), n(3)); return;
    case 'beginPath': context.beginPath(); return;
    case 'closePath': context.closePath(); return;
    case 'moveTo': context.moveTo(n(0), n(1)); return;
    case 'lineTo': context.lineTo(n(0), n(1)); return;
    case 'arc': context.arc(n(0), n(1), Math.abs(n(2)), n(3), n(4), a[5] === true); return;
    case 'arcTo': context.arcTo(n(0), n(1), n(2), n(3), Math.abs(n(4))); return;
    case 'ellipse': context.ellipse(n(0), n(1), Math.abs(n(2)), Math.abs(n(3)), n(4), n(5), n(6), a[7] === true); return;
    case 'quadraticCurveTo': context.quadraticCurveTo(n(0), n(1), n(2), n(3)); return;
    case 'bezierCurveTo': context.bezierCurveTo(n(0), n(1), n(2), n(3), n(4), n(5)); return;
    case 'fill': context.fill(rule()); return;
    case 'stroke': context.stroke(); return;
    case 'clip': context.clip(rule()); return;
    case 'fillText': context.fillText(text(a[0], 500), n(1), n(2), a[3] === undefined ? undefined : n(3)); return;
    case 'strokeText': context.strokeText(text(a[0], 500), n(1), n(2), a[3] === undefined ? undefined : n(3)); return;
    case 'measureText': return context.measureText(text(a[0], 500)).width;
    case 'save': context.save(); return;
    case 'restore': context.restore(); return;
    case 'translate': context.translate(n(0), n(1)); return;
    case 'rotate': context.rotate(n(0)); return;
    case 'scale': context.scale(n(0), n(1)); return;
    case 'setTransform': context.setTransform(n(0), n(1), n(2), n(3), n(4), n(5)); return;
    case 'resetTransform': context.resetTransform(); return;
    case 'setLineDash': {
      const segments = text(a[0], 200).split(',').filter((part) => part !== '').map(Number);
      if (segments.length > 16 || !segments.every((segment) => Number.isFinite(segment) && segment >= 0)) refuse('Tratteggio non valido');
      context.setLineDash(segments); return;
    }
    default: return refuse(`Operazione canvas non supportata: ${name.slice(0, 40)}`);
  }
}

function paint(context: CanvasRenderingContext2D, name: string, value: Value | undefined): void {
  switch (name) {
    case 'fillStyle': case 'strokeStyle': {
      const color = text(value, 64);
      if (!/^[#\w\s(),.%+-]{1,64}$/.test(color) || /url/i.test(color)) refuse('Colore non valido');
      if (name === 'fillStyle') context.fillStyle = color; else context.strokeStyle = color;
      return;
    }
    case 'lineWidth': context.lineWidth = finite(value); return;
    case 'globalAlpha': context.globalAlpha = finite(value); return;
    case 'lineDashOffset': context.lineDashOffset = finite(value); return;
    case 'font': {
      const font = text(value, 100);
      if (!/^[\w\s,.'"%/-]{1,100}$/.test(font)) refuse('Carattere non valido');
      context.font = font; return;
    }
    case 'textAlign': case 'textBaseline': case 'lineCap': case 'lineJoin': {
      const choice = text(value, 20);
      if (!ENUMS[name]!.includes(choice)) refuse(`Valore non valido per ${name}`);
      if (name === 'textAlign') context.textAlign = choice as CanvasTextAlign;
      else if (name === 'textBaseline') context.textBaseline = choice as CanvasTextBaseline;
      else if (name === 'lineCap') context.lineCap = choice as CanvasLineCap;
      else context.lineJoin = choice as CanvasLineJoin;
      return;
    }
    default: refuse(`Proprietà canvas non supportata: ${name.slice(0, 40)}`);
  }
}

/** What a native control reports when the learner changes it: by id (radio: by group name), only for real control events. */
function controlReport(event: Event): [string, Value] | null {
  const target = event.target as Element | null;
  if (!target || target.nodeType !== 1) return null;
  const tag = target.localName;
  const id = target.getAttribute('id');
  const group = target.getAttribute('name');
  if (tag === 'input') {
    const input = target as HTMLInputElement;
    const type = input.type;
    if (type === 'radio') return event.type === 'change' && input.checked ? [group ?? id ?? '', group ? input.value : true] : null;
    const name = id ?? group ?? '';
    if (type === 'checkbox') return event.type === 'change' ? [name, input.checked] : null;
    if (type === 'button') return event.type === 'click' ? [name, true] : null;
    if (event.type !== 'input') return null;
    if (type === 'number' && input.value === '' && !input.validity.badInput) return [name, ''];
    if (type === 'range' || type === 'number') return Number.isFinite(input.valueAsNumber) ? [name, input.valueAsNumber] : null;
    return [name, input.value];
  }
  const name = id ?? group ?? '';
  if (tag === 'select') return event.type === 'change' ? [name, (target as HTMLSelectElement).value] : null;
  if (tag === 'textarea') return event.type === 'input' ? [name, (target as HTMLTextAreaElement).value] : null;
  if (tag === 'button') return event.type === 'click' ? [name, true] : null;
  return null;
}

/**
 * Mounts a generated HTML lab in `root`: allowed markup rebuilt with createElement, inline scripts run in a bounded QuickJS
 * context that reaches the document only through explicit token operations. Rejects on any init error; a later error stops
 * the lab and is reported once through `fail`. The returned function stops the lab and empties `root`.
 */
export async function mountLab(
  source: string,
  root: HTMLElement,
  notify: (name: string, value: string | number | boolean) => void,
  fail: (diagnostic: string) => void,
  initial: Readonly<Record<string, string | number | boolean>>,
): Promise<() => void> {
  const module = await (quickjs ??= boundedQuickJS(HEAP_BYTES));
  const document = root.ownerDocument;
  const parsed = parseLab(source, document);
  const container = document.createElement('div');
  if (parsed.bodyClass) container.setAttribute('class', parsed.bodyClass);
  if (parsed.bodyStyle) container.setAttribute('style', parsed.bodyStyle);
  container.append(parsed.content);
  const styleElements = parsed.styles.map((css) => { const style = document.createElement('style'); style.textContent = css; return style; });
  root.replaceChildren(...styleElements, container);
  restoreControls(container, initial);

  const runtime = module.newRuntime();
  runtime.setMemoryLimit(HEAP_BYTES);
  runtime.setMaxStackSize(STACK_BYTES);
  let deadline = 0;
  runtime.setInterruptHandler(() => performance.now() > deadline);
  const context: QuickJSContext = runtime.newContext();

  const elements = new Map<number, Element>([[0, container]]);
  const tokens = new WeakMap<Element, number>([[container, 0]]);
  let nextToken = 1;
  const canvases = new Map<number, CanvasRenderingContext2D>();
  const listeners = new Map<number, { target: EventTarget; type: string; handler: (event: Event) => void }>();
  const eventDeadlines = new WeakMap<Event, number>();
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  let frame: number | null = null;
  let busy = false;
  let stopped = false;
  let ops = 0;
  let budget: string | null = null;
  let interaction = false;
  const pending = new Map<string, Value>();
  const removed = new Set<Element>();
  let allocatedText = 0;
  let textNodes = 0;
  let credits = CALLBACK_BURST_MS;
  let lastCallback = performance.now();
  const startBy = performance.now() + SCRIPT_MS;
  let mounted = false;
  let dispatch: QuickJSHandle | null = null;

  const assign = (element: Element): number => {
    const known = tokens.get(element);
    if (known !== undefined) return known;
    if (elements.size >= MAX_ELEMENTS) refuse('Troppi elementi');
    const token = nextToken++;
    elements.set(token, element);
    tokens.set(element, token);
    return token;
  };
  const tokenOf = (element: Element | null): number => element !== null && container.contains(element) ? assign(element) : -1;
  const element = (value: Value | undefined): Element => {
    const found = typeof value === 'number' ? elements.get(value) : undefined;
    return found ?? refuse('Elemento sconosciuto');
  };
  // A move within one callback preserves the handle. Only subtrees still detached on return lose their guest handles.
  const releaseRemoved = () => {
    if (!removed.size || !dispatch) return;
    const retired: number[] = [];
    const release = (node: Element) => {
      const id = tokens.get(node);
      if (id === undefined) return;
      elements.delete(id); tokens.delete(node); canvases.delete(id); retired.push(id);
    };
    for (const root of removed) {
      if (container.contains(root)) continue;
      release(root);
      for (const node of root.querySelectorAll('*')) release(node);
    }
    removed.clear();
    if (!retired.length) return;
    for (const [id, item] of listeners) {
      if (item.target === document || tokens.has(item.target as Element)) continue;
      item.target.removeEventListener(item.type, item.handler);
      listeners.delete(id);
    }
    const kind = context.newString('release');
    const ids = context.newString(retired.join(','));
    try { context.unwrapResult(context.callFunction(dispatch, context.undefined, kind, ids)).dispose(); }
    finally { ids.dispose(); kind.dispose(); }
  };
  const writeText = (node: Element, value: string, replace: boolean) => {
    if (replace) {
      for (const child of node.children) removed.add(child);
      node.replaceChildren();
    }
    if (!value) return;
    // Recount only under pressure. Replacing a counter each frame must not exhaust a lifetime allowance.
    if (textNodes >= MAX_ELEMENTS || allocatedText + value.length > 1_000_000) {
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      textNodes = 0; allocatedText = 0;
      while (walker.nextNode()) { textNodes++; allocatedText += (walker.currentNode as Text).length; }
      if (textNodes >= MAX_ELEMENTS || allocatedText + value.length > 1_000_000) refuse('Troppo testo nel documento');
    }
    textNodes++;
    allocatedText += value.length;
    node.append(document.createTextNode(value));
  };
  const setChecked = (target: Element, name: string, value: string): void => {
    const attribute = target.namespaceURI === SVG_NS ? name : name.toLowerCase();
    if (!target.hasAttribute(attribute) && target.attributes.length >= 64) refuse('Troppi attributi');
    target.setAttribute(attribute, checkAttribute(target, attribute, value));
  };
  const control = (target: Element): target is HTMLInputElement => ['input', 'select', 'textarea', 'output', 'button', 'option'].includes(target.localName);

  const getProperty = (target: Element, name: string): Value => {
    switch (name) {
      case 'textContent': case 'innerText': return target.textContent ?? '';
      case 'value':
        if (target.localName === 'progress' || target.localName === 'meter') return (target as HTMLProgressElement).value;
        return control(target) ? target.value : target.getAttribute('value') ?? '';
      case 'valueAsNumber': return control(target) ? Number.parseFloat(target.value) : Number.NaN;
      case 'checked': return target.localName === 'input' && (target as HTMLInputElement).checked;
      case 'disabled': case 'hidden': case 'open': return target.hasAttribute(name);
      case 'selectedIndex': return target.localName === 'select' ? (target as HTMLSelectElement).selectedIndex : -1;
      case 'width': case 'height':
        if (target.localName === 'canvas') return name === 'width' ? (target as HTMLCanvasElement).width : (target as HTMLCanvasElement).height;
        return target.getAttribute(name) ?? '';
      case 'type': return target.localName === 'input' ? (target as HTMLInputElement).type : target.getAttribute('type') ?? '';
      case 'className': return target.getAttribute('class') ?? '';
      case 'id': case 'name': case 'min': case 'max': case 'step': return target.getAttribute(name) ?? '';
      case 'tagName': case 'nodeName': return target.tagName;
      case 'clientWidth': return target.clientWidth;
      case 'clientHeight': return target.clientHeight;
      case 'offsetWidth': return (target as HTMLElement).offsetWidth ?? 0;
      case 'offsetHeight': return (target as HTMLElement).offsetHeight ?? 0;
      case 'isConnected': return container.contains(target);
      default: return refuse(`Proprietà non supportata: ${name.slice(0, 40)}`);
    }
  };
  const setProperty = (target: Element, name: string, value: Value | undefined): void => {
    switch (name) {
      case 'textContent': case 'innerText': writeText(target, text(value, MAX_TEXT), true); return;
      case 'value':
        if (target.localName === 'progress' || target.localName === 'meter') { (target as HTMLProgressElement).value = finite(Number(value)); return; }
        if (!control(target)) refuse('value non supportato su questo elemento');
        target.value = text(value, 1000); return;
      case 'checked':
        if (target.localName !== 'input') refuse('checked non supportato su questo elemento');
        (target as HTMLInputElement).checked = value === true; return;
      case 'disabled': case 'hidden': case 'open':
        if (value === true) setChecked(target, name, ''); else target.removeAttribute(name);
        return;
      case 'selectedIndex':
        if (target.localName !== 'select') refuse('selectedIndex non supportato su questo elemento');
        (target as HTMLSelectElement).selectedIndex = finite(value); return;
      case 'width': case 'height': case 'type': case 'id': case 'name': case 'min': case 'max': case 'step':
        setChecked(target, name, text(value, 1000)); return;
      case 'className': setChecked(target, 'class', text(value, 300)); return;
      default: refuse(`Proprietà non supportata: ${name.slice(0, 40)}`);
    }
  };

  const scheduleFrame = (): void => {
    if (frame !== null || stopped) return;
    frame = requestAnimationFrame((time) => { frame = null; guarded(() => enter(['frame', 0, time], FRAME_MS, false)); });
  };

  const operation = (name: string, a: readonly (Value | undefined)[]): Value | undefined => {
    switch (name) {
      case 'setattr': setChecked(element(a[0]), text(a[1], 60), text(a[2], 50_000)); return;
      case 'getattr': { const value = element(a[0]).getAttribute(text(a[1], 60)); return value ?? false; }
      case 'rmattr': element(a[0]).removeAttribute(text(a[1], 60)); return;
      case 'getprop': return getProperty(element(a[0]), text(a[1], 40));
      case 'setprop': setProperty(element(a[0]), text(a[1], 40), a[2]); return;
      case 'settext': case 'appendtext': writeText(element(a[0]), text(a[1], MAX_TEXT), name === 'settext'); return;
      case 'create': {
        const namespace = text(a[0], 60);
        const made = createAllowed(document, namespace === '' ? null : namespace, text(a[1], 40));
        return assign(made);
      }
      case 'insert': {
        const parent = element(a[0]);
        if (a[1] === 0) refuse('Inserimento non valido');
        const child = element(a[1]);
        const before = a[2] === -1 ? null : element(a[2]);
        if (child.contains(parent)) refuse('Inserimento non valido');
        try { parent.insertBefore(child, before); } catch { refuse('Inserimento non valido'); }
        return;
      }
      case 'removechild': {
        const child = element(a[1]);
        if (child.parentNode !== element(a[0])) refuse('Il nodo non è un figlio');
        removed.add(child); child.remove(); return;
      }
      case 'remove': {
        if (a[0] === 0) refuse('Rimozione non valida');
        const node = element(a[0]);
        removed.add(node); node.remove(); return;
      }
      case 'query': {
        let found: Element[];
        try { found = Array.from(element(a[0]).querySelectorAll(text(a[1], 200))).slice(0, 2000); } catch { return refuse('Selettore non valido'); }
        return a[2] === true ? found.map(tokenOf).join(',') : found.length ? tokenOf(found[0]!) : -1;
      }
      case 'byid': {
        const id = text(a[0], 64);
        return /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(id) ? tokenOf(container.querySelector(`[id="${id}"]`)) : -1;
      }
      case 'parent': { const target = element(a[0]); return target === container ? -1 : tokenOf(target.parentElement); }
      case 'children': return Array.from(element(a[0]).children).map(tokenOf).join(',');
      case 'rect': { const box = element(a[0]).getBoundingClientRect(); return `${box.x} ${box.y} ${box.width} ${box.height}`; }
      case 'focus': (element(a[0]) as HTMLElement).focus?.(); return;
      case 'getstyle': return (element(a[0]) as HTMLElement).style.getPropertyValue(text(a[1], 60));
      case 'setstyle': {
        const property = text(a[1], 60);
        const value = text(a[2], 300);
        if (!/^-?[a-z][a-z-]{0,59}$/.test(property) || value.includes(';')) refuse('Stile non valido');
        checkCss(value, true);
        (element(a[0]) as HTMLElement).style.setProperty(property, value);
        return;
      }
      case 'setcss': setChecked(element(a[0]), 'style', text(a[1], 2000)); return;
      case 'class': {
        const list = element(a[0]).classList;
        const name = text(a[2], 60);
        if (!/^[\w-]{1,60}$/.test(name)) refuse('Classe non valida');
        if (a[1] === 'contains') return list.contains(name);
        if (a[1] === 'add') { list.add(name); return true; }
        if (a[1] === 'remove') { list.remove(name); return false; }
        if (a[1] === 'toggle') return list.toggle(name);
        return refuse('Operazione di classe non valida');
      }
      case 'ctx': {
        const target = element(a[0]);
        if (target.localName !== 'canvas' || target.namespaceURI === SVG_NS) refuse('getContext solo su <canvas>');
        if (canvases.size >= 3 && !canvases.has(a[0] as number)) refuse('Troppi canvas');
        const drawing = (target as HTMLCanvasElement).getContext('2d');
        if (drawing) canvases.set(a[0] as number, drawing);
        return drawing !== null;
      }
      case 'draw': return draw(canvases.get(a[0] as number) ?? refuse('Contesto canvas sconosciuto'), text(a[1], 40), a.slice(2));
      case 'paint': paint(canvases.get(a[0] as number) ?? refuse('Contesto canvas sconosciuto'), text(a[1], 40), a[2]); return;
      case 'listen': {
        const id = finite(a[0]);
        const type = text(a[2], 20);
        if (!EVENTS.has(type)) refuse(`Evento non supportato: ${type}`);
        if (listeners.size >= MAX_LISTENERS) refuse('Troppi ascoltatori');
        const target: EventTarget = a[1] === -2 ? document : element(a[1]);
        const handler = (event: Event): void => {
          if (busy || stopped) return;
          const mouse = event as MouseEvent;
          const key = typeof (event as KeyboardEvent).key === 'string' ? (event as KeyboardEvent).key.slice(0, 32) : '';
          const x = typeof mouse.offsetX === 'number' && Number.isFinite(mouse.offsetX) ? mouse.offsetX : 0;
          const y = typeof mouse.offsetY === 'number' && Number.isFinite(mouse.offsetY) ? mouse.offsetY : 0;
          guarded(() => enter(['event', id, type, tokenOf(event.target as Element | null), key, x, y], EVENT_MS, event));
        };
        target.addEventListener(type, handler);
        listeners.set(id, { target, type, handler });
        return;
      }
      case 'unlisten': {
        const entry = listeners.get(finite(a[0]));
        if (entry) { entry.target.removeEventListener(entry.type, entry.handler); listeners.delete(finite(a[0])); }
        return;
      }
      case 'notify': {
        if (!interaction) return;
        const key = text(a[0], 48);
        const value = a[1];
        if (!validName(key) || !validValue(value)) refuse('Interazione non valida');
        if (!pending.has(key) && pending.size === MAX_LAB_VALUES) refuse('Troppe interazioni');
        pending.set(key, value);
        return;
      }
      case 'now': return performance.now();
      case 'frame': scheduleFrame(); return;
      case 'timer': {
        const id = finite(a[0]);
        if (!timers.has(id) && timers.size >= MAX_TIMERS) refuse('Troppi timer attivi');
        clearTimeout(timers.get(id));
        timers.set(id, setTimeout(() => { timers.delete(id); guarded(() => enter(['timer', id], FRAME_MS, false)); }, Math.min(Math.max(finite(a[1]), 4), 600_000)));
        return;
      }
      case 'cleartimer': { const id = finite(a[0]); clearTimeout(timers.get(id)); timers.delete(id); return; }
      default: return refuse(`Operazione non supportata: ${name.slice(0, 40)}`);
    }
  };

  const read = (handle: QuickJSHandle): Value | undefined => {
    const type = context.typeof(handle);
    if (type === 'string') return context.getString(handle);
    if (type === 'number') return context.getNumber(handle);
    if (type === 'boolean') return context.dump(handle) === true;
    if (type === 'undefined') return undefined;
    return refuse('Valore non ammesso');
  };
  const write = (value: Value | undefined): QuickJSHandle => {
    if (typeof value === 'string') return context.newString(value);
    if (typeof value === 'number') return context.newNumber(value);
    if (typeof value === 'boolean') return value ? context.true : context.false;
    return context.undefined;
  };
  const describe = (error: QuickJSHandle): string => {
    let message = 'errore sconosciuto';
    deadline = performance.now() + 50;
    try {
      if (context.typeof(error) === 'object') {
        const property = context.getProp(error, 'message');
        if (context.typeof(property) === 'string') message = context.getString(property);
        property.dispose();
      } else if (context.typeof(error) === 'string') message = context.getString(error);
    } catch { /* the message itself failed: keep the generic one */ }
    error.dispose();
    if (/interrupted/i.test(message)) return 'Tempo di esecuzione esaurito';
    if (/out of memory/i.test(message)) return 'Memoria esaurita';
    return `Errore nello script: ${message.slice(0, 160)}`;
  };

  /** One deadline per DOM event, one replenishing budget for continuous callbacks. */
  const run = (execute: () => VmCallResult<QuickJSHandle>, ms: number, userEvent: Event | false): void => {
    if (busy || stopped) return;
    busy = true; ops = 0; budget = null; interaction = !!userEvent; pending.clear();
    const begin = performance.now();
    const recurring = mounted && (!userEvent || userEvent.type === 'pointermove' || userEvent.type === 'mousemove');
    if (recurring) {
      credits = Math.min(CALLBACK_BURST_MS, credits + (begin - lastCallback) * CALLBACK_SHARE);
      lastCallback = begin;
    }
    deadline = mounted ? begin + (recurring ? Math.min(ms, credits) : ms) : startBy;
    if (userEvent) {
      const shared = eventDeadlines.get(userEvent);
      if (shared === undefined) eventDeadlines.set(userEvent, deadline);
      else deadline = Math.min(deadline, shared);
    }
    let failure: string | null = null;
    try {
      if (deadline <= begin) refuse('Tempo di esecuzione esaurito');
      const result = execute();
      if (result.error) failure = describe(result.error);
      else {
        result.value.dispose();
        releaseRemoved();
      }
    } finally {
      if (recurring) credits -= performance.now() - begin;
      busy = false; interaction = false;
    }
    if (budget !== null) failure = budget;
    if (!failure && (performance.now() > deadline || runtime.hasPendingJob())) failure = 'Tempo di esecuzione esaurito';
    if (failure !== null) refuse(failure);
    for (const [key, value] of pending) notify(key, value);
    pending.clear();
  };
  const enter = (args: readonly Value[], ms: number, userEvent: Event | false): void => {
    if (!dispatch || stopped) return;
    const fn = dispatch;
    const handles = args.map(write);
    try { run(() => context.callFunction(fn, context.undefined, ...handles), ms, userEvent); } finally { for (const handle of handles) handle.dispose(); }
  };

  const reporters = (['input', 'change', 'click'] as const).map((type) => {
    const handler = (event: Event): void => {
      if (stopped) return;
      const report = controlReport(event);
      if (!report || !validName(report[0])) return;
      const control = event.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | HTMLButtonElement;
      const valid = validValue(report[1]);
      control.setCustomValidity(valid ? '' : 'Valore non salvato. Usa una sola riga di testo semplice, fino a 160 caratteri.');
      if (valid) notify(report[0], report[1]);
      else control.reportValidity();
    };
    return [type, handler] as const;
  });

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (frame !== null) cancelAnimationFrame(frame);
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const entry of listeners.values()) entry.target.removeEventListener(entry.type, entry.handler);
    listeners.clear();
    for (const [type, handler] of reporters) container.removeEventListener(type, handler);
    canvases.clear();
    dispatch?.dispose();
    dispatch = null;
    // A runtime that cannot be freed cleanly (an object still referenced) aborts the WASM instance: the next mount starts a new one.
    try { context.dispose(); runtime.dispose(); } catch { quickjs = undefined; }
  };
  function guarded(action: () => void): void {
    try { action(); } catch (error) {
      stop();
      fail(error instanceof Error ? error.message : 'Errore del laboratorio');
    }
  }

  try {
    const host = context.newFunction('h', (...handles) => {
      if (performance.now() > deadline) { budget = 'Tempo di esecuzione esaurito'; refuse(budget); }
      if (++ops > OPS_PER_ENTRY) { budget = 'Troppe operazioni sul documento'; refuse(budget); }
      const values = handles.map(read);
      return write(operation(text(values[0], 20), values.slice(1)));
    });
    deadline = startBy;
    const prelude = context.unwrapResult(context.evalCode(GUEST_PRELUDE, 'prelude.js'));
    try { dispatch = context.unwrapResult(context.callFunction(prelude, context.undefined, host)); } finally { prelude.dispose(); host.dispose(); }
    parsed.scripts.forEach((script, index) => run(() => context.evalCode(script, `script-${index + 1}.js`), SCRIPT_MS, false));
    for (const [type, handler] of reporters) container.addEventListener(type, handler);
    enter(['ready', 0], SCRIPT_MS, false);
    mounted = true;
  } catch (error) {
    stop();
    root.replaceChildren();
    throw error instanceof Error ? error : new Error('Avvio del laboratorio non riuscito');
  }
  return () => { stop(); root.replaceChildren(); };
}
