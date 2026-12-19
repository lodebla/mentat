import type { Element } from 'domhandler';
import type { DocumentBuilder } from './notebook-import-document';
import { findElement, findElements, parseXml, plainText, walkDom, type DomVisitor } from './notebook-import-html';
import { resolveMember, type ZipArchive } from './notebook-import-zip';

const IGNORED: Record<string, true> = {
  'office:annotation': true, 'office:annotation-end': true, 'text:tracked-changes': true, 'text:sequence-decls': true,
  'text:variable-decls': true, 'text:user-field-decls': true, 'office:forms': true, 'table:table-columns': true,
  'table:table-column': true, 'draw:image': true, 'draw:object': true, 'draw:object-ole': true, 'svg:title': true, 'svg:desc': true,
  'presentation:notes': true, 'office:scripts': true, 'office:event-listeners': true, 'text:note': true,
};

/** The formula of an embedded object, as its source annotation (StarMath or TeX), if any. */
function formula(zip: ZipArchive, href: string): string | undefined {
  const member = resolveMember('content.xml', `${href.replace(/\/$/, '')}/content.xml`);
  const xml = member === undefined ? undefined : zip.readText(member);
  if (xml === undefined) return undefined;
  const annotation = findElement(parseXml(xml).children, 'annotation', 'math:annotation');
  const value = annotation ? plainText(annotation.children).trim() : '';
  return value === '' ? undefined : value;
}

/**
 * OpenDocument text, spreadsheet and presentation (.odt, .ods, .odp and their templates): paragraphs, headings, lists,
 * tables and sheets (repeated cells never expanded), slides, pictures, formulas as their source and notes at the end.
 */
export function appendOdf(builder: DocumentBuilder, zip: ZipArchive): void {
  const xml = zip.readText('content.xml');
  if (xml === undefined) return;
  const body = findElement(parseXml(xml).children, 'office:body');
  if (!body) return;
  const spreadsheet = findElement(body.children, 'office:spreadsheet') !== undefined;
  let inParagraph = 0;
  let lists = 0;
  let marked = false;
  let slides = 0;
  const cells: number[] = [];
  const cellParagraphs: number[] = [];
  const notes: { label: string; body: Element }[] = [];
  const frame = (element: Element) => {
    const label = plainText(findElement(element.children, 'svg:title', 'svg:desc')?.children ?? []);
    for (const image of findElements(element.children, 'draw:image')) {
      const href = image.attribs['xlink:href'];
      const member = href === undefined ? undefined : resolveMember('content.xml', href);
      const bytes = member === undefined ? undefined : zip.read(member);
      if (bytes) {
        builder.image(bytes, label);
        // The first readable rendition is enough: the others are fallbacks of the same picture.
        break;
      }
    }
    for (const object of findElements(element.children, 'draw:object')) {
      const source = object.attribs['xlink:href'] === undefined ? undefined : formula(zip, object.attribs['xlink:href']);
      if (source !== undefined) builder.text(`$${source}$`);
    }
  };
  const visitor: DomVisitor = {
    enter(element) {
      const name = element.name;
      if (IGNORED[name] === true) {
        if (name === 'text:note') {
          const citation = plainText(findElement(element.children, 'text:note-citation')?.children ?? []).trim() || String(notes.length + 1);
          const noteBody = findElement(element.children, 'text:note-body');
          if (noteBody) notes.push({ label: citation, body: noteBody });
          builder.text(`[${citation}]`);
        }
        return false;
      }
      switch (name) {
        case 'text:h': case 'text:p': {
          inParagraph += 1;
          const count = cellParagraphs.at(-1);
          if (count !== undefined) {
            if (count > 0) builder.text(' ');
            cellParagraphs[cellParagraphs.length - 1] = count + 1;
          } else if (marked) {
            marked = false;
          } else {
            builder.break(name === 'text:p' && lists > 0 ? 1 : 2);
          }
          return true;
        }
        case 'text:list': lists += 1; return true;
        case 'text:list-item': case 'text:list-header':
          builder.break(1);
          builder.text(`${'  '.repeat(Math.min(Math.max(lists - 1, 0), 8))}• `);
          marked = true;
          return true;
        case 'text:s':
          builder.text(' '.repeat(Math.min(Math.max(Number.parseInt(element.attribs['text:c'] ?? '1', 10) || 1, 1), 100)));
          return false;
        case 'text:tab': builder.text('\t'); return false;
        case 'text:line-break': builder.text('\n'); return false;
        case 'draw:frame': frame(element); return true;
        case 'draw:page':
          slides += 1;
          builder.break(2);
          builder.text(`Diapositiva ${slides}`);
          builder.break(2);
          return true;
        case 'table:table':
          builder.break(2);
          if (spreadsheet) {
            builder.text(`Foglio: ${element.attribs['table:name'] ?? ''}`);
            builder.break(2);
          }
          return true;
        case 'table:table-row': builder.break(1); cells.push(0); return true;
        case 'table:table-cell': case 'table:covered-table-cell': {
          const count = cells.at(-1);
          if (count !== undefined) {
            if (count > 0) builder.text('\t');
            cells[cells.length - 1] = count + 1;
          }
          cellParagraphs.push(0);
          return true;
        }
        default: return true;
      }
    },
    leave(element) {
      switch (element.name) {
        case 'text:h': case 'text:p': inParagraph -= 1; break;
        case 'text:list': lists -= 1; break;
        case 'table:table': builder.break(2); break;
        case 'table:table-row': cells.pop(); builder.break(1); break;
        case 'table:table-cell': case 'table:covered-table-cell': cellParagraphs.pop(); break;
        default: break;
      }
    },
    text(value) {
      // Inside paragraphs whitespace runs collapse to one space, as ODF prescribes; elsewhere it is indentation.
      if (inParagraph > 0) builder.text(value.replace(/[ \t\r\n]+/g, ' '));
    },
  };
  walkDom(body.children, visitor);
  if (notes.length === 0) return;
  builder.break(2);
  builder.text('Note');
  for (let index = 0; index < notes.length; index += 1) {
    const note = notes[index]!;
    builder.break(2);
    builder.text(`[${note.label}] `);
    marked = true;
    walkDom(note.body.children, visitor);
  }
}
