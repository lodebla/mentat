import type { ChildNode, Element } from 'domhandler';
import { isTag } from 'domhandler';
import { appendLink, type DocumentBuilder } from './notebook-import-document';
import { findElement, findElements, localName, parseXml, plainText, walkDom, type DomVisitor } from './notebook-import-html';
import { resolveMember, type ZipArchive } from './notebook-import-zip';

type Relationship = { readonly type: string; readonly target: string | undefined; readonly href?: string };

function relationships(zip: ZipArchive, part: string): Map<string, Relationship> {
  const slash = part.lastIndexOf('/');
  const xml = zip.readText(`${part.slice(0, slash + 1)}_rels/${part.slice(slash + 1)}.rels`);
  const found = new Map<string, Relationship>();
  if (xml === undefined) return found;
  for (const element of findElements(parseXml(xml).children, 'Relationship')) {
    const { Id: id, Type: type = '', Target: target = '', TargetMode: mode } = element.attribs;
    if (!id) continue;
    if (mode === 'External') {
      if (type.endsWith('/hyperlink')) found.set(id, { type, target: undefined, href: target });
    } else found.set(id, { type, target: resolveMember(part, target) });
  }
  return found;
}

const byType = (rels: Map<string, Relationship>, suffix: string) => [...rels.values()].find((rel) => rel.type.endsWith(suffix))?.target;

function mainPart(zip: ZipArchive, fallback: string): string {
  return byType(relationships(zip, ''), '/officeDocument') ?? fallback;
}

const IGNORED = flags(
  'w:pPr w:rPr w:sectPr w:tblPr w:trPr w:tcPr w:tblGrid w:del w:delText w:instrText w:commentReference w:moveFrom w:annotationRef'
  + ' a:pPr a:rPr a:endParaRPr a:bodyPr a:lstStyle p:spPr p:style p:nvSpPr p:nvGrpSpPr p:grpSpPr a:tblPr a:tblGrid mc:Fallback',
);

function flags(names: string): Record<string, true> {
  return Object.fromEntries(names.split(' ').map((name) => [name, true] as const));
}

type Notes = { readonly elements: Map<string, Element>; readonly cited: { label: string; element: Element }[] };

type OoxmlWalker = {
  walk(nodes: readonly ChildNode[]): void;
  continueLine(): void;
};

function ooxmlWalker(builder: DocumentBuilder, zip: ZipArchive, rels: Map<string, Relationship>, notes?: Notes): OoxmlWalker {
  let inText = 0;
  let marked = false;
  const cells: number[] = [];
  const cellParagraphs: number[] = [];
  const image = (container: Element) => {
    const alt = findElement(container.children, 'wp:docPr', 'p:cNvPr', 'pic:cNvPr');
    const label = alt?.attribs.descr || alt?.attribs.title || '';
    for (const blip of findElements(container.children, 'a:blip', 'v:imagedata')) {
      const target = rels.get(blip.attribs['r:embed'] ?? blip.attribs['r:id'] ?? '')?.target;
      const bytes = target === undefined ? undefined : zip.read(target);
      if (bytes) builder.image(bytes, label);
    }
  };
  const visitor: DomVisitor = {
    enter(element) {
      const name = element.name;
      if (IGNORED[name] === true) return false;
      switch (name) {
        case 'mc:AlternateContent': {
          const choice = findElement(element.children, 'mc:Choice');
          if (choice) walkDom(choice.children, visitor);
          return false;
        }
        case 'w:p': case 'a:p': {
          if (cellParagraphs.length > 0) {
            const count = cellParagraphs[cellParagraphs.length - 1]!;
            if (count > 0) builder.text(' ');
            cellParagraphs[cellParagraphs.length - 1] = count + 1;
            return true;
          }
          if (marked) {
            marked = false;
            return true;
          }
          const numbering = name === 'w:p' ? findElement(findElement(element.children, 'w:pPr')?.children ?? [], 'w:numPr') : undefined;
          if (numbering) {
            builder.break(1);
            const level = Number.parseInt(findElement(numbering.children, 'w:ilvl')?.attribs['w:val'] ?? '0', 10) || 0;
            builder.text(`${'  '.repeat(Math.min(level, 8))}• `);
          } else {
            builder.break(name === 'a:p' ? 1 : 2);
          }
          return true;
        }
        case 'm:oMath': builder.text('$'); return true;
        case 'm:num': builder.text('\\frac{'); return true;
        case 'm:den': builder.text('{'); return true;
        case 'm:sup': builder.text('^{'); return true;
        case 'm:sub': builder.text('_{'); return true;
        case 'm:rad': {
          const degree = element.children.find((child) => isTag(child) && child.name === 'm:deg');
          const index = degree && isTag(degree) ? plainText(degree.children).trim() : '';
          builder.text(index ? `\\sqrt[${index}]{` : '\\sqrt{');
          return true;
        }
        case 'm:deg': return false;
        case 'w:t': case 'a:t': case 'm:t':
          inText += 1;
          return true;
        case 'w:tab': case 'w:ptab':
          builder.text('\t');
          return false;
        case 'w:br': case 'w:cr': case 'a:br':
          if (element.attribs['w:type'] === 'page') builder.break(2); else builder.text('\n');
          return false;
        case 'w:noBreakHyphen':
          builder.text('-');
          return false;
        case 'w:drawing': case 'w:pict': case 'w:object':
          image(element);
          return true;
        case 'p:pic':
          image(element);
          return false;
        case 'p:sp': case 'p:graphicFrame':
          builder.break(2);
          return true;
        case 'w:tbl': case 'a:tbl':
          builder.break(2);
          return true;
        case 'w:tr': case 'a:tr':
          builder.break(1);
          cells.push(0);
          return true;
        case 'w:tc': case 'a:tc': {
          const count = cells.at(-1);
          if (count !== undefined) {
            if (count > 0) builder.text('\t');
            cells[cells.length - 1] = count + 1;
          }
          cellParagraphs.push(0);
          return true;
        }
        case 'w:footnoteReference': case 'w:endnoteReference': {
          const id = element.attribs['w:id'] ?? '';
          const note = notes?.elements.get(`${name === 'w:footnoteReference' ? 'f' : 'e'}${id}`);
          if (note && notes) {
            const label = String(notes.cited.length + 1);
            notes.cited.push({ label, element: note });
            builder.text(`[${label}]`);
          }
          return false;
        }
        default:
          return true;
      }
    },
    leave(element) {
      switch (element.name) {
        case 'w:hyperlink': {
          const href = rels.get(element.attribs['r:id'] ?? '')?.href;
          if (href) appendLink(builder, href, plainText(element.children));
          break;
        }
        case 'm:oMath': builder.text('$'); break;
        case 'm:num': case 'm:den': case 'm:sup': case 'm:sub': case 'm:rad': builder.text('}'); break;
        case 'w:t': case 'a:t': case 'm:t': inText -= 1; break;
        case 'w:tbl': case 'a:tbl': case 'p:sp': case 'p:graphicFrame': builder.break(2); break;
        case 'w:tr': case 'a:tr': cells.pop(); builder.break(1); break;
        case 'w:tc': case 'a:tc': cellParagraphs.pop(); break;
        default: break;
      }
    },
    text(value) {
      if (inText > 0) builder.text(value);
    },
  };
  return {
    walk: (nodes) => walkDom(nodes, visitor),
    continueLine: () => { marked = true; },
  };
}

export function appendDocx(builder: DocumentBuilder, zip: ZipArchive): void {
  const part = mainPart(zip, 'word/document.xml');
  const xml = zip.readText(part);
  if (xml === undefined) return;
  const rels = relationships(zip, part);
  const notes: Notes = { elements: new Map(), cited: [] };
  for (const [kind, suffix, tag] of [['f', '/footnotes', 'w:footnote'], ['e', '/endnotes', 'w:endnote']] as const) {
    const notesPart = byType(rels, suffix);
    const notesXml = notesPart === undefined ? undefined : zip.readText(notesPart);
    if (notesXml === undefined) continue;
    for (const note of findElements(parseXml(notesXml).children, tag)) {
      if (note.attribs['w:type'] === undefined || note.attribs['w:type'] === 'normal') notes.elements.set(`${kind}${note.attribs['w:id'] ?? ''}`, note);
    }
  }
  const walker = ooxmlWalker(builder, zip, rels, notes);
  const body = findElement(parseXml(xml).children, 'w:body');
  if (body) walker.walk(body.children);
  if (notes.cited.length === 0) return;
  builder.break(2);
  builder.text('Note');
  for (let index = 0; index < notes.cited.length; index += 1) {
    const { label, element } = notes.cited[index]!;
    builder.break(2);
    builder.text(`[${label}] `);
    walker.continueLine();
    walker.walk(element.children);
  }
}

export function appendPptx(builder: DocumentBuilder, zip: ZipArchive): void {
  const part = mainPart(zip, 'ppt/presentation.xml');
  const xml = zip.readText(part);
  if (xml === undefined) return;
  const rels = relationships(zip, part);
  const slides = findElements(parseXml(xml).children, 'p:sldId').map((slide) => rels.get(slide.attribs['r:id'] ?? '')?.target);
  slides.forEach((slide, index) => {
    const slideXml = slide === undefined ? undefined : zip.readText(slide);
    if (slide === undefined || slideXml === undefined) return;
    const slideRels = relationships(zip, slide);
    builder.break(2);
    builder.text(`Diapositiva ${index + 1}`);
    builder.break(2);
    const tree = findElement(parseXml(slideXml).children, 'p:cSld');
    if (tree) ooxmlWalker(builder, zip, slideRels).walk(tree.children);
    const notesPart = byType(slideRels, '/notesSlide');
    const notesXml = notesPart === undefined ? undefined : zip.readText(notesPart);
    if (notesPart === undefined || notesXml === undefined) return;
    const bodies = findElements(parseXml(notesXml).children, 'p:sp')
      .filter((shape) => findElement(shape.children, 'p:ph')?.attribs.type === 'body');
    const text = bodies.map((shape) => plainText(findElements(shape.children, 'a:t'))).join('').trim();
    if (text === '') return;
    builder.break(2);
    builder.text('Note del relatore:');
    const notesWalker = ooxmlWalker(builder, zip, relationships(zip, notesPart));
    for (const shape of bodies) notesWalker.walk(findElements(shape.children, 'p:txBody'));
  });
}

function columnIndex(reference: string | undefined, fallback: number): number {
  const letters = /^[A-Z]+/i.exec(reference ?? '')?.[0].toUpperCase();
  if (!letters) return fallback;
  let index = 0;
  for (const letter of letters) index = index * 26 + letter.charCodeAt(0) - 64;
  return index - 1;
}

export function appendXlsx(builder: DocumentBuilder, zip: ZipArchive): void {
  const part = mainPart(zip, 'xl/workbook.xml');
  const xml = zip.readText(part);
  if (xml === undefined) return;
  const rels = relationships(zip, part);
  const stringsPart = byType(rels, '/sharedStrings');
  const stringsXml = stringsPart === undefined ? undefined : zip.readText(stringsPart);
  const strings = stringsXml === undefined ? [] : findElements(parseXml(stringsXml).children, 'si')
    .map((item) => plainText(findElements(item.children.filter((child) => !isTag(child) || child.name !== 'rPh'), 't')));
  for (const sheet of findElements(parseXml(xml).children, 'sheet')) {
    const target = rels.get(sheet.attribs['r:id'] ?? '')?.target;
    const sheetXml = target === undefined ? undefined : zip.readText(target);
    if (sheetXml === undefined) continue;
    builder.break(2);
    builder.text(`Foglio: ${sheet.attribs.name ?? ''}`);
    builder.break(2);
    for (const row of findElements(parseXml(sheetXml).children, 'row')) {
      const values: string[] = [];
      for (const cell of row.children) {
        if (!isTag(cell) || localName(cell) !== 'c') continue;
        const column = columnIndex(cell.attribs.r, values.length);
        const raw = plainText(findElements(cell.children, 'v'));
        const value = cell.attribs.t === 's' ? strings[Number.parseInt(raw, 10)] ?? ''
          : cell.attribs.t === 'inlineStr' ? plainText(findElements(cell.children, 't'))
            : cell.attribs.t === 'b' ? (raw === '1' ? 'VERO' : 'FALSO') : raw;
        if (value === '' || column > 16_384) continue;
        while (values.length < column) values.push('');
        values[column] = value;
      }
      if (values.length === 0) continue;
      builder.text(values.join('\t'));
      builder.break(1);
    }
  }
}

