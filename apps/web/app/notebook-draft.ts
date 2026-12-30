import { PERSONAL_MARKDOWN_LIMIT, type NotebookDocument } from '@mentat/contract';

// Editor references are local to the opened copy. Accept both [kPa] and \[kPa\]
// in a caption, without turning a normal link or an escaped example into an image.
export function expandDraftImages(draft: string, images: NotebookDocument['images']): { markdown: string } | { error: string } {
  if (!draft.includes('](immagine:')) return { markdown: draft };
  const parts: string[] = [];
  let cursor = 0;
  let size = draft.length;
  let start = -1;
  let depth = 0;
  for (const match of draft.matchAll(/\\.|!\[|\[|\](?:\(immagine:([^)\r\n\]]*)\))?|[\r\n]/g)) {
    const token = match[0];
    if (token === '![') { start = match.index; depth = 0; continue; }
    if (start < 0 || token[0] === '\\') continue;
    if (token === '\n' || token === '\r') { start = -1; continue; }
    if (token === '[') { depth++; continue; }
    if (depth > 0 && match[1] === undefined) { depth--; continue; }
    const open = start;
    start = -1;
    const number = match[1];
    if (number === undefined) continue;
    const image = /^\d+$/.test(number) && images[Number(number) - 1];
    if (!image) return { error: `Il richiamo immagine:${number} non corrisponde a una figura di questa bozza. Correggilo o rimuovilo.` };
    const caption = draft.slice(open + 2, match.index);
    const label = caption === image.alt ? caption : caption.replace(/\\.|[\[\]<>]/g, (part) => part.length === 2 ? part : `\\${part}`);
    const end = match.index + token.length;
    size += label.length + image.dataUrl.length + 5 - (end - open);
    if (size > PERSONAL_MARKDOWN_LIMIT) return { error: 'Il file con le immagini è troppo grande. Riduci il testo o rimuovi qualche richiamo.' };
    parts.push(draft.slice(cursor, open), `![${label}](`, image.dataUrl, ')');
    cursor = end;
  }
  if (!parts.length) return { markdown: draft };
  parts.push(draft.slice(cursor));
  return { markdown: parts.join('') };
}
