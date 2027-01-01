import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { PedagogicalAction, TutorToolCall } from '@mentat/engine';
import { CodeRefSchema, CodingPlanSchema, codingPlanProblem, NextReasonSchema, UuidSchema } from '@mentat/contract';
import { TUTOR_ERROR_CHECK, TUTOR_OUTSIDE_CORRECTIONS, TUTOR_QUESTION_ARGUMENTS, TUTOR_VERDICT_ARGUMENT } from './tutor-questions';

/**
 * The Tutor's tools (product spec §12): the tool name is the action. Schemas and registry
 * live together so every structured call is validated the same way before any effect.
 */

const Text = Type.String({ minLength: 1 });


export const StaticArtifactRequestSchema = Type.Object(
  { type: Type.Union([Type.Literal('diagram'), Type.Literal('chart')]), goal: Text, codeRefs: Type.Optional(Type.Array(CodeRefSchema)) },
  { additionalProperties: false },
);

export const PresentationSchema = Type.Object(
  {
    message: Text,
    artifacts: Type.Optional(Type.Array(StaticArtifactRequestSchema)),
    codeRefs: Type.Optional(Type.Array(CodeRefSchema)),
  },
  { additionalProperties: false },
);

export const InteractiveChartRequestSchema = Type.Object(
  { type: Type.Literal('interactive_chart'), goal: Text },
  { additionalProperties: false },
);

const StepSchema = Type.Object(
  {
    text: Text,
    artifacts: Type.Optional(Type.Array(StaticArtifactRequestSchema)),
    codeRefs: Type.Optional(Type.Array(CodeRefSchema)),
  },
  { additionalProperties: false },
);

const RevealSchema = Type.Object(
  {
    text: Text,
    artifacts: Type.Optional(Type.Array(StaticArtifactRequestSchema)),
    chart: Type.Optional(InteractiveChartRequestSchema),
  },
  { additionalProperties: false },
);

export const ArtifactSpecSchema = Type.Union([
  CodingPlanSchema,
  Type.Object({ type: Type.Literal('steps'), steps: Type.Array(StepSchema, { minItems: 2, maxItems: 8 }) }, { additionalProperties: false }),
  Type.Object(
    {
      type: Type.Literal('compare'),
      alternatives: Type.Array(Text, { minItems: 2, maxItems: 4 }),
      criteria: Type.Array(Text, { minItems: 2, maxItems: 6 }),
      /** cells[criterion][alternative] */
      cells: Type.Array(Type.Array(Text)),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { type: Type.Literal('predict'), question: Text, options: Type.Array(Text, { minItems: 2, maxItems: 5 }), reveal: RevealSchema },
    { additionalProperties: false },
  ),
  InteractiveChartRequestSchema,
  Type.Object({ type: Type.Union([Type.Literal('interactive'), Type.Literal('animation')]), goal: Text }, { additionalProperties: false }),
]);

const base = { conceptId: Text, intent: Text, presentation: PresentationSchema };
/**
 * TAUGHT: the targets of the node the turn explains or demonstrates; the code records them and gives an exercise only on a covered target.
 * TUTOR12: the question the message leaves to the learner and the verdict on the reply to the open one (`tutor-questions.ts`).
 */
const taught = {
  targetIds: Type.Optional(Type.Array(Text, { description: 'Gli id dei target del nodo (node.targets[].id) che questo messaggio spiega o mostra; lista vuota se non ne copre nessuno.' })),
  ...TUTOR_QUESTION_ARGUMENTS,
};

export const AskArgsSchema = Type.Object(
  {
    ...base,
    ...taught,
    response: Type.Union([
      Type.Object({ kind: Type.Literal('free_text') }, { additionalProperties: false }),
      Type.Object({ kind: Type.Literal('choice'), options: Type.Array(Text, { minItems: 2 }) }, { additionalProperties: false }),
    ]),
  },
  { additionalProperties: false },
);
export const ExplainArgsSchema = Type.Object({ ...base, ...taught, errorCheck: TUTOR_ERROR_CHECK, outsideCorrections: TUTOR_OUTSIDE_CORRECTIONS }, { additionalProperties: false });
const ReusableArtifactSchema = Type.Object({ artifactId: UuidSchema, version: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });
export const ArtifactArgsSchema = Type.Object({ ...base, ...taught, artifact: Type.Union([ArtifactSpecSchema, ReusableArtifactSchema]) }, { additionalProperties: false });
/** A request of the learner the exercise answers: one kind and the exact words, which the code checks against the learner's messages. */
export const LearnerRequestSchema = Type.Object(
  { kind: Type.Union([Type.Literal('more_challenge'), Type.Literal('consolidate'), Type.Literal('less_load')]), quote: Text },
  { additionalProperties: false },
);
/** The learner says they already know the target: their exact words, which the code checks against the learner's messages. */
export const AlreadyKnownSchema = Type.Object({ quote: Text }, { additionalProperties: false });
/** TUTOR12: `exercise` also takes the verdict on the learner's reply in chat, when the turn goes on with the exercise (`tutor-questions.ts`). */
export const ExerciseArgsSchema = Type.Object(
  { ...base, knowledgeTarget: Text, learnerRequest: Type.Optional(LearnerRequestSchema), alreadyKnown: Type.Optional(AlreadyKnownSchema), ...TUTOR_VERDICT_ARGUMENT },
  { additionalProperties: false },
);
export const NextArgsSchema = Type.Object(
  { reason: NextReasonSchema },
  { additionalProperties: false },
);
export const ReadNodeArgsSchema = Type.Object({ conceptId: Text }, { additionalProperties: false });
export const ListArtifactsArgsSchema = Type.Object({ conceptId: Text }, { additionalProperties: false });

const RepositoryPath = Type.String({ maxLength: 4096, pattern: '^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))[^\\u0000]*$' });
export const ListFilesArgsSchema = Type.Object({
  path: RepositoryPath, pattern: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
}, { additionalProperties: false });
export const ReadFileArgsSchema = Type.Object({
  path: Type.Intersect([RepositoryPath, Text]),
  startLine: Type.Optional(Type.Integer({ minimum: 1 })),
  endLine: Type.Optional(Type.Integer({ minimum: 1 })),
}, { additionalProperties: false });
export const SearchCodeArgsSchema = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 1024 }),
  regex: Type.Optional(Type.Boolean()), path: Type.Optional(RepositoryPath),
}, { additionalProperties: false });
export type ListFilesArgs = Static<typeof ListFilesArgsSchema>;
export type ReadFileArgs = Static<typeof ReadFileArgsSchema>;
export type SearchCodeArgs = Static<typeof SearchCodeArgsSchema>;

export const REPOSITORY_TUTOR_TOOLS: readonly TutorToolDefinition[] = [
  { name: 'list_files', kind: 'internal', description: 'Elenca i file della copia corrente, inclusi alias e voci escluse con motivo, e gli allegati attivi del progetto nella cartella allegati/.', parameters: ListFilesArgsSchema },
  { name: 'read_file', kind: 'internal', description: 'Leggi al massimo 300 righe di un file della copia corrente o di un allegato (allegati/<nome>), mai voci escluse.', parameters: ReadFileArgsSchema,
    refine: (args: ReadFileArgs) => args.endLine !== undefined && args.endLine < (args.startLine ?? 1) ? 'endLine non può precedere startLine' : undefined },
  { name: 'search_code', kind: 'internal', description: 'Cerca nella copia corrente e negli allegati attivi: massimo 50 risultati, senza esclusi o duplicati alias.', parameters: SearchCodeArgsSchema },
];

const HistoryScope = Type.String({ minLength: 1, maxLength: 64, description: '«project» (default: questo progetto), «all» (tutti i tuoi progetti raggiungibili) o l’ID di un progetto.' });
const HistoryDate = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}(T[0-9:.+Z-]+)?$', description: 'Data ISO, per esempio 2026-03-01.' });
const HistoryLimit = Type.Integer({ minimum: 1 });
export const ListSessionsArgsSchema = Type.Object({ scope: Type.Optional(HistoryScope), limit: Type.Optional(HistoryLimit) }, { additionalProperties: false });
export const SearchHistoryArgsSchema = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 512 }), scope: Type.Optional(HistoryScope), from: Type.Optional(HistoryDate), to: Type.Optional(HistoryDate), limit: Type.Optional(HistoryLimit),
}, { additionalProperties: false });
export const ReadHistoryArgsSchema = Type.Object({
  sessionId: Type.String({ minLength: 1, maxLength: 64 }), before: Type.Optional(Type.Integer({ minimum: 1 })), after: Type.Optional(Type.Integer({ minimum: 0 })), limit: Type.Optional(HistoryLimit),
}, { additionalProperties: false });
export const ReadPretestArgsSchema = Type.Object({}, { additionalProperties: false });
export type ListSessionsArgs = Static<typeof ListSessionsArgsSchema>;
export type SearchHistoryArgs = Static<typeof SearchHistoryArgsSchema>;
export type ReadHistoryArgs = Static<typeof ReadHistoryArgsSchema>;

/** The history tools: only the Tutor receives them, never a generator. Each call counts against the turn's read cap. */
export const HISTORY_TUTOR_TOOLS: readonly TutorToolDefinition[] = [
  { name: 'list_sessions', kind: 'internal', description: 'Elenca le sessioni di studio recenti (la più recente per prima) con progetto, nodo, date, numero di messaggi e riassunto di continuità, nel progetto corrente (anche le sessioni degli altri nodi) o in tutti i tuoi progetti raggiungibili.', parameters: ListSessionsArgsSchema },
  { name: 'search_history', kind: 'internal', description: 'Cerca nel testo dei messaggi passati (rilevanza, filtri per progetto e date, estratto di circa 300 caratteri). Restituisce voce, sessione, nodo, data e autore: per leggere intorno a un risultato usa read_history con il suo seq.', parameters: SearchHistoryArgsSchema,
    refine: (args: SearchHistoryArgs) => args.from !== undefined && args.to !== undefined && args.from > args.to ? 'from non può essere successivo a to' : undefined },
  { name: 'read_history', kind: 'internal', description: 'Leggi le voci di una sessione passata, in ordine, senza cursore le più recenti: «before» o «after» (seq di una voce) leggono prima o dopo quella voce. Allegati e fonti di altri progetti compaiono solo come segnaposto.', parameters: ReadHistoryArgsSchema,
    refine: (args: ReadHistoryArgs) => args.before !== undefined && args.after !== undefined ? 'usa before oppure after, non entrambi' : undefined },
  { name: 'read_pretest', kind: 'internal', description: 'Leggi le domande già valutate del pretest di questo progetto, dalla prima: item con domanda e soluzione, risposta del learner, esito, criteri e citazioni del revisore. Il pretest si fa prima delle sessioni e copre più nodi: non compare nello storico delle sessioni.', parameters: ReadPretestArgsSchema },
];

export type CodeRefArgs = Static<typeof CodeRefSchema>;
export type Presentation = Static<typeof PresentationSchema>;
export type StaticArtifactRequest = Static<typeof StaticArtifactRequestSchema>;
export type ArtifactSpec = Static<typeof ArtifactSpecSchema>;
export type AskArgs = Static<typeof AskArgsSchema>;
export type ExplainArgs = Static<typeof ExplainArgsSchema>;
export type ArtifactArgs = Static<typeof ArtifactArgsSchema>;
export type ExerciseArgs = Static<typeof ExerciseArgsSchema>;
export type NextArgs = Static<typeof NextArgsSchema>;

export interface TutorToolDefinition {
  readonly name: string;
  readonly kind: 'pedagogical' | 'internal';
  readonly description: string;
  readonly parameters: TSchema;
  /** Expand a plugin presentation before it meets the ordinary artifact checks. Never included in the model schema. */
  readonly render?: (wire: unknown) => Promise<unknown>;
  /** Checks that a schema cannot express; returns the reason given back to the Tutor. */
  readonly refine?: (args: never) => string | undefined;
}

// Labels render as plain text: HTML collapses spaces and canonically equivalent spellings look alike.
function visibleLabel(text: string): string {
  return text.normalize().trim().replace(/\s+/gu, ' ');
}

function refineArtifact(args: ArtifactArgs): string | undefined {
  const { artifact } = args;
  if ('artifactId' in artifact) {
    return args.presentation.artifacts?.length ? 'Per riusare un artefatto non richiedere nuovi artefatti nello stesso messaggio.' : undefined;
  }
  if (artifact.type === 'coding') return codingPlanProblem(artifact);
  if (artifact.type === 'steps') {
    const blank = artifact.steps.findIndex((step) => step.text.trim() === '');
    return blank === -1 ? undefined : `/artifact/steps/${blank}/text non può essere vuoto`;
  }
  if (artifact.type === 'predict') {
    if (artifact.question.trim() === '') return '/artifact/question non può essere vuota';
    const blank = artifact.options.findIndex((option) => option.trim() === '');
    if (blank !== -1) return `/artifact/options/${blank} non può essere vuota`;
    if (new Set(artifact.options.map((option) => visibleLabel(option).toLowerCase())).size !== artifact.options.length) return '/artifact/options deve avere opzioni distinte';
    return artifact.reveal.text.trim() === '' ? '/artifact/reveal/text non può essere vuoto' : undefined;
  }
  if (artifact.type !== 'compare') return undefined;
  for (const labels of [artifact.alternatives, artifact.criteria]) {
    const visible = new Set(labels.map(visibleLabel));
    if (visible.has('') || visible.size !== labels.length) return 'Usa intestazioni non vuote e distinte per le righe e le colonne del confronto.';
  }
  const complete =
    artifact.cells.length === artifact.criteria.length &&
    artifact.cells.every((row) => row.length === artifact.alternatives.length && row.every((cell) => cell.trim() !== ''));
  return complete ? undefined : '/artifact/cells deve avere una riga per criterio e una cella non vuota per alternativa';
}

function refineCodeRefs(refs: readonly CodeRefArgs[] | undefined, path: string): string | undefined {
  const index = (refs ?? []).findIndex((ref) => ref.startLine !== undefined && ref.endLine !== undefined && ref.endLine < ref.startLine);
  return index === -1 ? undefined : `${path}/${index} endLine non può precedere startLine`;
}

function refinePresented(args: { presentation: Presentation; artifact?: ArtifactArgs['artifact'] }): string | undefined {
  const fromSteps =
    args.artifact && 'type' in args.artifact && args.artifact.type === 'steps'
      ? args.artifact.steps.map((step, index) => refineCodeRefs(step.codeRefs, `/artifact/steps/${index}/codeRefs`)).find((problem) => problem !== undefined)
      : undefined;
  return refineCodeRefs(args.presentation.codeRefs, '/presentation/codeRefs') ?? fromSteps ?? (args.artifact ? refineArtifact(args as ArtifactArgs) : undefined);
}

/** The five pedagogical actions and the two internal tools every project has. */
export const CORE_TUTOR_TOOLS: readonly TutorToolDefinition[] = [
  { name: 'ask', kind: 'pedagogical', description: 'Fai una domanda non valutata al learner; in targetIds gli id dei target che la domanda spiega o mostra.', parameters: AskArgsSchema, refine: refinePresented },
  { name: 'explain', kind: 'pedagogical', description: 'Spiega; il learner prosegue scrivendo in chat. In targetIds gli id dei target che la spiegazione copre.', parameters: ExplainArgsSchema, refine: refinePresented },
  { name: 'artifact', kind: 'pedagogical', description: 'Mostra un blocco interattivo oppure riusa un artefatto esatto con artifactId e version da list_artifacts; in targetIds gli id dei target che il blocco mostra.', parameters: ArtifactArgsSchema, refine: refinePresented },
  { name: 'exercise', kind: 'pedagogical', description: 'Proponi un esercizio valutato su un target già coperto; il livello e l’esercizio li sceglie il sistema. Se il learner ha chiesto più sfida, consolidamento o meno carico in un suo messaggio dopo l’ultimo esercizio, indica un solo learnerRequest con il tipo e le sue parole esatte. Su un target non coperto l’esercizio parte solo se il learner dice di saperlo già: indica alreadyKnown con le sue parole esatte.', parameters: ExerciseArgsSchema, refine: refinePresented },
  { name: 'next', kind: 'pedagogical', description: 'Segnala la fine dell’attività; il passo successivo lo decide il codice.', parameters: NextArgsSchema },
  { name: 'read_node', kind: 'internal', description: 'Leggi target, stato e prerequisiti di un nodo della roadmap.', parameters: ReadNodeArgsSchema },
  { name: 'list_artifacts', kind: 'internal', description: 'Elenca gli artefatti già validati di un nodo.', parameters: ListArtifactsArgsSchema },
];

export interface TutorToolRegistry {
  readonly tools: readonly TutorToolDefinition[];
  /** Returns a registry that also offers `tools`; names must be new. */
  with(tools: readonly TutorToolDefinition[]): TutorToolRegistry;
  /**
   * Validates one model tool call and returns what the turn rules judge, plus the typed
   * arguments when they are valid.
   */
  parse(name: string, args: unknown): { readonly call: TutorToolCall; readonly args?: unknown };
}

export function createTutorToolRegistry(tools: readonly TutorToolDefinition[] = CORE_TUTOR_TOOLS): TutorToolRegistry {
  const byName = new Map<string, TutorToolDefinition>();
  for (const tool of tools) {
    if (byName.has(tool.name)) throw new Error(`Tutor tool «${tool.name}» is registered twice.`);
    byName.set(tool.name, tool);
  }
  return {
    tools,
    with: (more) => createTutorToolRegistry([...tools, ...more]),
    parse(name, args) {
      const tool = byName.get(name);
      if (!tool) return { call: { kind: 'unknown', name } };
      const first = Value.Check(tool.parameters, args) ? undefined : Value.Errors(tool.parameters, args).First();
      const argumentError = first
        ? `${first.path || '/'} ${first.message}`
        : (tool.refine as ((value: unknown) => string | undefined) | undefined)?.(args);
      if (tool.kind === 'internal') {
        return argumentError === undefined ? { call: { kind: 'internal', name }, args } : { call: { kind: 'internal', name, argumentError } };
      }
      const action = tool.render ? 'artifact' : name as PedagogicalAction;
      if (argumentError !== undefined) return { call: { kind: 'pedagogical', action, argumentError } };
      const reason = action === 'next' ? (args as NextArgs).reason : undefined;
      return { call: reason === undefined ? { kind: 'pedagogical', action } : { kind: 'pedagogical', action, reason }, args };
    },
  };
}

/**
 * The text description of a Tutor-written block, composed by code for the Tutor's context
 * and for screen readers. Generated diagrams and charts get theirs from the generator.
 */
export function summarizeArtifactSpec(artifact: ArtifactSpec): string {
  switch (artifact.type) {
    case 'coding':
      return `Esercizio JavaScript in ${artifact.stages.length} tappe: ${artifact.objective}`;
    case 'steps':
      return `Percorso in ${artifact.steps.length} passi. ${artifact.steps.map((step, index) => `Passo ${index + 1}: ${step.text}`).join(' ')}`;
    case 'compare':
      return `Confronto fra ${artifact.alternatives.join(', ')}. ${artifact.criteria
        .map((criterion, row) => `${criterion}: ${artifact.alternatives.map((alternative, column) => `${alternative} — ${artifact.cells[row]?.[column] ?? ''}`).join('; ')}.`)
        .join(' ')}`;
    case 'predict':
      return `Previsione: ${artifact.question} Opzioni: ${artifact.options.join('; ')}.`;
    case 'interactive_chart':
      return `Grafico interattivo: ${artifact.goal}`;
    case 'interactive':
      return `Simulazione: ${artifact.goal}`;
    case 'animation':
      return `Animazione: ${artifact.goal}`;
  }
}
