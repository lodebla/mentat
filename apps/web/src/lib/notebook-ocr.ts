import { execFile } from 'node:child_process';
import { cleanText, MAX_TEXT_CHARACTERS, type NotebookImage } from './notebook-import-document';
import { notebookRaster } from './notebook-raster';

// One importer never launches parallel processes. Bound the total across concurrent requests to the web process too.
const DOCUMENT_MS = 30_000;
const IMAGE_MS = 5_000;
const MAX_OCR_IMAGES = 100;
const MIN_MEAN_CONFIDENCE = 65;
let running = 0;

type Result = { status: Exclude<NotebookImage['ocr'], undefined>; text: string };
const empty: Result = { status: 'empty', text: '' };
const limit: Result = { status: 'limit', text: '' };
const failed: Result = { status: 'failed', text: '' };

/** Reject a weak reading as a whole. Dropping single uncertain words can remove a negation or a digit. */
function transcription(tsv: string, nativeText: string): Result {
  const lines: string[] = [];
  let previous = '';
  let count = 0;
  let score = 0;
  for (const row of tsv.split('\n')) {
    if (!row.startsWith('5\t')) continue;
    const fields = row.split('\t', 12);
    const word = cleanText(fields[11] ?? '').trim();
    if (!word) continue;
    const line = `${fields[2]}/${fields[3]}/${fields[4]}`;
    if (previous !== line) lines.push(word);
    else lines[lines.length - 1] += ` ${word}`;
    previous = line;
    count++;
    score += Number(fields[10]);
  }
  if (!count || score / count < MIN_MEAN_CONFIDENCE || !lines.some((s) => /[\p{L}\p{N}]/u.test(s))) return empty;
  if (!nativeText.trim()) return { status: 'recognized', text: lines.join('\n') };
  // PDF facsimiles include their text layer. Keep new lines from the scan, not a second copy of the printed header.
  const normalized = (s: string) => s.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();
  const printed = ` ${normalized(nativeText)} `;
  const text = lines.filter((s) => !printed.includes(` ${normalized(s)} `)).join('\n');
  return { status: text ? 'recognized' : 'native', text };
}

async function recognize(dataUrl: string, nativeText: string, deadline: number): Promise<Result> {
  if (running >= 2 || performance.now() >= deadline) return limit;
  running++;
  try {
    const raster = await notebookRaster(dataUrl, 'ocr');
    if (!raster) return failed;
    if (raster.width < 5 || raster.height < 5) return empty;
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) return limit;
    const { promise, resolve } = Promise.withResolvers<Result>();
    const task = execFile('tesseract', ['stdin', 'stdout', '-l', 'ita+eng', '--psm', '3', 'tsv'], {
      encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV, OMP_THREAD_LIMIT: '1' },
      timeout: Math.min(remaining, IMAGE_MS), killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) resolve(error.killed || error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? limit : failed);
      else resolve(transcription(stdout, nativeText));
    });
    // A killed process or a missing executable may close stdin before the write completes. The callback owns its outcome.
    task.stdin!.on('error', () => task.kill('SIGKILL'));
    task.stdin!.end(raster.bytes);
    return await promise;
  } finally {
    running--;
  }
}

/** Insert immediately after each original placeholder; keep all native text, images and relative order, even at the text limit. */
export async function recognizeImages(document: { text: string; images: NotebookImage[] }, enabled: boolean, native: ReadonlyMap<number, string>) {
  if (!document.images.length) return document;
  const deadline = performance.now() + DOCUMENT_MS;
  let added = 0;
  let cursor = 0;
  const parts: string[] = [];
  for (const [index, image] of document.images.entries()) {
    const after = image.offset + 1;
    image.offset += added;
    if (!enabled) { image.ocr = 'off'; continue; }
    const space = MAX_TEXT_CHARACTERS - document.text.length - added;
    const result = space <= 4 || index >= MAX_OCR_IMAGES ? limit : await recognize(image.dataUrl, native.get(index) ?? '', deadline);
    image.ocr = result.status;
    if (!result.text) continue;
    const suffix = after < document.text.length && !document.text.startsWith('\n\n', after) ? '\n\n' : '';
    const inserted = `\n\n${result.text}`;
    if (inserted.length + suffix.length > space) { image.ocr = 'limit'; continue; }
    parts.push(document.text.slice(cursor, after), inserted, suffix);
    image.ocrEnd = image.offset + 1 + inserted.length;
    cursor = after;
    added += inserted.length + suffix.length;
  }
  if (added) document.text = parts.join('') + document.text.slice(cursor);
  return document;
}
