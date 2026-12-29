import { Type, type Static } from '@sinclair/typebox';

export const NOTEBOOK_LIMITS = {
  fileBytes: 20 * 1024 * 1024, documentText: 2_000_000, imageUrls: 20 * 1024 * 1024,
  personalText: 8_000_000, passage: 10_000,
} as const;
export const PERSONAL_MARKDOWN_LIMIT = NOTEBOOK_LIMITS.personalText + NOTEBOOK_LIMITS.imageUrls;

const id = Type.String({ format: 'uuid' });
const version = Type.Integer({ minimum: 1 });
const title = Type.String({ minLength: 1, maxLength: 256, pattern: '\\S' });
const strict = { additionalProperties: false } as const;
const passage = {
  sourceId: id, version,
  start: Type.Integer({ minimum: 0 }), end: Type.Integer({ minimum: 1 }),
};
/** Offsets in the exact text of the imported copy, in UTF-16 code units, end excluded. */
export const NotebookPassageSchema = Type.Object(passage, strict);
export type NotebookPassage = Static<typeof NotebookPassageSchema>;

export const LESSON_PASSAGES = 3;
export function lessonTextProblem(text: string): string | null {
  if (text.includes('\uFFFC') || !text.isWellFormed()) return 'Seleziona solo testo, senza immagini.';
  if (text.length > 2000) return 'Seleziona al massimo 2.000 caratteri per brano.';
  if (text.trim().length < 24 || !/[\p{L}\p{N}]/u.test(text)) return 'Scegli una frase più completa, di almeno 24 caratteri.';
  return null;
}

export function samePassage(a: NotebookPassage, b: NotebookPassage): boolean {
  return a.sourceId.toLowerCase() === b.sourceId.toLowerCase() && a.version === b.version && a.start === b.start && a.end === b.end;
}

const prose = (minLength: number, maxLength: number) => Type.String({ minLength, maxLength, pattern: '\\S' });
export const NotebookLessonSchema = Type.Object({
  steps: Type.Array(Type.Object({
    passage: Type.Integer({ minimum: 1, maximum: LESSON_PASSAGES }),
    support: prose(12, 180), explanation: prose(20, 600), question: prose(20, 400), check: prose(12, 360),
  }, strict), { minItems: 1, maxItems: LESSON_PASSAGES }),
}, strict);
export type NotebookLesson = Static<typeof NotebookLessonSchema>;

const source = {
  sourceId: id, version, title, format: Type.String(), url: Type.Optional(Type.String()),
};
export const NotebookDocumentSchema = Type.Object({
  ...source, text: Type.String(),
  images: Type.Array(Type.Object({ offset: Type.Integer({ minimum: 0 }), alt: Type.String(), dataUrl: Type.String() }, strict)),
}, strict);
export type NotebookDocument = Static<typeof NotebookDocumentSchema>;

export function notebookMarkdown({ text, images }: Pick<NotebookDocument, 'text' | 'images'>): string {
  if (!images.length) return text;
  const parts: string[] = [];
  let start = 0;
  for (const { offset, alt, dataUrl } of images) {
    parts.push(text.slice(start, offset), `![${alt.replace(/[[\]\\\r\n]/g, ' ')}](${dataUrl})`);
    start = offset + 1;
  }
  return parts.join('') + text.slice(start);
}

const decoration = Type.Union([Type.Literal('highlight'), Type.Literal('underline'), Type.Literal('note')]);
const mark = Type.Object({ ...passage, markId: id, kind: decoration, note: Type.String(), quote: Type.String() }, strict);
export type NotebookMark = Static<typeof mark>;
const link = Type.Object({
  ...passage, linkId: id, entryId: id, sessionId: id, seq: Type.Integer({ minimum: 1 }), clipped: Type.Boolean(),
  author: Type.Union([Type.Literal('learner'), Type.Literal('tutor')]),
  message: Type.String(), quote: Type.String(), markId: Type.Optional(id), explanation: Type.Optional(Type.Literal(true)),
}, strict);
export type NotebookLink = Static<typeof link>;
export const NotebookSchema = Type.Object({
  sources: Type.Array(Type.Object(source, strict)), marks: Type.Array(mark), links: Type.Array(link),
}, strict);
export type Notebook = Static<typeof NotebookSchema>;

export const NotebookImportSchema = Type.Union([
  Type.Object({ kind: Type.Literal('file'), name: title, contentBase64: Type.String({ minLength: 1, maxLength: 4 * Math.ceil(NOTEBOOK_LIMITS.fileBytes / 3) }) }, strict),
  Type.Object({ kind: Type.Literal('url'), url: Type.String({ minLength: 1, maxLength: 4096 }) }, strict),
  Type.Object({ kind: Type.Literal('text'), title, text: Type.String({ minLength: 1, maxLength: NOTEBOOK_LIMITS.documentText, pattern: '\\S' }) }, strict),
]);
export type NotebookImport = Static<typeof NotebookImportSchema>;
const markdown = Type.String({ maxLength: PERSONAL_MARKDOWN_LIMIT });
export const NotebookChangeSchema = Type.Union([
  Type.Object({ action: Type.Literal('import'), input: NotebookImportSchema }, strict),
  Type.Object({ action: Type.Literal('bookmark'), entryId: id, resourceId: id }, strict),
  Type.Object({ action: Type.Literal('remove'), sourceId: id, version }, strict),
  Type.Object({ action: Type.Literal('mark'), passage: NotebookPassageSchema, kind: decoration, note: Type.Optional(Type.String({ maxLength: NOTEBOOK_LIMITS.passage })) }, strict),
  Type.Object({ action: Type.Literal('unmark'), markId: id }, strict),
  Type.Object({ action: Type.Literal('editNote'), markId: id, note: Type.String({ minLength: 1, maxLength: NOTEBOOK_LIMITS.passage, pattern: '\\S' }) }, strict),
  Type.Object({ action: Type.Literal('save'), expectedVersion: Type.Integer({ minimum: 0 }), markdown }, strict),
  Type.Object({ action: Type.Literal('append'), markdown, tutorEntryId: Type.Optional(id) }, strict),
]);
export type NotebookChange = Static<typeof NotebookChangeSchema>;
