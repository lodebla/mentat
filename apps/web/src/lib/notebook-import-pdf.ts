import { dirname } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { NotebookImportError, type DocumentBuilder } from './notebook-import-document';

/** Pages read; a longer document is imported up to here, with a notice. */
const MAX_PAGES = 2_000;
/** Largest decoded image inside a PDF, in pixels: a crafted image cannot claim gigabytes of memory. */
const MAX_PDF_IMAGE_PIXELS = 16_000_000;
/** Page facsimiles: about 150 dpi on an A4 page, never more than 2.5 million pixels, JPEG at this quality. */
const FACSIMILE_SCALE = 150 / 72;
const MAX_FACSIMILE_PIXELS = 2_500_000;
const FACSIMILE_QUALITY = 75;

const IMAGE_OPERATORS = new Set<number>([
  OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintInlineImageXObjectGroup, OPS.paintImageXObjectRepeat,
  OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup, OPS.paintImageMaskXObjectRepeat,
]);

type PdfAssets = { readonly standardFontDataUrl: string; readonly cMapUrl: string; readonly wasmUrl: string };
let assets: PdfAssets | undefined;

/**
 * The font, CMap and decoder files that pdf.js reads from disk. `process.getBuiltinModule` keeps the lookup out of the reach
 * of the bundler, so it resolves the installed package next to this source, as pdf.js itself does for its canvas.
 */
function pdfAssets(): PdfAssets {
  if (assets) return assets;
  const root = dirname(process.getBuiltinModule('node:module').createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  assets = { standardFontDataUrl: `${root}/standard_fonts/`, cMapUrl: `${root}/cmaps/`, wasmUrl: `${root}/wasm/` };
  return assets;
}

/**
 * PDF: the selectable text of every page and, for every page that paints an image or has no text at all (a scan), a
 * JPEG facsimile of the page before its text. Nothing in the PDF is run: no scripts and no XFA.
 */
export async function appendPdf(builder: DocumentBuilder, bytes: Uint8Array): Promise<string | undefined> {
  const task = getDocument({
    // pdf.js transfers the buffer it is given: a copy keeps the caller's bytes intact.
    data: new Uint8Array(bytes),
    ...pdfAssets(),
    cMapPacked: true,
    enableXfa: false,
    disableFontFace: true,
    useSystemFonts: false,
    maxImageSize: MAX_PDF_IMAGE_PIXELS,
    verbosity: 0,
  });
  let document;
  try {
    document = await task.promise;
  } catch (error) {
    await task.destroy();
    const name = error instanceof Error ? error.name : '';
    if (name === 'PasswordException') throw new NotebookImportError('Il PDF è protetto da password: importa una copia senza password.');
    throw new NotebookImportError('Il file PDF è danneggiato o non valido.');
  }
  try {
    const pages = Math.min(document.numPages, MAX_PAGES);
    let facsimilesStoppedAt: number | undefined;
    for (let number = 1; number <= pages && !builder.truncated; number += 1) {
      const page = await document.getPage(number);
      try {
        const content = await page.getTextContent();
        const text = content.items.map((item) => ('str' in item ? `${item.str}${item.hasEOL ? '\n' : ''}` : '')).join('');
        if (facsimilesStoppedAt === undefined) {
          const operators = await page.getOperatorList();
          const paintsImage = operators.fnArray.some((operator) => IMAGE_OPERATORS.has(operator));
          if (paintsImage || (text.trim() === '' && operators.fnArray.length > 0)) {
            const base = page.getViewport({ scale: 1 });
            const scale = Math.min(FACSIMILE_SCALE, Math.sqrt(MAX_FACSIMILE_PIXELS / (base.width * base.height)));
            const viewport = page.getViewport({ scale });
            const canvas = createCanvas(Math.max(1, Math.floor(viewport.width)), Math.max(1, Math.floor(viewport.height)));
            const context = canvas.getContext('2d');
            context.fillStyle = '#ffffff';
            context.fillRect(0, 0, canvas.width, canvas.height);
            // @napi-rs/canvas implements the canvas API pdf.js draws on; its types are its own.
            const target = canvas as unknown as HTMLCanvasElement;
            await page.render({ canvas: target, viewport }).promise;
            builder.break(2);
            builder.image(await canvas.encode('jpeg', FACSIMILE_QUALITY), `Pagina ${number}`);
            if (builder.imageBudgetExhausted) facsimilesStoppedAt = number;
          }
        }
        builder.break(2);
        builder.text(text);
      } finally {
        page.cleanup();
      }
    }
    if (facsimilesStoppedAt !== undefined && facsimilesStoppedAt < pages) {
      builder.notice(`Le immagini delle pagine dalla ${facsimilesStoppedAt} in poi non sono state importate: le immagini superano il limite di 20 MiB per documento.`);
    }
    if (document.numPages > MAX_PAGES && !builder.truncated) {
      builder.notice(`Il PDF ha ${document.numPages} pagine: sono state importate le prime ${MAX_PAGES}.`);
    }
    const { info } = await document.getMetadata().catch(() => ({ info: undefined }));
    return info !== undefined && typeof info === 'object' && 'Title' in info && typeof info.Title === 'string' ? info.Title : undefined;
  } finally {
    await task.destroy();
  }
}
