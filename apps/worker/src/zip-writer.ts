import { createWriteStream, type WriteStream } from 'node:fs';
import { once } from 'node:events';
import { constants, crc32, createDeflateRaw } from 'node:zlib';

/**
 * A ZIP archive written as a stream to a file (F22): every entry is deflated chunk by chunk, with its CRC and sizes in a data descriptor
 * after the data, so neither an entry nor the archive is ever held in memory. Plain ZIP (no ZIP64): an archive or entry that would pass
 * 4 GiB, or more than 65 535 entries, fails instead of writing a file that readers would misread.
 */
const LIMIT = 0xffff_ffff;
const MAX_ENTRIES = 0xffff;
const FLAGS = 0x0008 | 0x0800; // data descriptor after the data; UTF-8 names

interface CentralRecord {
  readonly name: Buffer;
  readonly crc: number;
  readonly compressedSize: number;
  readonly size: number;
  readonly offset: number;
  readonly time: number;
  readonly date: number;
}

export class ZipTooLargeError extends Error {
  constructor() {
    super('The archive would exceed the plain ZIP limits (4 GiB, 65 535 entries).');
  }
}

/** DOS date and time of `at` in UTC: the archive does not depend on the time zone of the host. */
function dosDateTime(at: Date): { time: number; date: number } {
  const year = Math.max(1980, at.getUTCFullYear());
  return {
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  };
}

export class ZipWriter {
  private readonly output: WriteStream;
  private readonly records: CentralRecord[] = [];
  private offset = 0;
  private readonly stamp: { time: number; date: number };
  private failure: Error | null = null;

  private constructor(output: WriteStream, modifiedAt: Date) {
    this.output = output;
    this.output.on('error', (error) => { this.failure = error; });
    this.stamp = dosDateTime(modifiedAt);
  }

  /** Creates the archive file; `wx`: an export never overwrites a file it did not create. */
  static async create(path: string, modifiedAt: Date): Promise<ZipWriter> {
    const output = createWriteStream(path, { flags: 'wx', mode: 0o600 });
    await once(output, 'open');
    return new ZipWriter(output, modifiedAt);
  }

  private async write(buffer: Buffer): Promise<void> {
    if (this.failure) throw this.failure;
    if (this.offset + buffer.length > LIMIT) throw new ZipTooLargeError();
    this.offset += buffer.length;
    // `once` rejects on 'error' while it waits and removes both of its listeners when either arrives: nothing piles up across writes.
    if (!this.output.write(buffer)) await once(this.output, 'drain');
  }

  /** Adds one entry whose content arrives as chunks; only the current chunk and its deflated output are in memory. */
  async add(name: string, chunks: AsyncIterable<Buffer | string> | Iterable<Buffer | string>): Promise<void> {
    if (this.records.length >= MAX_ENTRIES) throw new ZipTooLargeError();
    const encodedName = Buffer.from(name, 'utf8');
    const offset = this.offset;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(FLAGS, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt16LE(this.stamp.time, 10);
    header.writeUInt16LE(this.stamp.date, 12);
    header.writeUInt16LE(encodedName.length, 26);
    await this.write(Buffer.concat([header, encodedName]));

    const deflate = createDeflateRaw({ level: constants.Z_DEFAULT_COMPRESSION });
    let crc = 0;
    let size = 0;
    let compressedSize = 0;
    const pending: Buffer[] = [];
    deflate.on('data', (chunk: Buffer) => { pending.push(chunk); });
    const flush = async () => {
      while (pending.length > 0) {
        const chunk = pending.shift()!;
        compressedSize += chunk.length;
        await this.write(chunk);
      }
    };
    // The write callback runs once zlib has processed the chunk; its output is then written before the next chunk is read.
    const feed = async (data: Buffer) => {
      const { promise, resolve, reject } = Promise.withResolvers<void>();
      deflate.write(data, (error) => error ? reject(error) : resolve());
      await promise;
      await flush();
    };
    for await (const chunk of chunks) {
      const data = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      if (data.length === 0) continue;
      crc = crc32(data, crc);
      size += data.length;
      if (size > LIMIT) throw new ZipTooLargeError();
      await feed(data);
    }
    const ended = once(deflate, 'end');
    deflate.end();
    await ended;
    await flush();

    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(compressedSize, 8);
    descriptor.writeUInt32LE(size, 12);
    await this.write(descriptor);
    this.records.push({ name: encodedName, crc: crc >>> 0, compressedSize, size, offset, ...this.stamp });
  }

  /** Writes the central directory and closes the file; the archive is complete only once this resolves. */
  async finish(): Promise<number> {
    const start = this.offset;
    for (const record of this.records) {
      const entry = Buffer.alloc(46);
      entry.writeUInt32LE(0x02014b50, 0);
      entry.writeUInt16LE(20, 4);
      entry.writeUInt16LE(20, 6);
      entry.writeUInt16LE(FLAGS, 8);
      entry.writeUInt16LE(8, 10);
      entry.writeUInt16LE(record.time, 12);
      entry.writeUInt16LE(record.date, 14);
      entry.writeUInt32LE(record.crc, 16);
      entry.writeUInt32LE(record.compressedSize, 20);
      entry.writeUInt32LE(record.size, 24);
      entry.writeUInt16LE(record.name.length, 28);
      entry.writeUInt32LE(record.offset, 42);
      await this.write(Buffer.concat([entry, record.name]));
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(this.records.length, 8);
    end.writeUInt16LE(this.records.length, 10);
    end.writeUInt32LE(this.offset - start, 12);
    end.writeUInt32LE(start, 16);
    await this.write(end);
    const closed = once(this.output, 'close');
    this.output.end();
    await closed;
    if (this.failure) throw this.failure;
    return this.offset;
  }

  /** Abandons the archive: the stream is closed; the caller removes the partial file. */
  async abort(): Promise<void> {
    if (this.output.closed) return;
    const closed = once(this.output, 'close');
    this.output.destroy();
    await closed;
  }
}
