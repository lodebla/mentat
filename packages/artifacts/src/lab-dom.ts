import { parse } from 'acorn';
import { validValue } from './lab-state';

/**
 * Inert reading of a generated HTML lab and rebuilding of its allowed content. The source is parsed by DOMParser (no scripts,
 * resource fetches denied by the shell CSP), then every node is recreated with createElement in the real document, attribute by attribute. Anything
 * outside the allowed grammar is refused with a short Italian diagnostic: nothing is dropped in silence except harmless head
 * metadata (charset, viewport, title, description).
 */

export const SVG_NS = 'http://www.w3.org/2000/svg';
const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
const MAX_NODES = 5000;
const MAX_DEPTH = 64;
const MAX_STYLE = 100_000;
const NAME = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

const HTML_TAGS = new Set([
  'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'section', 'article', 'header', 'footer', 'main', 'aside', 'nav',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'strong', 'em', 'b', 'i', 'u', 's', 'small', 'sub', 'sup', 'br', 'hr', 'code', 'pre', 'kbd',
  'var', 'samp', 'abbr', 'mark', 'time', 'q', 'cite', 'blockquote', 'figure', 'figcaption', 'table', 'thead', 'tbody', 'tfoot',
  'tr', 'th', 'td', 'caption', 'colgroup', 'col', 'label', 'input', 'button', 'select', 'option', 'optgroup', 'textarea',
  'output', 'fieldset', 'legend', 'details', 'summary', 'progress', 'meter', 'canvas',
]);
const SVG_TAGS = new Set([
  'svg', 'g', 'path', 'line', 'polyline', 'polygon', 'rect', 'circle', 'ellipse', 'text', 'tspan', 'title', 'desc', 'defs',
  'marker', 'linearGradient', 'radialGradient', 'stop', 'clipPath',
]);
const INPUT_TYPES = new Set(['text', 'number', 'range', 'checkbox', 'radio', 'color', 'button']);

const HTML_GLOBAL = new Set(['id', 'class', 'title', 'lang', 'dir', 'hidden', 'tabindex', 'role', 'style']);
const HTML_ATTRS: Readonly<Record<string, readonly string[]>> = {
  label: ['for'], output: ['for', 'name'],
  input: ['type', 'name', 'value', 'min', 'max', 'step', 'checked', 'disabled', 'readonly', 'placeholder', 'size', 'maxlength'],
  button: ['type', 'name', 'value', 'disabled'], select: ['name', 'disabled', 'size'],
  option: ['value', 'selected', 'disabled', 'label'], optgroup: ['label', 'disabled'],
  textarea: ['name', 'rows', 'cols', 'disabled', 'readonly', 'placeholder', 'maxlength'], fieldset: ['disabled'], details: ['open'],
  progress: ['value', 'max'], meter: ['value', 'min', 'max', 'low', 'high', 'optimum'], canvas: ['width', 'height'],
  td: ['colspan', 'rowspan'], th: ['colspan', 'rowspan', 'scope'], col: ['span'], colgroup: ['span'],
  ol: ['start', 'reversed', 'type'], li: ['value'], time: ['datetime'],
};
const SVG_ATTRS = new Set([
  'id', 'class', 'style', 'role', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy',
  'd', 'points', 'dx', 'dy', 'rotate', 'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-dasharray',
  'stroke-dashoffset', 'stroke-linecap', 'stroke-linejoin', 'stroke-opacity', 'stroke-miterlimit', 'opacity', 'transform',
  'font-size', 'font-family', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline', 'alignment-baseline',
  'preserveAspectRatio', 'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform', 'spreadMethod',
  'marker-start', 'marker-mid', 'marker-end', 'markerWidth', 'markerHeight', 'refX', 'refY', 'orient', 'markerUnits',
  'clip-path', 'clipPathUnits', 'clip-rule', 'visibility', 'display', 'vector-effect', 'pointer-events', 'tabindex',
  'textLength', 'lengthAdjust', 'paint-order', 'shape-rendering', 'text-decoration', 'letter-spacing',
]);
const LOCAL_REFERENCE = /^url\(#[a-zA-Z][\w-]{0,63}\)$/;

export interface ParsedLab {
  readonly content: DocumentFragment;
  readonly styles: readonly string[];
  readonly scripts: readonly string[];
  readonly bodyClass: string | null;
  readonly bodyStyle: string | null;
}

function refuse(message: string): never { throw new Error(message); }

/**
 * An id or name: a plain identifier that cannot shadow what window named access could reach (Object and EventTarget members,
 * the shell's own `lab`). Elements reachable by name through `document` (form, img, iframe, embed, object) are never allowed.
 */
export function checkName(value: string): void {
  if (!NAME.test(value) || value === 'lab' || value in Object.prototype || ['addEventListener', 'removeEventListener', 'dispatchEvent'].includes(value)) refuse(`Nome non ammesso: «${value.slice(0, 40)}»`);
}

/** CSS without any way to reach the network or to hide a token behind escapes or comments. */
export function checkCss(text: string, inline: boolean): void {
  if (text.length > (inline ? 2000 : MAX_STYLE)) refuse('Stile troppo lungo');
  if (text.includes('\\') || /\/\*/.test(text.replace(/\/\*[\s\S]*?\*\//g, ''))) refuse('Stile non ammesso: escape o commento aperto');
  const plain = text.replace(/\/\*[\s\S]*?\*\//g, '').toLowerCase().replace(/\s+\(/g, '(');
  for (const token of ['url(', '@import', 'image-set(', 'cross-fade(', 'src(', 'expression(', '@font-face', '@namespace', '-moz-binding', 'behavior', 'behaviour', '</']) {
    if (plain.includes(token)) refuse(`Stile non ammesso: «${token}»`);
  }
  if (inline && /[{}@]/.test(plain)) refuse('Stile in linea non ammesso');
}

function plainValue(value: string, max: number): void {
  if (value.length > max) refuse('Valore di attributo troppo lungo');
  if (/url\s*\(/i.test(value)) refuse('Riferimento esterno non ammesso');
}

/** Checks one attribute against the grammar of its element; returns the value to set. Throws on anything not allowed. */
export function checkAttribute(element: Element, name: string, value: string): string {
  if (/^on/i.test(name)) refuse(`Gestore in linea non ammesso: ${name}`);
  if (element.namespaceURI === SVG_NS) {
    if (!SVG_ATTRS.has(name)) refuse(`Attributo SVG non ammesso: ${name}`);
    if (name === 'id') checkName(value);
    else if (name === 'style') checkCss(value, true);
    else if (/url\s*\(/i.test(value)) { if (!LOCAL_REFERENCE.test(value.trim())) refuse('Riferimento esterno non ammesso'); }
    else if (value.length > (name === 'd' || name === 'points' ? 50_000 : 1000)) refuse('Valore di attributo troppo lungo');
    return value;
  }
  const tag = element.localName;
  if (!HTML_GLOBAL.has(name) && !/^(aria|data)-[a-z][a-z0-9-]{0,40}$/.test(name) && !HTML_ATTRS[tag]?.includes(name)) refuse(`Attributo non ammesso su <${tag}>: ${name}`);
  if (name === 'id' || name === 'name' || name === 'for') checkName(value);
  else if (name === 'style') checkCss(value, true);
  else if (name === 'class') { if (!/^[\w\s-]{0,300}$/.test(value)) refuse('Classe non ammessa'); }
  else if (tag === 'input' && name === 'type') { if (!INPUT_TYPES.has(value.toLowerCase())) refuse(`Tipo di input non ammesso: ${value.slice(0, 20)}`); }
  else if (name === 'maxlength' && (tag === 'input' || tag === 'textarea')) return /^\d+$/.test(value) && Number(value) <= 160 ? value : '160';
  else if (tag === 'button' && name === 'type') return 'button';
  else if (tag === 'canvas' && (name === 'width' || name === 'height')) { if (!/^\d{1,4}$/.test(value) || Number(value) > 2048) refuse('Dimensione del canvas non ammessa'); }
  else plainValue(value, 1000);
  return value;
}

/** A new element of the allowed grammar, created in the real document. */
export function createAllowed(document: Document, namespace: string | null, tag: string): Element {
  if (namespace === SVG_NS) {
    if (!SVG_TAGS.has(tag)) refuse(`Elemento SVG non ammesso: <${tag.slice(0, 20)}>`);
    return document.createElementNS(SVG_NS, tag);
  }
  if (namespace !== null && namespace !== 'http://www.w3.org/1999/xhtml') refuse('Spazio dei nomi non ammesso');
  const name = tag.toLowerCase();
  if (!HTML_TAGS.has(name)) refuse(`Elemento non ammesso: <${name.slice(0, 20)}>`);
  const element = document.createElement(name);
  if (name === 'button') element.setAttribute('type', 'button');
  if (name === 'input' || name === 'textarea') element.setAttribute('maxlength', '160');
  return element;
}

function scriptText(element: Element): string {
  if (element.namespaceURI !== 'http://www.w3.org/1999/xhtml') refuse('Script SVG non ammesso');
  for (const attribute of Array.from(element.attributes)) {
    if (attribute.name === 'type' && ['', 'text/javascript', 'application/javascript'].includes(attribute.value.trim().toLowerCase())) continue;
    refuse(`Attributo di script non ammesso: ${attribute.name}`);
  }
  const script = element.textContent ?? '';
  // This QuickJS binding has no rejection tracker. Only callbacks dispatched by the shell can run later.
  parse(script, { ecmaVersion: 'latest', sourceType: 'script', onToken(token) {
    if (token.type.keyword === 'import' || (token.type.label === 'name' && 'value' in token && token.value === 'async')) {
      refuse('Usa funzioni sincrone e requestAnimationFrame, senza import o async');
    }
  } });
  return script;
}

function styleText(element: Element): string {
  for (const attribute of Array.from(element.attributes)) if (attribute.name !== 'type' || attribute.value.trim().toLowerCase() !== 'text/css') refuse(`Attributo di stile non ammesso: ${attribute.name}`);
  const text = element.textContent ?? '';
  checkCss(text, false);
  return text;
}

/** Parses the generated source inertly and rebuilds its allowed content for `document`. Throws on anything outside the grammar. */
export function parseLab(source: string, document: Document): ParsedLab {
  const parsed = new DOMParser().parseFromString(source, 'text/html');
  const styles: string[] = [];
  const scripts: string[] = [];
  let nodes = 0;
  for (const element of [parsed.documentElement, parsed.body]) {
    for (const attribute of Array.from(element.attributes)) if (/^on/i.test(attribute.name)) refuse(`Gestore in linea non ammesso: ${attribute.name}`);
  }
  for (const element of Array.from(parsed.head.children)) {
    const tag = element.localName;
    if (tag === 'style') styles.push(styleText(element));
    else if (tag === 'script') scripts.push(scriptText(element));
    else if (tag === 'title') continue;
    else if (tag === 'meta' && !element.hasAttribute('http-equiv') && (element.hasAttribute('charset') || ['viewport', 'description'].includes(element.getAttribute('name') ?? ''))) continue;
    else refuse(`Elemento non ammesso: <${tag}>`);
  }
  const copy = (from: Node, to: Node, depth: number): void => {
    if (depth > MAX_DEPTH) refuse('Struttura troppo profonda');
    for (const child of Array.from(from.childNodes)) {
      if (++nodes > MAX_NODES) refuse('Troppi elementi');
      if (child.nodeType === 3) { to.appendChild(document.createTextNode(child.textContent ?? '')); continue; }
      if (child.nodeType !== 1) continue;
      const element = child as Element;
      if (element.localName === 'script') { scripts.push(scriptText(element)); continue; }
      if (element.localName === 'style') { styles.push(styleText(element)); continue; }
      const made = createAllowed(document, element.namespaceURI, element.localName);
      for (const attribute of Array.from(element.attributes)) {
        if (attribute.namespaceURI === XMLNS_NS) continue;
        if (attribute.namespaceURI !== null) refuse(`Attributo non ammesso: ${attribute.name}`);
        made.setAttribute(attribute.name, checkAttribute(made, attribute.name, attribute.value));
      }
      to.appendChild(made);
      copy(element, made, depth + 1);
      if (made.localName === 'option' && !validValue((made as HTMLOptionElement).value)) refuse('Valore di opzione non salvabile');
    }
  };
  const content = document.createDocumentFragment();
  copy(parsed.body, content, 0);
  const bodyClass = parsed.body.getAttribute('class');
  const bodyStyle = parsed.body.getAttribute('style');
  if (bodyClass !== null && !/^[\w\s-]{0,300}$/.test(bodyClass)) refuse('Classe non ammessa');
  if (bodyStyle !== null) checkCss(bodyStyle, true);
  if (scripts.length > 32) refuse('Troppi script');
  if (styles.reduce((sum, text) => sum + text.length, 0) > MAX_STYLE) refuse('Stile troppo lungo');
  return { content, styles, scripts, bodyClass, bodyStyle };
}

type Restorable = string | number | boolean;

/** Restores earlier control values by id (or by name for a radio group) before any script runs. Mismatched values are ignored. */
export function restoreControls(container: Element, initial: Readonly<Record<string, Restorable>>): void {
  for (const [name, value] of Object.entries(initial)) {
    if (!NAME.test(name) || !['string', 'number', 'boolean'].includes(typeof value)) continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    // A group is recorded by name, even if a surrounding element has the same id.
    const group = container.querySelectorAll(`input[type="radio"][name="${name}"]`);
    const byId = group.length ? null : container.querySelector(`[id="${name}"]`);
    const targets = group.length ? group : byId ? [byId] : container.querySelectorAll(`[name="${name}"]`);
    for (const target of targets) {
      if (target.localName === 'input') {
        const input = target as HTMLInputElement;
        const type = input.type;
        if (type === 'checkbox') { if (typeof value === 'boolean') input.checked = value; }
        else if (type === 'radio') input.checked = input.value === value;
        else if (type === 'range' || type === 'number') {
          if (typeof value === 'number' || (type === 'number' && value === '')) input.value = String(value);
        }
        else if (typeof value !== 'boolean') input.value = String(value);
      } else if (target.localName === 'select') {
        const select = target as HTMLSelectElement;
        if (typeof value !== 'boolean' && Array.from(select.options).some((option) => option.value === String(value))) select.value = String(value);
      } else if (target.localName === 'textarea' && typeof value === 'string') (target as HTMLTextAreaElement).value = value;
    }
  }
}
