import { DomUtils } from 'htmlparser2';
import { NotebookImportError, type DocumentBuilder } from './notebook-import-document';
import { appendHtml, findElement, localName, parseHtml, parseXml, plainText } from './notebook-import-html';
import { resolveMember, type ZipArchive } from './notebook-import-zip';

const CONTENT_TYPES: Record<string, true> = { 'application/xhtml+xml': true, 'text/html': true };

/** EPUB 2 and 3: the spine documents in reading order, with their images from the archive; returns the book title. */
export function appendEpub(builder: DocumentBuilder, zip: ZipArchive): string | undefined {
  const container = zip.readText('META-INF/container.xml');
  const rootfile = container === undefined ? undefined : findElement(parseXml(container).children, 'rootfile');
  const packagePath = rootfile?.attribs['full-path'];
  const packageXml = packagePath === undefined ? undefined : zip.readText(packagePath);
  if (packagePath === undefined || packageXml === undefined) throw new NotebookImportError('L’EPUB non indica il proprio contenuto: il file è danneggiato.');
  const encryption = zip.readText('META-INF/encryption.xml');
  if (encryption !== undefined && DomUtils.findAll((element) => localName(element) === 'CipherReference', parseXml(encryption).children)
    .some((reference) => /\.x?html?$/i.test(reference.attribs.URI ?? ''))) {
    throw new NotebookImportError('L’EPUB è protetto da DRM: il testo cifrato non si può importare.');
  }
  const opf = parseXml(packageXml);
  const items = new Map<string, { href: string; type: string }>();
  for (const item of DomUtils.findAll((element) => localName(element) === 'item', opf.children)) {
    if (item.attribs.id && item.attribs.href) items.set(item.attribs.id, { href: item.attribs.href, type: item.attribs['media-type'] ?? '' });
  }
  const title = DomUtils.findOne((element) => element.name === 'dc:title', opf.children);
  for (const reference of DomUtils.findAll((element) => localName(element) === 'itemref', opf.children)) {
    const item = items.get(reference.attribs.idref ?? '');
    if (!item || CONTENT_TYPES[item.type] !== true) continue;
    const path = resolveMember(packagePath, item.href);
    const html = path === undefined ? undefined : zip.readText(path);
    if (path === undefined || html === undefined) continue;
    const document = parseHtml(html);
    const body = DomUtils.findOne((element) => element.name === 'body', document.children);
    builder.break(2);
    appendHtml(builder, body ? [body] : document.children, {
      resolveImage: (src) => {
        const member = resolveMember(path, src);
        return member === undefined ? undefined : zip.read(member);
      },
    });
  }
  return title ? plainText(title.children) : undefined;
}
