import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ZipWriter } from './zip-writer';

/** A reader of the format alone (central directory, local headers, deflate): what any unzip tool does. */
function readZip(archive: Buffer): Map<string, Buffer> {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  const entries = new Map<string, Buffer>();
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    const method = archive.readUInt16LE(offset + 10);
    const crc = archive.readUInt32LE(offset + 16);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const size = archive.readUInt32LE(offset + 24);
    const nameLength = archive.readUInt16LE(offset + 28);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    expect(archive.readUInt32LE(local)).toBe(0x04034b50);
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = inflateRawSync(archive.subarray(start, start + compressedSize));
    expect(method).toBe(8);
    expect(data.length).toBe(size);
    // The data descriptor after the data repeats CRC and sizes.
    expect(archive.readUInt32LE(start + compressedSize)).toBe(0x08074b50);
    expect(archive.readUInt32LE(start + compressedSize + 4)).toBe(crc);
    entries.set(name, data);
    offset += 46 + nameLength + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
  }
  return entries;
}

let directory = '';
afterEach(() => {
  if (directory) rmSync(directory, { recursive: true, force: true });
});

describe('ZipWriter', () => {
  it('streams entries of any size from chunks into a plain ZIP that a format-only reader opens', async () => {
    directory = mkdtempSync(join(tmpdir(), 'mentat-zip-'));
    const path = join(directory, 'archive.zip');
    const writer = await ZipWriter.create(path, new Date(Date.UTC(2026, 0, 15, 9, 5, 0)));
    const chunk = Buffer.alloc(1024 * 1024, 'mentat f22 ');
    async function* large(): AsyncIterable<Buffer> {
      for (let index = 0; index < 12; index += 1) yield chunk;
    }
    await writer.add('README.md', ['# Esportazione\n', 'àèìòù\n']);
    await writer.add('data/empty.json', []);
    await writer.add('attachments/p/a/appunti grandi.md', large());
    const size = await writer.finish();

    const archive = readFileSync(path);
    expect(archive.length).toBe(size);
    const entries = readZip(archive);
    expect([...entries.keys()]).toEqual(['README.md', 'data/empty.json', 'attachments/p/a/appunti grandi.md']);
    expect(entries.get('README.md')!.toString('utf8')).toBe('# Esportazione\nàèìòù\n');
    expect(entries.get('data/empty.json')!.length).toBe(0);
    expect(entries.get('attachments/p/a/appunti grandi.md')!.equals(Buffer.concat(Array.from({ length: 12 }, () => chunk)))).toBe(true);
  });

  it('waits for the file to drain on every write without piling up listeners on the stream', async () => {
    directory = mkdtempSync(join(tmpdir(), 'mentat-zip-'));
    const path = join(directory, 'archive.zip');
    // Random bytes do not compress: every deflated chunk reaches the file and the stream pushes back hundreds of times.
    const chunks = Array.from({ length: 16 }, () => randomBytes(1024 * 1024));
    const warnings: string[] = [];
    const onWarning = (warning: Error) => { warnings.push(warning.name); };
    process.on('warning', onWarning);
    try {
      const writer = await ZipWriter.create(path, new Date(Date.UTC(2026, 0, 15)));
      await writer.add('random.bin', chunks);
      await writer.finish();
      await setImmediate();
    } finally {
      process.off('warning', onWarning);
    }
    expect(warnings).not.toContain('MaxListenersExceededWarning');
    expect(readZip(readFileSync(path)).get('random.bin')!.equals(Buffer.concat(chunks))).toBe(true);
  });

  it('never overwrites an existing file', async () => {
    directory = mkdtempSync(join(tmpdir(), 'mentat-zip-'));
    const path = join(directory, 'archive.zip');
    const first = await ZipWriter.create(path, new Date(Date.UTC(2026, 0, 1)));
    await first.add('a.txt', ['a']);
    await first.finish();
    await expect(ZipWriter.create(path, new Date(Date.UTC(2026, 0, 1)))).rejects.toThrow(/EEXIST/);
    expect(readZip(readFileSync(path)).has('a.txt')).toBe(true);
  });
});
