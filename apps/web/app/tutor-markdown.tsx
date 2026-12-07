import type { ReactNode } from 'react';

/**
 * The Tutor writes light Markdown (bold, inline code, lists, code blocks): it is rendered as text elements only, never as HTML, so a
 * message cannot inject markup. What is not recognised stays as written.
 */
type Block =
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'code'; lines: string[] }
  | { kind: 'list'; ordered: boolean; start: number; items: string[] }
  | { kind: 'heading'; text: string };

const BULLET = /^\s{0,3}[-*•]\s+(.*)$/;
const NUMBERED = /^\s{0,3}(?:\d{1,3})[.)]\s+(.*)$/;
const HEADING = /^\s{0,3}#{1,6}\s+(.*)$/;
const FENCE = /^\s{0,3}```/;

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
    while (index < lines.length && lines[index]!.trim() !== '' && !FENCE.test(lines[index]!) && !HEADING.test(lines[index]!) && !BULLET.test(lines[index]!) && !NUMBERED.test(lines[index]!)) {
      paragraph.push(lines[index]!);
      index += 1;
    }
    blocks.push({ kind: 'paragraph', lines: paragraph });
  }
  return blocks;
}

// Inline code first (its content is literal), then bold, then emphasis with asterisks only: an underscore belongs to identifiers.
const INLINE = /`([^`\n]+)`|\*\*(?=\S)([^\n]+?)(?<=\S)\*\*|\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*/g;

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

export function TutorMarkdown({ text }: { text: string }) {
  return <div className="tutor-markdown">{markdownBlocks(text).map((block, index) => {
    if (block.kind === 'code') return <pre key={index} tabIndex={0}><code>{block.lines.join('\n')}</code></pre>;
    if (block.kind === 'heading') return <p key={index} className="tutor-markdown-heading">{inline(block.text, String(index))}</p>;
    if (block.kind === 'list') {
      const items = block.items.map((item, position) => <li key={position}>{inline(item, `${index}:${position}`)}</li>);
      return block.ordered ? <ol key={index} start={block.start}>{items}</ol> : <ul key={index}>{items}</ul>;
    }
    return <p key={index}>{inline(block.lines.join('\n'), String(index))}</p>;
  })}</div>;
}
