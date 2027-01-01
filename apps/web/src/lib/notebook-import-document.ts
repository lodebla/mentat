import { NOTEBOOK_LIMITS, type NotebookDocument } from '@mentat/contract';

export const MAX_INPUT_BYTES = NOTEBOOK_LIMITS.fileBytes;
export const MAX_TEXT_CHARACTERS = NOTEBOOK_LIMITS.documentText;
export const MAX_IMAGE_DATA_URL_CHARACTERS = NOTEBOOK_LIMITS.imageUrls;
export const MAX_TITLE_CHARACTERS = 256;
export const IMAGE_PLACEHOLDER = '\uFFFC';

const NOTICE_RESERVE = 4_000;
const MAX_ALT_CHARACTERS = 1_000;

export type NotebookImage = NotebookDocument['images'][number];

export function appendLink(builder: DocumentBuilder, href: string | undefined, label: string, base?: URL) {
  if (!href || href.startsWith('#') || href === label.trim()) return;
  const url = URL.parse(href, base);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return;
  builder.text(` (${url.href})`);
}

export function appendCode(builder: DocumentBuilder, value: string, language?: string | null) {
  let length = 3;
  for (const match of value.matchAll(/`{3,}/g)) length = Math.max(length, match[0].length + 1);
  const fence = '`'.repeat(length);
  builder.text(`${fence}${language ?? ''}\n${value}${value.endsWith('\n') ? '' : '\n'}${fence}`);
}

export type ImportedDocument = Omit<NotebookDocument, 'sourceId' | 'version'>;

export class NotebookImportError extends Error {
  override readonly name = 'NotebookImportError';
}

export type ImageType = 'png' | 'jpeg' | 'gif' | 'webp';

export function sniffImage(bytes: Uint8Array): ImageType | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpeg';
  if (bytes.length >= 6 && ascii(bytes, 0, 6).match(/^GIF8[79]a$/)) return 'gif';
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 12) === 'WEBP') return 'webp';
  return undefined;
}

export function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, Math.min(end, bytes.length)));
}

const DATA_URL = /^data:([^,;]*)((?:;[^,;]*)*?)(;base64)?,(.*)$/is;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function dataUrlBytes(url: string): Uint8Array | undefined {
  const match = DATA_URL.exec(url.trim());
  if (!match) return undefined;
  const payload = match[4] ?? '';
  if (match[3]) {
    const compact = payload.replace(/\s+/g, '');
    if (!BASE64.test(compact) || compact.length % 4 === 1) return undefined;
    return Buffer.from(compact, 'base64');
  }
  try {
    return Buffer.from(decodeURIComponent(payload), 'latin1');
  } catch {
    return undefined;
  }
}

export function cleanText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFEFF\uFFFC]/g, '');
}

export function cleanLabel(value: string, limit: number): string {
  const collapsed = cleanText(value).replace(/\s+/g, ' ').trim();
  if (collapsed.length <= limit) return collapsed;
  return `${sliceWhole(collapsed, limit - 1).trimEnd()}…`;
}

export function sliceWhole(value: string, length: number): string {
  if (length <= 0) return '';
  if (length >= value.length) return value;
  const code = value.charCodeAt(length - 1);
  return value.slice(0, code >= 0xd800 && code <= 0xdbff ? length - 1 : length);
}

export function documentTitle(candidates: readonly (string | undefined)[]): string {
  for (const candidate of candidates) {
    const title = candidate === undefined ? '' : cleanLabel(candidate, MAX_TITLE_CHARACTERS);
    if (/\S/.test(title)) return title;
  }
  return 'Documento senza titolo';
}

const MIME: Record<ImageType, string> = { png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

export class DocumentBuilder {
  readonly #parts: string[] = [];
  readonly #images: NotebookImage[] = [];
  readonly nativeText = new Map<number, string>();
  readonly #notices = new Set<string>();
  #length = 0;
  #pendingBreaks = 0;
  #trailingNewlines = 0;
  #imageCharacters = 0;
  #omittedImages = 0;
  #unsupportedImages = 0;
  #truncated = false;

  get truncated(): boolean { return this.#truncated; }
  get imageBudgetExhausted(): boolean { return this.#omittedImages > 0; }
  get hasContent(): boolean { return this.#length > 0; }
  get atLineStart(): boolean { return this.#length === 0 || this.#pendingBreaks > 0 || this.#trailingNewlines > 0; }

  break(lines: 1 | 2): void {
    this.#pendingBreaks = Math.max(this.#pendingBreaks, lines);
  }

  text(value: string): void {
    const clean = cleanText(value);
    if (clean === '' || this.#truncated) return;
    this.#flushBreaks();
    this.#append(clean);
  }

  image(bytes: Uint8Array, alt: string, printed?: string): void {
    if (this.#truncated) return;
    const type = sniffImage(bytes);
    const label = cleanLabel(alt, MAX_ALT_CHARACTERS);
    if (!type) {
      this.#unsupportedImages += 1;
      this.text(`[Immagine non importata: formato non supportato${label ? ` — ${label}` : ''}]`);
      return;
    }
    const dataUrlLength = `data:${MIME[type]};base64,`.length + Math.ceil(bytes.length / 3) * 4;
    if (this.#omittedImages > 0 || this.#imageCharacters + dataUrlLength > MAX_IMAGE_DATA_URL_CHARACTERS) {
      this.#omittedImages += 1;
      this.text(`[Immagine omessa${label ? ` — ${label}` : ''}]`);
      return;
    }
    this.#flushBreaks();
    if (this.#length + 1 > MAX_TEXT_CHARACTERS - NOTICE_RESERVE) {
      this.#truncated = true;
      return;
    }
    this.#imageCharacters += dataUrlLength;
    if (printed) this.nativeText.set(this.#images.length, printed);
    this.#images.push({ offset: this.#length, alt: label, dataUrl: `data:${MIME[type]};base64,${Buffer.from(bytes).toString('base64')}` });
    this.#append(IMAGE_PLACEHOLDER);
  }

  notice(message: string): void {
    this.#notices.add(message);
  }

  finish(): { text: string; images: NotebookImage[] } {
    if (this.#truncated) {
      this.#notices.add(`Il testo supera ${String(MAX_TEXT_CHARACTERS).replace(/\B(?=(\d{3})+$)/g, '.')} caratteri: è stata importata solo la prima parte, la parte restante e le sue immagini non sono state importate.`);
    }
    if (this.#omittedImages > 0) {
      this.#notices.add(`${this.#omittedImages === 1 ? '1 immagine non è stata importata' : `${this.#omittedImages} immagini non sono state importate`}: le immagini superano il limite di 20 MiB per documento.`);
    }
    if (this.#unsupportedImages > 0) {
      this.#notices.add(`${this.#unsupportedImages === 1 ? '1 immagine ha' : `${this.#unsupportedImages} immagini hanno`} un formato non supportato (sono ammessi PNG, JPEG, WebP e GIF).`);
    }
    let text = this.#parts.join('').trimEnd();
    if (this.#notices.size > 0) {
      const notes = [...this.#notices].map((notice) => `[Nota sull’importazione: ${notice}]`).join('\n');
      text = text === '' ? notes : `${text}\n\n${notes}`;
    }
    if (text.trim() === '' && this.#images.length === 0) {
      throw new NotebookImportError('Il documento non contiene testo né immagini da importare.');
    }
    return { text: sliceWhole(text, MAX_TEXT_CHARACTERS), images: this.#images };
  }

  #flushBreaks(): void {
    if (this.#length > 0 && this.#pendingBreaks > this.#trailingNewlines) {
      this.#append('\n'.repeat(this.#pendingBreaks - this.#trailingNewlines));
    }
    this.#pendingBreaks = 0;
  }

  #append(value: string): void {
    const room = MAX_TEXT_CHARACTERS - NOTICE_RESERVE - this.#length;
    const kept = value.length > room ? sliceWhole(value, room) : value;
    if (kept.length < value.length) this.#truncated = true;
    if (kept === '') return;
    this.#parts.push(kept);
    this.#length += kept.length;
    const trailing = /\n*$/.exec(kept)![0].length;
    this.#trailingNewlines = trailing === kept.length ? this.#trailingNewlines + trailing : trailing;
  }
}

export function decodeText(bytes: Uint8Array, declaredCharset?: string): string {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes.subarray(2));
  const charset = declaredCharset?.trim().toLowerCase();
  if (charset && charset !== 'utf-8' && charset !== 'utf8') {
    try {
      return new TextDecoder(charset).decode(bytes);
    } catch {
      // An unknown label: the content decides.
    }
  }
  const sample = bytes.subarray(0, 4096);
  let evenZeros = 0;
  let oddZeros = 0;
  for (let index = 0; index < sample.length; index += 1) {
    if (sample[index] === 0) {
      if (index % 2 === 0) evenZeros += 1; else oddZeros += 1;
    }
  }
  const half = sample.length / 2;
  if (oddZeros > half * 0.6 && evenZeros < half * 0.05) return new TextDecoder('utf-16le').decode(bytes);
  if (evenZeros > half * 0.6 && oddZeros < half * 0.05) return new TextDecoder('utf-16be').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Not UTF-8.
  }
  return new TextDecoder('windows-1252').decode(bytes);
}

export function looksBinary(text: string): boolean {
  const sample = text.slice(0, 65_536);
  if (sample.length === 0) return false;
  const controls = sample.match(/[\u0000-\u0008\u000E-\u001A\u001C-\u001F]/g)?.length ?? 0;
  return sample.includes('\u0000') || controls / sample.length > 0.02;
}
