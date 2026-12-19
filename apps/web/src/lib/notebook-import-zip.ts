import { inflateRawSync } from 'node:zlib';
import { NotebookImportError } from './notebook-import-document';

const MAX_ENTRIES = 20_000;
/** Largest single member once inflated. */
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
/** Largest total inflated by one import: a compressed archive cannot expand without bound. */
const MAX_INFLATED_BYTES = 96 * 1024 * 1024;

type Entry = { readonly method: number; readonly flags: number; readonly compressedSize: number; readonly size: number; readonly localOffset: number };

const tooLarge = () => new NotebookImportError('Il documento, una volta decompresso, supera i limiti di importazione.');
const corrupt = () => new NotebookImportError('Il file è un archivio ZIP danneggiato.');

/**
 * A read-only ZIP archive (the container of DOCX, PPTX, XLSX, ODF and EPUB). Members are inflated on demand with a
 * per-member and a per-archive output limit; encrypted, ZIP64 and multi-disk archives are refused.
 */
export class ZipArchive {
  readonly #bytes: Buffer;
  readonly #entries = new Map<string, Entry>();
  #inflated = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const data = this.#bytes;
    const floor = Math.max(0, data.length - 22 - 0xffff);
    let end = -1;
    for (let index = data.length - 22; index >= floor; index -= 1) {
      if (data.readUInt32LE(index) === 0x06054b50) { end = index; break; }
    }
    if (end < 0) throw corrupt();
    const disk = data.readUInt16LE(end + 4);
    const count = data.readUInt16LE(end + 10);
    const directorySize = data.readUInt32LE(end + 12);
    const directoryOffset = data.readUInt32LE(end + 16);
    if (disk !== 0 || count === 0xffff || directoryOffset === 0xffffffff) {
      throw new NotebookImportError('Archivi ZIP64 o divisi in più parti non sono supportati.');
    }
    if (count > MAX_ENTRIES) throw tooLarge();
    if (directoryOffset + directorySize > end) throw corrupt();
    let cursor = directoryOffset;
    for (let index = 0; index < count; index += 1) {
      if (cursor + 46 > end || data.readUInt32LE(cursor) !== 0x02014b50) throw corrupt();
      const flags = data.readUInt16LE(cursor + 8);
      const method = data.readUInt16LE(cursor + 10);
      const compressedSize = data.readUInt32LE(cursor + 20);
      const size = data.readUInt32LE(cursor + 24);
      const nameLength = data.readUInt16LE(cursor + 28);
      const extraLength = data.readUInt16LE(cursor + 30);
      const commentLength = data.readUInt16LE(cursor + 32);
      const localOffset = data.readUInt32LE(cursor + 42);
      const name = data.subarray(cursor + 46, cursor + 46 + nameLength).toString((flags & 0x800) !== 0 ? 'utf8' : 'latin1');
      cursor += 46 + nameLength + extraLength + commentLength;
      if (!this.#entries.has(name)) this.#entries.set(name, { method, flags, compressedSize, size, localOffset });
    }
  }

  has(name: string): boolean {
    return this.#entries.has(name);
  }

  get names(): readonly string[] {
    return [...this.#entries.keys()];
  }

  /** The bytes of a member, or undefined when absent. */
  read(name: string): Buffer | undefined {
    const entry = this.#entries.get(name);
    if (!entry) return undefined;
    if ((entry.flags & 0x1) !== 0) throw new NotebookImportError('Il documento è cifrato con una password: importa una copia senza password.');
    const data = this.#bytes;
    const local = entry.localOffset;
    if (local + 30 > data.length || data.readUInt32LE(local) !== 0x04034b50) throw corrupt();
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    if (start + entry.compressedSize > data.length) throw corrupt();
    const compressed = data.subarray(start, start + entry.compressedSize);
    const limit = Math.min(MAX_ENTRY_BYTES, MAX_INFLATED_BYTES - this.#inflated);
    if (entry.size > limit) throw tooLarge();
    let content: Buffer;
    if (entry.method === 0) {
      content = compressed;
    } else if (entry.method === 8) {
      try {
        content = inflateRawSync(compressed, { maxOutputLength: Math.max(1, limit) });
      } catch (error) {
        // Node signals an output past `maxOutputLength` with a RangeError (ERR_BUFFER_TOO_LARGE).
        if (error instanceof RangeError) throw tooLarge();
        throw corrupt();
      }
    } else {
      throw new NotebookImportError('Il documento usa un metodo di compressione non supportato.');
    }
    if (content.length !== entry.size) throw corrupt();
    this.#inflated += content.length;
    return content;
  }

  /** A member decoded as UTF-8 text. */
  readText(name: string): string | undefined {
    const content = this.read(name);
    return content === undefined ? undefined : new TextDecoder('utf-8').decode(content);
  }
}

/** Resolves a relative member reference against the member that holds it, as POSIX paths inside the archive. */
export function resolveMember(from: string, reference: string): string | undefined {
  let target: string;
  try {
    target = decodeURIComponent(reference.split('#')[0]!.split('?')[0]!);
  } catch {
    return undefined;
  }
  if (target === '' || /^[a-z][a-z0-9+.-]*:/i.test(target)) return undefined;
  const base = target.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const part of target.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') base.pop(); else base.push(part);
  }
  return base.join('/');
}
