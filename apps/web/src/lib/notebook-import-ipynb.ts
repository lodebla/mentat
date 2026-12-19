import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { NotebookImportError, type DocumentBuilder } from './notebook-import-document';
import { appendMarkdown, parseMarkdown } from './notebook-import-markdown';

/** nbformat stores multi-line strings either whole or as an array of lines. */
const MultilineSchema = Type.Union([Type.String(), Type.Array(Type.String())]);
const MimeBundleSchema = Type.Record(Type.String(), Type.Unknown());
const NotebookSchema = Type.Object({
  cells: Type.Array(Type.Object({
    cell_type: Type.String(),
    source: MultilineSchema,
    attachments: Type.Optional(Type.Record(Type.String(), MimeBundleSchema)),
    outputs: Type.Optional(Type.Array(Type.Object({
      output_type: Type.String(),
      text: Type.Optional(MultilineSchema),
      ename: Type.Optional(Type.String()),
      evalue: Type.Optional(Type.String()),
      data: Type.Optional(MimeBundleSchema),
    }))),
  })),
});
type MimeBundle = Static<typeof MimeBundleSchema>;

const joined = (value: unknown): string =>
  typeof value === 'string' ? value : Array.isArray(value) ? value.filter((line): line is string => typeof line === 'string').join('') : '';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

/** The base64 image of a MIME bundle, the first raster type present. */
function bundleImage(bundle: MimeBundle): { type: string; base64: string } | undefined {
  for (const type of IMAGE_TYPES) {
    const base64 = joined(bundle[type]).replace(/\s+/g, '');
    if (base64 !== '') return { type, base64 };
  }
  return undefined;
}

/** Jupyter notebooks (nbformat 4): Markdown cells as Markdown, code cells as code, outputs as text and images. Nothing is run. */
export function appendIpynb(builder: DocumentBuilder, source: string): void {
  let notebook: unknown;
  try {
    notebook = JSON.parse(source);
  } catch {
    throw new NotebookImportError('Il notebook Jupyter non è un JSON valido.');
  }
  if (!Value.Check(NotebookSchema, notebook)) throw new NotebookImportError('Il file non è un notebook Jupyter (nbformat 4) valido.');
  for (const cell of notebook.cells) {
    let text = joined(cell.source);
    builder.break(2);
    if (cell.cell_type === 'markdown') {
      // Pasted images live in the cell's attachments and are referenced as `attachment:<name>`.
      for (const [name, bundle] of Object.entries(cell.attachments ?? {})) {
        const image = bundleImage(bundle);
        if (image) text = text.replaceAll(`attachment:${name}`, `data:${image.type};base64,${image.base64}`);
      }
      appendMarkdown(builder, parseMarkdown(text));
      continue;
    }
    builder.text(text);
    for (const output of cell.cell_type === 'code' ? cell.outputs ?? [] : []) {
      builder.break(2);
      const image = output.data && bundleImage(output.data);
      if (output.output_type === 'stream') builder.text(joined(output.text));
      else if (output.output_type === 'error') builder.text(`${output.ename ?? ''}: ${output.evalue ?? ''}`);
      else if (image) builder.image(Buffer.from(image.base64, 'base64'), 'Risultato della cella');
      else if (output.data) builder.text(joined(output.data['text/plain']));
    }
  }
}
