import type { NotebookDocument } from '@mentat/contract';

/** Largest input accepted, uploaded or downloaded, before and after HTTP decompression. */
export const MAX_INPUT_BYTES = 20 * 1024 * 1024;
/** Largest extracted text, notices included. */
export const MAX_TEXT_CHARACTERS = 2_000_000;
/** Largest sum of the lengths of the image data URLs of one document. */
export const MAX_IMAGE_DATA_URL_CHARACTERS = 20 * 1024 * 1024;
export const MAX_TITLE_CHARACTERS = 256;
/** The placeholder of an image in the text: `images[].offset` points at it. */
export const IMAGE_PLACEHOLDER = '\uFFFC';

const NOTICE_RESERVE = 4_000;
const MAX_ALT_CHARACTERS = 1_000;

export type NotebookImage = NotebookDocument['images'][number];
export type ImportedDocument = Omit<NotebookDocument, 'sourceId' | 'version'>;

/** An expected refusal, with a message in Italian that can be shown to the learner as it is. */
export class NotebookImportError extends Error {
  override readonly name = 'NotebookImportError';
}

export type ImageType = 'png' | 'jpeg' | 'gif' | 'webp';

/** The raster type of `bytes` by its signature; the declared type of a file or data URL is never trusted. */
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

/** The bytes of a `data:` URL, or undefined when it is not one or is malformed. Whitespace in base64 is tolerated. */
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

/** Removes what the reader cannot show: NUL and other C0/C1 controls but tab and newline, the image placeholder, BOMs. */
export function cleanText(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\uFEFF\uFFFC]/g, '');
}

/** A single-line label: controls removed, whitespace collapsed, at most `limit` characters, cut on a whole character. */
export function cleanLabel(value: string, limit: number): string {
  const collapsed = cleanText(value).replace(/\s+/g, ' ').trim();
  if (collapsed.length <= limit) return collapsed;
  return `${sliceWhole(collapsed, limit - 1).trimEnd()}…`;
}

/** At most `length` UTF-16 units of `value`, never splitting a surrogate pair. */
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

/**
 * Accumulates the canonical text of a document and its images. Text past {@link MAX_TEXT_CHARACTERS} and images past
 * {@link MAX_IMAGE_DATA_URL_CHARACTERS} are dropped with a notice in the text itself, so the reader always knows.
 */
export class DocumentBuilder {
  readonly #parts: string[] = [];
  readonly #images: NotebookImage[] = [];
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
  /** Whether the next text starts a line: inline whitespace there is dropped. */
  get atLineStart(): boolean { return this.#length === 0 || this.#pendingBreaks > 0 || this.#trailingNewlines > 0; }

  /** Asks for at least `lines` newlines before the next content; none at the start of the document. */
  break(lines: 1 | 2): void {
    this.#pendingBreaks = Math.max(this.#pendingBreaks, lines);
  }

  text(value: string): void {
    const clean = cleanText(value);
    if (clean === '' || this.#truncated) return;
    this.#flushBreaks();
    this.#append(clean);
  }

  /** Inserts the image placeholder; an unsupported or over-budget image becomes a short visible note instead. */
  image(bytes: Uint8Array, alt: string): void {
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
    this.#images.push({ offset: this.#length, alt: label, dataUrl: `data:${MIME[type]};base64,${Buffer.from(bytes).toString('base64')}` });
    this.#append(IMAGE_PLACEHOLDER);
  }

  /** A note for the reader at the end of the text about something not imported. */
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

/** Decodes text bytes: a BOM wins, then strict UTF-8, then UTF-16 without BOM, then the declared charset, then Windows-1252. */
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
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    // Not UTF-8.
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
  return new TextDecoder('windows-1252').decode(bytes);
}

/** Whether decoded text is really binary content: NUL bytes or many control characters. */
export function looksBinary(text: string): boolean {
  const sample = text.slice(0, 65_536);
  if (sample.length === 0) return false;
  const controls = sample.match(/[\u0000-\u0008\u000E-\u001A\u001C-\u001F]/g)?.length ?? 0;
  return sample.includes('\u0000') || controls / sample.length > 0.02;
}
