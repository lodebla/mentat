import type { Readable } from 'node:stream';
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync, zstdDecompressSync } from 'node:zlib';
import { egressGet, EgressError, testEgressBoundary, type EgressErrorCode, type EgressResponse } from '@mentat/egress';
import type { NotebookImport } from '@mentat/contract';
import {
  ascii, cleanText, dataUrlBytes, decodeText, DocumentBuilder, documentTitle, looksBinary, MAX_INPUT_BYTES, NotebookImportError, sniffImage,
  type ImportedDocument,
} from './notebook-import-document';
import { appendEpub } from './notebook-import-epub';
import { appendHtml, htmlTitle, mainContent, parseHtml } from './notebook-import-html';
import { appendIpynb } from './notebook-import-ipynb';
import { appendMarkdown, markdownTitle, parseMarkdown } from './notebook-import-markdown';
import { appendOdf } from './notebook-import-odf';
import { appendDocx, appendPptx, appendXlsx } from './notebook-import-ooxml';
import { appendPdf } from './notebook-import-pdf';
import { appendRtf } from './notebook-import-rtf';
import { ZipArchive } from './notebook-import-zip';

export { IMAGE_PLACEHOLDER, MAX_IMAGE_DATA_URL_CHARACTERS, MAX_INPUT_BYTES, MAX_TEXT_CHARACTERS, NotebookImportError } from './notebook-import-document';

/** The whole download of a URL, DNS and redirects included. */
export const NOTEBOOK_URL_TIMEOUT_MS = 20_000;

const MARKDOWN_EXTENSIONS: Record<string, true> = { md: true, markdown: true, mdown: true, mkd: true, mkdn: true, mdx: true, rmd: true, qmd: true };
const HTML_EXTENSIONS: Record<string, true> = { html: true, htm: true, xhtml: true, xht: true, shtml: true };
const CODE_EXTENSIONS: Record<string, true> = Object.fromEntries((
  'js mjs cjs jsx ts mts cts tsx py pyi rb go rs java kt kts scala swift c h cc cpp cxx hpp hh cs fs php pl pm r jl lua dart ex exs erl hs'
  + ' clj cljs elm ml mli nim zig v sol sh bash zsh fish ps1 bat cmd sql graphql gql proto css scss sass less vue svelte astro json jsonc'
  + ' json5 ndjson yaml yml toml ini cfg conf properties env xml xsd xsl csv tsv tex sty cls bib dockerfile makefile cmake gradle tf hcl'
  + ' nix diff patch'
).split(' ').map((extension) => [extension, true] as const));

const IMAGE_FORMATS_MESSAGE = 'Questo formato di immagine non è supportato: usa PNG, JPEG, WebP o GIF.';

type Extracted = { format: string; text: string; images: ImportedDocument['images']; title?: string | undefined };
type Hints = { readonly name: string; readonly mediaType?: string; readonly charset?: string };

function extension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : base.toLowerCase();
}

/** Text with Markdown images embedded as `data:` URLs turned into images: base64 never stays in the text. */
function appendPlainText(builder: DocumentBuilder, text: string): void {
  const embedded = /!\[([^\]\n]{0,1000})\]\(\s*(data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+?)\s*\)/gi;
  let last = 0;
  for (const match of text.matchAll(embedded)) {
    const bytes = dataUrlBytes(match[2]!);
    if (!bytes) continue;
    builder.text(text.slice(last, match.index));
    builder.image(bytes, match[1]!);
    last = match.index + match[0].length;
  }
  builder.text(text.slice(last));
}

const ODF_FORMATS: Record<string, string> = { text: 'odt', spreadsheet: 'ods', presentation: 'odp', graphics: 'odg' };

/** The format of a ZIP container: EPUB, OpenDocument (`odt`, `ods`, `odp`, `odg`) or Office Open XML. */
function zipFormat(zip: ZipArchive): string {
  const mimetype = zip.has('mimetype') ? zip.readText('mimetype')?.trim() : undefined;
  if (mimetype === 'application/epub+zip' || (mimetype === undefined && zip.has('META-INF/container.xml') && !zip.has('content.xml'))) return 'epub';
  const odf = /^application\/vnd\.oasis\.opendocument\.(text|spreadsheet|presentation|graphics)(?:-template|-master)?$/.exec(mimetype ?? '')?.[1];
  if (odf !== undefined && ODF_FORMATS[odf] !== undefined) return ODF_FORMATS[odf];
  if (mimetype?.startsWith('application/vnd.oasis.opendocument.')) throw new NotebookImportError('Questo tipo di documento OpenDocument non è supportato: sono ammessi testi, fogli di calcolo, presentazioni e disegni.');
  if (zip.has('word/document.xml')) return 'docx';
  if (zip.has('ppt/presentation.xml')) return 'pptx';
  if (zip.has('xl/workbook.xml')) return 'xlsx';
  throw new NotebookImportError('Gli archivi ZIP non sono supportati: importa i documenti uno alla volta.');
}

function refuseBinary(bytes: Uint8Array, ext: string): void {
  const head = ascii(bytes, 0, 16);
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) {
    throw new NotebookImportError('I documenti di Office 97-2003 (.doc, .xls, .ppt) non sono supportati: salvali come DOCX, XLSX, PPTX o PDF.');
  }
  if (head.startsWith('BM') || head.startsWith('II*\0') || head.startsWith('MM\0*') || /^....ftyp(heic|heix|heif|mif1|avif|avis)/s.test(head)
    || head.startsWith('\0\0\x01\0') || ext === 'svg' || ext === 'svgz') {
    throw new NotebookImportError(IMAGE_FORMATS_MESSAGE);
  }
}

/** Recognises the format by content first, the name and media type only for text, and extracts it. */
async function extract(bytes: Uint8Array, hints: Hints): Promise<Extracted> {
  if (bytes.length === 0) throw new NotebookImportError('Il file è vuoto.');
  if (bytes.length > MAX_INPUT_BYTES) throw new NotebookImportError('Il documento supera il limite di 20 MiB.');
  const builder = new DocumentBuilder();
  const ext = extension(hints.name);
  const done = (format: string, title?: string): Extracted => ({ format, ...builder.finish(), title });

  if (ascii(bytes, 0, 1024).includes('%PDF-')) {
    const title = await appendPdf(builder, bytes);
    return done('pdf', title);
  }
  if (sniffImage(bytes)) {
    builder.image(bytes, hints.name);
    return done('image');
  }
  if (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) {
    const zip = new ZipArchive(bytes);
    const format = zipFormat(zip);
    if (format === 'epub') return done(format, appendEpub(builder, zip));
    if (format === 'docx') appendDocx(builder, zip);
    else if (format === 'pptx') appendPptx(builder, zip);
    else if (format === 'xlsx') appendXlsx(builder, zip);
    else appendOdf(builder, zip);
    return done(format);
  }
  refuseBinary(bytes, ext);
  const text = decodeText(bytes, hints.charset ?? (HTML_EXTENSIONS[ext] === true || hints.mediaType?.includes('html') ? metaCharset(bytes) : undefined));
  if (looksBinary(text)) throw new NotebookImportError('Formato non supportato: il file non è un documento di testo riconosciuto.');
  if (/^\s*\{\\rtf/.test(text)) {
    appendRtf(builder, text);
    return done('rtf');
  }
  const mediaType = hints.mediaType ?? '';
  if (ext === 'ipynb') {
    appendIpynb(builder, text);
    return done('ipynb');
  }
  if (mediaType === 'text/html' || mediaType === 'application/xhtml+xml' || HTML_EXTENSIONS[ext] === true
    || (mediaType === '' && /^\s*(<!--[\s\S]*?-->\s*)*<(!doctype\s+html|html[\s>])/i.test(text.slice(0, 4096)))) {
    const document = parseHtml(text);
    appendHtml(builder, mainContent(document));
    return done('html', htmlTitle(document));
  }
  if (mediaType === 'text/markdown' || mediaType === 'text/x-markdown' || MARKDOWN_EXTENSIONS[ext] === true) {
    const root = parseMarkdown(text);
    appendMarkdown(builder, root);
    return done('markdown', markdownTitle(root));
  }
  appendPlainText(builder, text);
  return done(CODE_EXTENSIONS[ext] === true ? 'code' : 'text');
}

/** The charset an HTML document declares in its first bytes. */
function metaCharset(bytes: Uint8Array): string | undefined {
  return /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(Buffer.from(bytes.subarray(0, 4096)).toString('latin1'))?.[1];
}

/** A file name without its extension, as a title. */
function baseName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

const EGRESS_MESSAGES: Record<EgressErrorCode, string> = {
  invalid_url: 'L’indirizzo non è valido.',
  scheme_not_https: 'Sono ammessi solo indirizzi https.',
  credentials_in_url: 'L’indirizzo non può contenere nome utente o password.',
  port_not_allowed: 'Sono ammessi solo indirizzi https sulla porta standard (443).',
  host_not_allowed: 'Questo sito non è ammesso.',
  dns_failed: 'Il sito non esiste o il suo nome non si risolve.',
  address_blocked: 'L’indirizzo porta a una rete privata o riservata: non è ammesso.',
  insecure_redirect: 'Il sito reindirizza a un indirizzo non sicuro (http).',
  invalid_redirect: 'Il sito ha risposto con un reindirizzamento non valido.',
  too_many_redirects: 'Il sito ha fatto troppi reindirizzamenti.',
  connect_failed: 'Il sito non è raggiungibile.',
  aborted: `Il download ha superato ${NOTEBOOK_URL_TIMEOUT_MS / 1000} secondi.`,
};

/** The body as sent, at most {@link MAX_INPUT_BYTES}; the stream is destroyed past the limit or at the deadline. */
async function readBody(body: Readable, signal: AbortSignal): Promise<Buffer> {
  const stop = () => body.destroy();
  signal.addEventListener('abort', stop, { once: true });
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      size += buffer.length;
      if (size > MAX_INPUT_BYTES) {
        body.destroy();
        throw new NotebookImportError('Il documento supera il limite di 20 MiB.');
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (error instanceof NotebookImportError) throw error;
    throw new NotebookImportError(signal.aborted ? EGRESS_MESSAGES.aborted : 'Il download si è interrotto prima della fine.');
  } finally {
    signal.removeEventListener('abort', stop);
  }
  if (signal.aborted) throw new NotebookImportError(EGRESS_MESSAGES.aborted);
  return Buffer.concat(chunks);
}

/** Undoes the HTTP content coding with the same 20 MiB limit on the decoded size. */
function decodeContent(bytes: Buffer, coding: string): Buffer {
  const options = { maxOutputLength: MAX_INPUT_BYTES };
  try {
    switch (coding) {
      case '': case 'identity': return bytes;
      case 'gzip': case 'x-gzip': return gunzipSync(bytes, options);
      case 'br': return brotliDecompressSync(bytes, options);
      case 'zstd': return zstdDecompressSync(bytes, options);
      case 'deflate':
        // Servers send both the zlib wrapper the standard names and bare deflate.
        try {
          return inflateSync(bytes, options);
        } catch (error) {
          if (error instanceof RangeError) throw error;
          return inflateRawSync(bytes, options);
        }
      default: break;
    }
  } catch (error) {
    if (error instanceof RangeError) throw new NotebookImportError('Il documento, decompresso, supera il limite di 20 MiB.');
    throw new NotebookImportError('Il sito ha inviato un contenuto compresso danneggiato.');
  }
  throw new NotebookImportError(`Il sito usa una compressione non supportata («${coding}»).`);
}

async function download(url: URL): Promise<{ response: EgressResponse; bytes: Buffer }> {
  const signal = AbortSignal.timeout(NOTEBOOK_URL_TIMEOUT_MS);
  const { promise: timedOut, reject } = Promise.withResolvers<never>();
  signal.addEventListener('abort', () => reject(new NotebookImportError(EGRESS_MESSAGES.aborted)), { once: true });
  timedOut.catch(() => undefined);
  let response: EgressResponse;
  try {
    // The DNS lookup cannot be cancelled: the race keeps it inside the same deadline.
    response = await Promise.race([egressGet(url, {
      // Any public https site: egress refuses private, reserved and non-https addresses at every hop.
      hostPolicy: () => ({ allow: true }),
      signal,
      headers: () => ({
        accept: 'text/html,application/xhtml+xml,application/pdf,text/markdown,text/plain;q=0.9,*/*;q=0.5',
        'accept-encoding': 'gzip, deflate, br',
      }),
      ...testEgressBoundary(),
    }), timedOut]);
  } catch (error) {
    if (error instanceof NotebookImportError) throw error;
    if (error instanceof EgressError) throw new NotebookImportError(EGRESS_MESSAGES[error.code]);
    throw new NotebookImportError(EGRESS_MESSAGES.connect_failed);
  }
  if (response.status !== 200) {
    response.body.destroy();
    throw new NotebookImportError(`Il sito ha risposto con HTTP ${response.status}: il documento non è disponibile.`);
  }
  const declared = Number(response.headers['content-length'] ?? Number.NaN);
  if (declared > MAX_INPUT_BYTES) {
    response.body.destroy();
    throw new NotebookImportError('Il documento supera il limite di 20 MiB.');
  }
  const body = await Promise.race([readBody(response.body, signal), timedOut]);
  const coding = String(response.headers['content-encoding'] ?? '').trim().toLowerCase();
  return { response, bytes: decodeContent(body, coding) };
}

async function fromUrl(address: string): Promise<ImportedDocument> {
  let url: URL;
  try {
    url = new URL(address.trim());
  } catch {
    throw new NotebookImportError(EGRESS_MESSAGES.invalid_url);
  }
  if (url.protocol !== 'https:') throw new NotebookImportError(EGRESS_MESSAGES.scheme_not_https);
  url.hash = '';
  const { response, bytes } = await download(url);
  const finalUrl = new URL(response.finalUrl);
  let name = '';
  try {
    name = decodeURIComponent(finalUrl.pathname.split('/').pop() ?? '');
  } catch {
    name = finalUrl.pathname.split('/').pop() ?? '';
  }
  const contentType = String(response.headers['content-type'] ?? '').toLowerCase();
  const [mediaType = '', ...parameters] = contentType.split(';').map((part) => part.trim());
  const charset = parameters.find((parameter) => parameter.startsWith('charset='))?.slice('charset='.length).replace(/^"|"$/g, '');
  const extracted = await extract(bytes, { name, mediaType, ...(charset ? { charset } : {}) });
  return {
    title: documentTitle([extracted.title, baseName(name), finalUrl.hostname]),
    format: extracted.format,
    url: finalUrl.href,
    text: extracted.text,
    images: extracted.images,
  };
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * Imports a document into the notebook: an uploaded file, a public https page or file, or pasted text. Returns its
 * canonical readable text, with one U+FFFC per image at the image's `offset`, and the images as PNG, JPEG, WebP or GIF
 * `data:` URLs. Expected refusals are {@link NotebookImportError}s with an Italian message for the learner.
 */
export async function importNotebookDocument(input: NotebookImport): Promise<ImportedDocument> {
  if (input.kind === 'text') {
    const builder = new DocumentBuilder();
    appendPlainText(builder, input.text);
    return { title: documentTitle([input.title]), format: 'text', ...builder.finish() };
  }
  if (input.kind === 'url') return fromUrl(input.url);
  const encoded = input.contentBase64.replace(/\s+/g, '');
  if (!BASE64.test(encoded) || encoded.length % 4 === 1) throw new NotebookImportError('Il contenuto del file non è codificato correttamente.');
  if (Math.floor((encoded.length * 3) / 4) > MAX_INPUT_BYTES + 2) throw new NotebookImportError('Il documento supera il limite di 20 MiB.');
  const bytes = Buffer.from(encoded, 'base64');
  const name = cleanText(input.name);
  const extracted = await extract(bytes, { name });
  return { title: documentTitle([baseName(name), extracted.title]), format: extracted.format, text: extracted.text, images: extracted.images };
}
