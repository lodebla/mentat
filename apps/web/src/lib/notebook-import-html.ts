import type { ChildNode, Document, Element } from 'domhandler';
import { isCDATA, isDocument, isTag, isText } from 'domhandler';
import { DomUtils, parseDocument } from 'htmlparser2';
import { dataUrlBytes, type DocumentBuilder } from './notebook-import-document';

export type DomVisitor = {
  /** Returns false to skip the children (and the matching `leave`). */
  enter(element: Element): boolean;
  leave?(element: Element): void;
  text(value: string): void;
};

/** Depth-first walk without recursion, so a deeply nested document cannot exhaust the stack. */
export function walkDom(nodes: readonly ChildNode[], visitor: DomVisitor): void {
  const stack: { node: ChildNode; leaving: boolean }[] = [];
  for (let index = nodes.length - 1; index >= 0; index -= 1) stack.push({ node: nodes[index]!, leaving: false });
  while (stack.length > 0) {
    const { node, leaving } = stack.pop()!;
    if (isText(node)) {
      visitor.text(node.data);
    } else if (isTag(node)) {
      if (leaving) {
        visitor.leave?.(node);
      } else if (visitor.enter(node)) {
        stack.push({ node, leaving: true });
        for (let index = node.children.length - 1; index >= 0; index -= 1) stack.push({ node: node.children[index]!, leaving: false });
      }
    } else if (isCDATA(node) || isDocument(node)) {
      for (let index = node.children.length - 1; index >= 0; index -= 1) stack.push({ node: node.children[index]!, leaving: false });
    }
  }
}

/** All text below `nodes`, without recursion. */
export function plainText(nodes: readonly ChildNode[]): string {
  const parts: string[] = [];
  walkDom(nodes, { enter: () => true, text: (value) => parts.push(value) });
  return parts.join('');
}

/** Parses HTML or XHTML; scripts are never run and external resources never fetched. */
export function parseHtml(html: string): Document {
  return parseDocument(html, { recognizeSelfClosing: true, decodeEntities: true });
}

/** Parses an XML part of an office document or EPUB; DTDs and external entities are never expanded. */
export function parseXml(xml: string): Document {
  return parseDocument(xml, { xmlMode: true, decodeEntities: true });
}

/** An element name without its namespace prefix. */
export function localName(element: Element): string {
  return element.name.slice(element.name.indexOf(':') + 1);
}

/** The first element below `nodes` whose name, with prefix, is one of `names`. */
export function findElement(nodes: ChildNode[], ...names: string[]): Element | undefined {
  return DomUtils.findOne((element) => names.includes(element.name), nodes) ?? undefined;
}

/** Every element below `nodes` whose name, with prefix, is one of `names`, in document order. */
export function findElements(nodes: ChildNode[], ...names: string[]): Element[] {
  return DomUtils.findAll((element) => names.includes(element.name), nodes);
}

export function htmlTitle(document: Document): string | undefined {
  const title = DomUtils.findOne((element) => element.name === 'title', document.children);
  const meta = DomUtils.findOne((element) => element.name === 'meta' && /^(og:title|twitter:title)$/i.test(element.attribs.property ?? element.attribs.name ?? ''), document.children);
  const heading = DomUtils.findOne((element) => element.name === 'h1', document.children);
  return [title ? plainText(title.children) : undefined, meta?.attribs.content, heading ? plainText(heading.children) : undefined].find((value) => value !== undefined && /\S/.test(value));
}

/** The main content of a page: `<main>`, then a single `<article>`, then the body. */
export function mainContent(document: Document): readonly ChildNode[] {
  const main = DomUtils.findOne((element) => element.name === 'main' || element.attribs.role === 'main', document.children);
  if (main) return [main];
  const articles = DomUtils.findAll((element) => element.name === 'article', document.children);
  if (articles.length === 1) return articles;
  const body = DomUtils.findOne((element) => element.name === 'body', document.children);
  return body ? [body] : document.children;
}

const SKIPPED = flags(
  'head script style noscript template iframe frame frameset object embed applet canvas audio video source track map link meta base nav footer'
  + ' aside form button input select textarea dialog title param',
);
const PARAGRAPHS = flags('p h1 h2 h3 h4 h5 h6 blockquote figure table address hr section article header main details dl');
const LINES = flags('div tr dt dd figcaption summary caption li body center fieldset legend thead tbody tfoot');

function flags(names: string): Record<string, true> {
  return Object.fromEntries(names.split(' ').map((name) => [name, true] as const));
}

export type HtmlOptions = {
  /** Bytes of an image referenced by `src`; `data:` URLs are always read, other references only through this. */
  readonly resolveImage?: (src: string) => Uint8Array | undefined;
};

function texAnnotation(math: Element): string | undefined {
  const annotation = DomUtils.findOne(
    (element) => element.name === 'annotation' && /^(application\/x-tex|text\/x-latex|application\/x-latex)$/i.test(element.attribs.encoding ?? ''),
    math.children,
  );
  return annotation ? plainText(annotation.children).trim() : undefined;
}

/**
 * Appends the readable text of HTML nodes: blocks become paragraphs, lists keep a marker, table cells a tab, `<pre>` its
 * whitespace, MathML its TeX annotation. Navigation, forms, scripts, hidden and decorative content are dropped.
 */
export function appendHtml(builder: DocumentBuilder, nodes: readonly ChildNode[], options: HtmlOptions = {}): void {
  let pendingSpace = false;
  let preformatted = 0;
  const lists: { ordered: boolean; next: number }[] = [];
  const rows: number[] = [];
  const write = (value: string) => {
    if (pendingSpace && !builder.atLineStart) builder.text(' ');
    pendingSpace = false;
    builder.text(value);
  };
  const block = (lines: 1 | 2) => {
    pendingSpace = false;
    builder.break(lines);
  };
  const image = (src: string | undefined, alt: string) => {
    const bytes = src === undefined ? undefined : src.trim().toLowerCase().startsWith('data:') ? dataUrlBytes(src) : options.resolveImage?.(src);
    if (bytes) {
      if (pendingSpace && !builder.atLineStart) builder.text(' ');
      pendingSpace = false;
      builder.image(bytes, alt);
    } else if (/\S/.test(alt)) {
      write(`[Immagine: ${alt.replace(/\s+/g, ' ').trim()}]`);
    }
  };
  walkDom(nodes, {
    enter(element) {
      const name = element.name.toLowerCase();
      if (SKIPPED[name] === true || element.attribs.hidden !== undefined || element.attribs['aria-hidden'] === 'true'
        || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(element.attribs.style ?? '')) return false;
      if (name === 'br') {
        builder.text('\n');
        pendingSpace = false;
        return false;
      }
      if (name === 'img' || name === 'image') {
        image(element.attribs.src ?? element.attribs.href ?? element.attribs['xlink:href'], element.attribs.alt ?? '');
        return false;
      }
      if (name === 'svg') {
        for (const inner of DomUtils.findAll((candidate) => candidate.name.toLowerCase() === 'image', element.children)) {
          image(inner.attribs.href ?? inner.attribs['xlink:href'], element.attribs['aria-label'] ?? '');
        }
        return false;
      }
      if (name === 'math') {
        const tex = texAnnotation(element);
        if (tex === undefined) return true;
        if (element.attribs.display === 'block') {
          block(2);
          builder.text(`$$${tex}$$`);
          block(2);
        } else {
          write(`$${tex}$`);
        }
        return false;
      }
      if (name === 'annotation' || name === 'annotation-xml') return false;
      if (name === 'pre') {
        block(2);
        preformatted += 1;
        return true;
      }
      if (name === 'ul' || name === 'ol' || name === 'menu') {
        lists.push({ ordered: name === 'ol', next: Number.parseInt(element.attribs.start ?? '1', 10) || 1 });
        block(lists.length === 1 ? 2 : 1);
        return true;
      }
      if (name === 'li') {
        block(1);
        const list = lists.at(-1);
        const indent = '  '.repeat(Math.max(0, lists.length - 1));
        builder.text(list?.ordered ? `${indent}${list.next++}. ` : `${indent}• `);
        return true;
      }
      if (name === 'tr') {
        block(1);
        rows.push(0);
        return true;
      }
      if (name === 'td' || name === 'th') {
        const cells = rows.at(-1);
        if (cells !== undefined) {
          if (cells > 0) builder.text('\t');
          rows[rows.length - 1] = cells + 1;
        }
        pendingSpace = false;
        return true;
      }
      if (PARAGRAPHS[name] === true) block(2);
      else if (LINES[name] === true) block(1);
      return true;
    },
    leave(element) {
      const name = element.name.toLowerCase();
      if (name === 'pre') {
        preformatted -= 1;
        block(2);
      } else if (name === 'ul' || name === 'ol' || name === 'menu') {
        lists.pop();
        block(lists.length === 0 ? 2 : 1);
      } else if (name === 'tr') {
        rows.pop();
        block(1);
      } else if (PARAGRAPHS[name] === true) {
        block(2);
      } else if (LINES[name] === true) {
        block(1);
      }
    },
    text(value) {
      if (preformatted > 0) {
        builder.text(value);
        return;
      }
      const collapsed = value.replace(/[ \t\n\r\f]+/g, ' ');
      if (collapsed === ' ' || collapsed === '') {
        if (collapsed === ' ') pendingSpace = true;
        return;
      }
      if (collapsed.startsWith(' ')) pendingSpace = true;
      write(collapsed.trim());
      pendingSpace = collapsed.endsWith(' ');
    },
  });
}
