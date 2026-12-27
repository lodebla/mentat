import type { ReactNode } from 'react';

/**
 * The Tutor writes light Markdown (bold, inline code, lists, code blocks): it is rendered as text elements only, never as HTML, so a
 * message cannot inject markup. What is not recognised stays as written.
 */
type Block =
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'code'; lines: string[] }
  | { kind: 'list'; ordered: boolean; start: number; items: string[] }
  | { kind: 'heading'; text: string }
  | { kind: 'table'; head: string[]; rows: string[][] };

const BULLET = /^\s{0,3}[-*•]\s+(.*)$/;
const NUMBERED = /^\s{0,3}(?:\d{1,3})[.)]\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*)$/;
const FENCE = /^\s{0,3}```/;
const TABLE_ROW = /^\s{0,3}\|(.*)\|\s*$/;
const TABLE_RULE = /^\s{0,3}\|(?:\s*:?-+:?\s*\|)+\s*$/;

/** A table starts with a row of cells followed by its rule (`| --- | --- |`): a lone line between bars stays text. */
const tableAt = (lines: string[], index: number) => TABLE_ROW.test(lines[index] ?? '') && TABLE_RULE.test(lines[index + 1] ?? '');
const cells = (line: string) => TABLE_ROW.exec(line)![1]!.split('|').map((cell) => cell.trim());

export function markdownBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (FENCE.test(line)) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !FENCE.test(lines[index]!)) { code.push(lines[index]!); index += 1; }
      index += 1;
      blocks.push({ kind: 'code', lines: code });
      continue;
    }
    if (line.trim() === '') { index += 1; continue; }
    const heading = HEADING.exec(line);
    if (heading) { blocks.push({ kind: 'heading', text: heading[1]! }); index += 1; continue; }
    if (tableAt(lines, index)) {
      const head = cells(line);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && TABLE_ROW.test(lines[index]!)) { rows.push(cells(lines[index]!)); index += 1; }
      blocks.push({ kind: 'table', head, rows });
      continue;
    }
    const ordered = NUMBERED.test(line);
    if (ordered || BULLET.test(line)) {
      const marker = ordered ? NUMBERED : BULLET;
      const items: string[] = [];
      while (index < lines.length) {
        const match = marker.exec(lines[index]!);
        if (match) items.push(match[1]!);
        // A line indented under an item continues it; a blank line between two items does not end the list.
        else if (/^\s{2,}\S/.test(lines[index]!)) items[items.length - 1] += `\n${lines[index]!.trim()}`;
        else if (!(lines[index]!.trim() === '' && index + 1 < lines.length && marker.test(lines[index + 1]!))) break;
        index += 1;
      }
      blocks.push({ kind: 'list', ordered, start: ordered ? Number.parseInt(line.trim(), 10) : 1, items });
      continue;
    }
    const paragraph: string[] = [];
    while (index < lines.length && lines[index]!.trim() !== '' && !FENCE.test(lines[index]!) && !HEADING.test(lines[index]!) && !BULLET.test(lines[index]!) && !NUMBERED.test(lines[index]!) && !tableAt(lines, index)) {
      paragraph.push(lines[index]!);
      index += 1;
    }
    blocks.push({ kind: 'paragraph', lines: paragraph });
  }
  return blocks;
}

// Inline code first (its content is literal), then bold, then emphasis with asterisks only: an underscore belongs to identifiers.
const INLINE = /`([^`\n]+)`|\*\*(?=\S)([^\n]+?)(?<=\S)\*\*|\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*/g;

export function tutorPlainText(text: string): string {
  function plain(line: string): string {
    return line.replace(/\[([^\]\n]+)\]\(https?:\/\/[^)\s]+\)/g, '$1')
      .replace(INLINE, (_, code, bold, emphasis) => code ?? plain(bold ?? emphasis));
  }
  return markdownBlocks(text.normalize('NFC').replace(/[\p{Bidi_Control}\u00ad\u200b]/gu, '')).map((block) => {
    switch (block.kind) {
      case 'code': return block.lines.join('\n');
      case 'heading': return plain(block.text);
      case 'list': return block.items.map(plain).join('\n');
      case 'table': return [block.head, ...block.rows].map((row) => row.map(plain).join(' | ')).join('\n');
      case 'paragraph': return plain(block.lines.join('\n'));
    }
  }).join('\n');
}

function inline(text: string, keyBase: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const start = match.index;
    if (start > last) nodes.push(text.slice(last, start));
    const key = `${keyBase}:${start}`;
    if (match[1] !== undefined) nodes.push(<code key={key}>{match[1]}</code>);
    else if (match[2] !== undefined) nodes.push(<strong key={key}>{inline(match[2], key)}</strong>);
    else nodes.push(<em key={key}>{inline(match[3]!, key)}</em>);
    last = start + match[0].length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

export function TutorMarkdown({ text, literalParagraph = false }: { text: string; literalParagraph?: boolean }) {
  const blocks = markdownBlocks(text);
  if (literalParagraph && blocks.length === 1 && blocks[0]?.kind === 'paragraph') {
    return <span style={{ whiteSpace: 'pre-wrap' }}>{text}</span>;
  }
  return <div className="tutor-markdown">{blocks.map((block, index) => {
    if (block.kind === 'code') return <pre key={index} tabIndex={0}><code>{block.lines.join('\n')}</code></pre>;
    if (block.kind === 'heading') return <p key={index} className="tutor-markdown-heading">{inline(block.text, String(index))}</p>;
    if (block.kind === 'list') {
      const items = block.items.map((item, position) => <li key={position}>{inline(item, `${index}:${position}`)}</li>);
      return block.ordered ? <ol key={index} start={block.start}>{items}</ol> : <ul key={index}>{items}</ul>;
    }
    // A wide table scrolls sideways inside its own region, which the keyboard can reach.
    if (block.kind === 'table') return <div key={index} className="tutor-markdown-table" role="region" aria-label="Tabella" tabIndex={0}><table>
      <thead><tr>{block.head.map((cell, column) => <th key={column} scope="col">{inline(cell, `${index}:h${column}`)}</th>)}</tr></thead>
      <tbody>{block.rows.map((row, position) => <tr key={position}>{row.map((cell, column) => <td key={column}>{inline(cell, `${index}:${position}:${column}`)}</td>)}</tr>)}</tbody>
    </table></div>;
    return <p key={index}>{inline(block.lines.join('\n'), String(index))}</p>;
  })}</div>;
}

/** One line of the Tutor's or an exercise's text inside a phrasing element (a heading, a quotation): bold, emphasis and inline code only. */
export function InlineMarkdown({ text }: { text: string }) {
  return <>{inline(text, 'inline')}</>;
}

/**
 * A text split into its first paragraph and what follows it: an exercise's question is its heading, and the schema, the list or the
 * code under it are blocks of their own. `lead` is empty when the text opens with a block.
 */
export function leadParagraph(text: string): { lead: string; rest: string } {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let start = 0;
  while (start < lines.length && lines[start]!.trim() === '') start += 1;
  let end = start;
  while (end < lines.length && lines[end]!.trim() !== '' && ![FENCE, HEADING, BULLET, NUMBERED].some((block) => block.test(lines[end]!)) && !tableAt(lines, end)) end += 1;
  return { lead: lines.slice(start, end).join(' '), rest: lines.slice(end).join('\n').trim() };
}
