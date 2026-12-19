import type { Definition, Nodes, Root } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { mathFromMarkdown } from 'mdast-util-math';
import { gfm } from 'micromark-extension-gfm';
import { math } from 'micromark-extension-math';
import { appendCode, appendLink, dataUrlBytes, NotebookImportError, type DocumentBuilder } from './notebook-import-document';
import { appendHtml, parseHtml } from './notebook-import-html';

export function parseMarkdown(source: string): Root {
  try {
    return fromMarkdown(source, { extensions: [gfm(), math()], mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()] });
  } catch (error) {
    if (error instanceof RangeError) throw new NotebookImportError('Il Markdown è annidato troppo in profondità per essere importato.');
    throw error;
  }
}

export function markdownTitle(root: Root): string | undefined {
  const headings = root.children.filter((node) => node.type === 'heading').sort((left, right) => left.depth - right.depth);
  const heading = headings[0];
  if (!heading) return undefined;
  const parts: string[] = [];
  const stack: Nodes[] = [heading];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'inlineMath') parts.push(node.value);
    if ('children' in node) for (let index = node.children.length - 1; index >= 0; index -= 1) stack.push(node.children[index]!);
  }
  return parts.join('');
}

export function appendMarkdown(builder: DocumentBuilder, root: Root, base?: URL): void {
  const definitions = new Map<string, Definition>();
  const pending: Nodes[] = [root];
  while (pending.length > 0) {
    const node = pending.pop()!;
    if (node.type === 'definition') definitions.set(node.identifier, node);
    if ('children' in node) for (const child of node.children) pending.push(child);
  }

  const lists: { ordered: boolean; next: number; spread: boolean }[] = [];
  const rows: number[] = [];
  let marked = false;
  const image = (url: string, alt: string) => {
    if (url.trim().toLowerCase().startsWith('data:')) {
      const bytes = dataUrlBytes(url);
      if (bytes) builder.image(bytes, alt);
      else builder.text(`[Immagine non importata: dati non validi${alt ? ` — ${alt}` : ''}]`);
      return;
    }
    builder.text(`![${alt}](${url})`);
  };
  const paragraphBreak = () => builder.break(lists.length > 0 && !lists.at(-1)!.spread ? 1 : 2);

  const stack: { node: Nodes; leaving: boolean }[] = [{ node: root, leaving: false }];
  const descend = (node: Nodes) => {
    stack.push({ node, leaving: true });
    if ('children' in node) for (let index = node.children.length - 1; index >= 0; index -= 1) stack.push({ node: node.children[index]!, leaving: false });
  };
  while (stack.length > 0) {
    const { node, leaving } = stack.pop()!;
    if (leaving) {
      switch (node.type) {
        case 'link': case 'linkReference': {
          const label = node.children.length === 1 && node.children[0]?.type === 'text' ? node.children[0].value : '';
          appendLink(builder, node.type === 'link' ? node.url : definitions.get(node.identifier)?.url, label, base);
          break;
        }
        case 'paragraph': paragraphBreak(); break;
        case 'heading': case 'blockquote': case 'table': case 'footnoteDefinition': builder.break(2); break;
        case 'list': lists.pop(); builder.break(lists.length === 0 ? 2 : 1); break;
        case 'tableRow': rows.pop(); builder.break(1); break;
        default: break;
      }
      continue;
    }
    switch (node.type) {
      case 'text': builder.text(node.value); break;
      case 'inlineCode': builder.text(node.value); break;
      case 'inlineMath': builder.text(`$${node.value}$`); break;
      case 'break': builder.text('\n'); break;
      case 'code':
        marked = false;
        builder.break(2);
        appendCode(builder, node.value, node.lang);
        builder.break(2);
        break;
      case 'math':
        marked = false;
        builder.break(2);
        builder.text(`$$\n${node.value}\n$$`);
        builder.break(2);
        break;
      case 'html': {
        const document = parseHtml(node.value);
        appendHtml(builder, document.children, { base });
        break;
      }
      case 'image': image(node.url, node.alt ?? ''); break;
      case 'imageReference': {
        const definition = definitions.get(node.identifier);
        if (definition) image(definition.url, node.alt ?? '');
        else builder.text(`![${node.alt ?? ''}][${node.label ?? node.identifier}]`);
        break;
      }
      case 'footnoteReference': builder.text(`[${node.label ?? node.identifier}]`); break;
      case 'definition': case 'thematicBreak': builder.break(2); break;
      case 'yaml': break;
      case 'paragraph':
        if (!marked) paragraphBreak();
        marked = false;
        descend(node);
        break;
      case 'heading': case 'blockquote': case 'table':
        marked = false;
        builder.break(2);
        descend(node);
        break;
      case 'footnoteDefinition':
        builder.break(2);
        builder.text(`[${node.label ?? node.identifier}] `);
        marked = true;
        descend(node);
        break;
      case 'list':
        marked = false;
        builder.break(lists.length === 0 ? 2 : 1);
        lists.push({ ordered: node.ordered === true, next: node.start ?? 1, spread: node.spread === true });
        descend(node);
        break;
      case 'listItem': {
        builder.break(1);
        const list = lists.at(-1);
        const indent = '  '.repeat(Math.max(0, lists.length - 1));
        const task = node.checked === true ? '☑ ' : node.checked === false ? '☐ ' : '';
        builder.text(`${indent}${list?.ordered ? `${list.next++}.` : '•'} ${task}`);
        marked = true;
        descend(node);
        break;
      }
      case 'tableRow':
        builder.break(1);
        rows.push(0);
        descend(node);
        break;
      case 'tableCell': {
        const cells = rows.at(-1) ?? 0;
        if (cells > 0) builder.text('\t');
        if (rows.length > 0) rows[rows.length - 1] = cells + 1;
        descend(node);
        break;
      }
      default: descend(node); break;
    }
  }
}
