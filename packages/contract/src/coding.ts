import { Type, type Static } from '@sinclair/typebox';

const strict = { additionalProperties: false } as const;
const path = Type.String({ minLength: 1, maxLength: 200 });
const file = Type.Object({ path, content: Type.String({ maxLength: 100_000 }) }, strict);
const files = Type.Array(file, { minItems: 1, maxItems: 40 });
const test = Type.Object({ name: Type.String({ minLength: 1, maxLength: 120 }), source: Type.String({ minLength: 1, maxLength: 4000 }) }, strict);
const instruction = Type.String({ minLength: 1, maxLength: 1200 });
const stage = Type.Object({ task: instruction, hint: instruction, tests: Type.Array(test, { minItems: 1, maxItems: 6 }) }, strict);
export const CodingPlanSchema = Type.Object({
  type: Type.Literal('coding'), objective: instruction, entry: path, files, stages: Type.Array(stage, { minItems: 1, maxItems: 8 }),
}, strict);
// Only learner copies can originate in the linked repository. Keep the original path across edits and renames.
const draftFile = Type.Object({ ...file.properties, repositoryPath: Type.Optional(path) }, strict);
export const CodeDraftSchema = Type.Object({
  entry: path, files: Type.Array(draftFile, { minItems: 1, maxItems: 40 }), stage: Type.Integer({ minimum: 0, maximum: 7 }),
}, strict);
export const CodeExerciseSchema = Type.Object({ plan: CodingPlanSchema, version: Type.Integer({ minimum: 0 }), draft: Type.Union([CodeDraftSchema, Type.Null()]) }, strict);
export type CodeExercise = Static<typeof CodeExerciseSchema>;
export type CodeFile = Static<typeof file>;
export type CodeStage = Static<typeof stage>;
export type CodingPlan = Static<typeof CodingPlanSchema>;
export type CodeWorkspace = Static<typeof CodeDraftSchema> & { version: number };
export type CodeRun = Pick<CodingPlan, 'entry' | 'files'> & Pick<CodeStage, 'tests'>;
export type CodeOutput = { log: string; error?: string; results: { name: string; passed: boolean; error?: string }[] };

// JSONB cannot represent NUL or a lone surrogate. A path is relative to the virtual directory, never the host.
const validText = (text: string) => !text.includes('\0') && text.isWellFormed();
export function validCodePath(name: string): boolean {
  return name.length > 0 && name.length <= 200 && name.trim() === name && validText(name)
    && !/[\p{Cc}\\:]/u.test(name) && name.split('/').every((part) => part !== '' && part !== '.' && part !== '..');
}

export function codingFilesProblem(items: readonly CodeFile[], entry: string): string | undefined {
  if (items.length < 1 || items.length > 40) return 'Usa da 1 a 40 file.';
  let length = 0;
  const paths = new Set<string>();
  for (const item of items) {
    if (!validCodePath(item.path)) return 'Usa percorsi relativi, senza segmenti vuoti, “.” o “..”.';
    if (paths.has(item.path)) return 'Ogni file deve avere un nome diverso.';
    if (!validText(item.content)) return 'Il file contiene caratteri non validi.';
    length += item.content.length;
    if (item.content.length > 100_000 || length > 400_000) return 'Limite di 100.000 caratteri per file e 400.000 in totale.';
    paths.add(item.path);
  }
  if (!paths.has(entry) || !/\.[cm]?js$/.test(entry)) return 'Scegli un file iniziale .js, .cjs o .mjs presente nella cartella.';
  return undefined;
}

export function codingPlanProblem(plan: CodingPlan): string | undefined {
  const problem = codingFilesProblem(plan.files, plan.entry);
  if (problem) return problem;
  const filled = (text: string) => validText(text) && !!text.trim();
  if (!filled(plan.objective)) return 'Indica che cosa imparerà il learner.';
  for (const item of plan.stages) {
    if (!filled(item.task) || !filled(item.hint)) return 'Ogni tappa richiede una consegna e un suggerimento.';
    const names = new Set<string>();
    for (const check of item.tests) {
      if (!filled(check.name) || names.has(check.name) || !filled(check.source)) return 'Dai a ogni prova un nome univoco nella tappa e una verifica eseguibile.';
      names.add(check.name);
    }
  }
  return undefined;
}
