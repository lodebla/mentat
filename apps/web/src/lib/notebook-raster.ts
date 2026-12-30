import sharp from 'sharp';
import { sniffImage } from './notebook-import-document';

/** Never pass arbitrary input, URLs, animated frames, EXIF or an image decoder's file list to OCR or a provider. */
export async function notebookRaster(dataUrl: string, purpose: 'ocr' | 'provider' | 'thumbnail' | 'reader') {
  const edge = { ocr: 2400, provider: 1600, thumbnail: 320, reader: 3200 }[purpose];
  const source = Buffer.from(dataUrl.slice(dataUrl.indexOf(',') + 1), 'base64');
  if (!sniffImage(source)) return null;
  const image = sharp(source, { limitInputPixels: 32_000_000, failOn: 'error' })
    .autoOrient().resize(edge, edge, { fit: 'inside', withoutEnlargement: true }).flatten({ background: 'white' });
  const encoded = purpose === 'ocr' ? image.greyscale().png({ compressionLevel: 1 }) : image.jpeg({ quality: 85 });
  const output = await encoded.toBuffer({ resolveWithObject: true }).catch(() => null);
  if (!output) return null;
  return { bytes: output.data, width: output.info.width, height: output.info.height };
}
