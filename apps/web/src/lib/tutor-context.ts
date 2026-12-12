import { attachmentPlaceholder, preparationContext, REPHRASE_LABELS, type LearningResult, type PreparationProjectFacts, type PrerequisiteToRevisit, type RephraseChoice, type RoadmapProposal, type SummaryAttachment, type TargetExerciseState } from '@mentat/engine';
import { dataDate, withoutInactiveSourceContent, type PretestQuestion, type StoredSummary } from '@mentat/db';

/*
 * What the turn of the web app (`tutor-conversation.ts`) gives the Tutor to read besides its prompts and tools: the blocks of its context,
 * with their keys and fixed texts, and the messages that answer a refused action. Pure: the caller reads the database and passes what it
 * read. The file is in the Tutor's prompt fingerprint (T25, `packages/llm/src/prompt-revisions.ts`): a text changed here asks a new revision
 * of the Tutor's prompts, so a new verification of the role.
 */

/** What the Tutor is told when the code refuses an `exercise` action: the reason, and what it may do instead. */
export const EXERCISE_REFUSALS: Record<string, string> = {
  persistent_error: 'Due prove consecutive su questo target e livello non sono state superate: l’azione exercise è bloccata. Scegli explain o artifact; una nuova prova torna possibile dopo, oppure se il learner la chiede esplicitamente in un suo messaggio (learnerRequest con le sue parole esatte).',
  no_new_item: 'Non ci sono item nuovi per questo target e livello e il target ha già le evidenze richieste: scegli un altro target, ask o explain.',
  history_item_missing: 'Verifica non disponibile: l’item dell’ultima prova non è più nel pool. Scegli ask o explain.',
  exercise_preparation_in_progress: 'Lo stesso esercizio è già in preparazione per un’altra richiesta (non quella che hai citato): l’azione exercise non può partire ora. Scegli ask o explain; l’esercizio già richiesto arriverà quando sarà pronto.',
  verification_unavailable: 'Verifica non disponibile per questo target e livello. Scegli ask o explain; solo il learner può richiedere esplicitamente un nuovo esercizio.',
  target_not_covered: 'Questo target non è ancora coperto (exercises[].covered è false): nessuna tua spiegazione lo ha dichiarato e il learner non lo ha superato. Prima spiegalo con explain o artifact indicando il suo id in targetIds (una domanda ask lo copre solo dopo che il learner ha risposto); oppure, se il learner ha scritto di saperlo già, ripeti exercise con alreadyKnown e le sue parole esatte.',
};

/** What the Tutor is told when it names an artifact, or a version of it, that this node cannot reuse. */
export const ARTIFACT_NOT_REUSABLE = 'L’artefatto o la versione non sono riutilizzabili in questo nodo. Usa list_artifacts oppure richiedi un nuovo artefatto.';

/** What the Tutor is told when it names a target that the active node does not have. */
export function unknownTargetRefusal(targetId: string, nodeTargetIds: readonly string[]): string {
  return `Il target «${targetId}» non esiste nel nodo attivo. Target disponibili: ${nodeTargetIds.join(', ') || 'nessuno'}.`;
}

/** What `read_node` and the context give for a node the approved roadmap does not have. */
export const NODE_UNAVAILABLE = 'Nodo non disponibile';

/** The source a repository read records: shown among the turn's reads and, kept for a retry, the `conceptId` of a confirmed read in the context. */
export const REPOSITORY_READ_SOURCES = {
  list: (path: string) => `repository:Elenco ${path || '/'}`,
  file: (path: string) => `repository:${path}`,
  search: (query: string) => `repository:Ricerca ${query}`,
} as const;

/** TUTORPREP: what the Tutor is told when, in preparation, it draws an artifact: no diagram or chart before the roadmap is approved. */
export const PREPARATION_ARTIFACT_REFUSAL = 'In preparazione rispondi solo con il messaggio, senza artefatti.';

/** The source `read_pretest` records among the turn's reads. */
export const PRETEST_READ_SOURCE = 'storico:le domande del pretest';

/**
 * What `read_pretest` gives the Tutor: the evaluated questions of the project's pretests, each with the node of its target in the approved
 * roadmap (null when the roadmap no longer has it), and the item showing the placeholder of a source no longer active (`inactive`).
 */
export function tutorPretestRead(input: { questions: readonly PretestQuestion[]; roadmap: RoadmapProposal | null | undefined; inactive: ReadonlyMap<string, string> }): { questions: unknown[] } {
  return { questions: input.questions.map((question) => ({ ...question, conceptId: input.roadmap?.targets.find((target) => target.id === question.targetId)?.conceptId ?? null,
    item: withoutInactiveSourceContent(question.item, input.inactive) })) };
}

/** One of the latest evidences of a node's targets, as read (at most ten, the latest first). */
export interface NodeEvidenceRow {
  readonly id: string;
  readonly target_id: string;
  readonly outcome: string;
  readonly answered_at: Date;
  readonly item: unknown;
  readonly answer: unknown;
  readonly criteria: unknown;
  readonly detail: unknown;
  readonly reviewer_version: string | null;
  readonly engine_version: string;
  readonly closed_scorer_version: string | null;
}

/**
 * A node of the roadmap as the Tutor reads it, in its context and from `read_node`: the node, its targets and performances, what the
 * learning says of it as of the account's time, and its latest evidence, whose item shows the placeholder of a source no longer active
 * (`inactive`) instead of its excerpts.
 */
export function tutorNode(input: { roadmap: RoadmapProposal; concept: RoadmapProposal['concepts'][number]; learning: LearningResult | null; evidence: readonly NodeEvidenceRow[]; inactive: ReadonlyMap<string, string> }): Record<string, unknown> {
  const { roadmap, concept, learning, evidence, inactive } = input;
  const targets = roadmap.targets.filter((target) => target.conceptId === concept.id);
  const ids = new Set(targets.map((target) => target.id));
  return { concept, targets, performances: roadmap.performances.filter((performance) => performance.conceptIds.includes(concept.id)),
    progress: learning?.projections.concepts.find((item) => item.conceptId === concept.id) ?? null,
    availability: learning?.projections.availability.find((item) => item.conceptId === concept.id) ?? null,
    mastery: learning?.projections.mastery.filter((item) => ids.has(item.targetId)) ?? [],
    memory: learning?.projections.memory.filter((item) => ids.has(item.targetId)) ?? [],
    recentEvidence: evidence.map((row) => ({
      evidenceId: row.id, targetId: row.target_id, outcome: row.outcome, answeredAt: row.answered_at.toISOString(),
      item: withoutInactiveSourceContent(row.item, inactive), answer: row.answer, criteria: row.criteria, detail: row.detail,
      reviewerVersion: row.reviewer_version, engineVersion: row.engine_version, closedScorerVersion: row.closed_scorer_version,
    })),
    recentErrors: evidence.filter((row) => row.outcome !== 'pass').map((row) => ({ targetId: row.target_id, outcome: row.outcome })) };
}

/**
 * What the Tutor receives about a returned exercise (`buildExerciseView`), as a fact. An outcome carries what the reserved phases hid
 * (solution, criteria, citations, misconceptions); a failure carries only the state «non valutato», never the answer.
 */
export function exerciseReturnFact(exerciseView: unknown, kind: 'outcome' | 'failure'): Record<string, unknown> | null {
  const view = exerciseView as { phase: string; targetId: string; item: { level: number; prompt: string }; answer?: unknown; difficulty?: unknown; solution?: unknown;
    evidence?: { outcome: string; label: string; criteria: unknown; detail: unknown; afterClarification: boolean } } | null;
  if (!view) return null;
  if (kind === 'failure') return { tipo: 'valutazione_non_riuscita', stato: 'non valutato', targetId: view.targetId, livello: view.item.level, domandaDellEsercizio: view.item.prompt };
  if (view.phase !== 'evaluated' || !view.evidence) return null;
  return { tipo: 'esito_esercizio', targetId: view.targetId, livello: view.item.level, esercizio: view.item, rispostaDelLearner: view.answer,
    esito: { risultato: view.evidence.outcome, etichetta: view.evidence.label, criteri: view.evidence.criteria, dettaglio: view.evidence.detail, dopoChiarimento: view.evidence.afterClarification },
    difficoltaPercepita: view.difficulty, rispostaDiRiferimento: view.solution };
}

export interface TutorContextEntry {
  readonly seq: number;
  readonly entryId: string;
  readonly interrupted?: boolean;
  readonly delivery?: string;
  readonly attachmentIds?: readonly string[];
  readonly artifacts?: readonly { readonly artifactVersion?: number; readonly dataSource?: { readonly retrievedAt: string } }[];
}

/** A chart whose data «Aggiorna dati» replaced is described by its new version: the Tutor also learns from when the data dates. */
function withDataUpdates(entry: Omit<TutorContextEntry, 'attachmentIds'>): Omit<TutorContextEntry, 'attachmentIds'> {
  if (!entry.artifacts?.some((artifact) => artifact.dataSource && (artifact.artifactVersion ?? 1) > 1)) return entry;
  return { ...entry, artifacts: entry.artifacts.map((artifact) => artifact.dataSource && (artifact.artifactVersion ?? 1) > 1
    ? { ...artifact, aggiornamento: `dati aggiornati il ${dataDate(new Date(artifact.dataSource.retrievedAt))}` } : artifact) };
}

/** The entries of the log that are part of the context: not those a compaction summary stands in for, nor queued or interrupted ones. */
export function tutorContextEntries(conversation: Record<string, unknown>, compaction: StoredSummary | null): TutorContextEntry[] {
  const covered = compaction?.coveredSeq ?? 0;
  const all: TutorContextEntry[] = Array.isArray(conversation.entries) ? conversation.entries : [];
  return all.filter((entry) => !entry.interrupted && entry.delivery !== 'queued' && entry.seq > covered);
}

export interface TutorConversationContext {
  readonly conversation: Record<string, unknown>;
  readonly riassunto_conversazione?: string;
  readonly riassunto_chat?: string;
  readonly riassunto_continuita?: string;
}

/**
 * The conversation as the Tutor sees it: the log is untouched, but only `entries` (`tutorContextEntries`) are in it, the summaries stand
 * in for the rest, the text of a source no longer active (`inactive`) is its placeholder wherever an entry cites it, and an attachment
 * of a message (`attachments`, by entry) that is no longer active appears as its placeholder («[allegato archiviato: nome]», «[allegato
 * cancellato: nome]») instead of its ID. Nothing here is ever published.
 */
export function tutorConversationContext(input: {
  conversation: Record<string, unknown>; entries: readonly TutorContextEntry[]; attachments: ReadonlyMap<string, readonly SummaryAttachment[]>;
  inactive: ReadonlyMap<string, string>; compaction: StoredSummary | null; chat: StoredSummary | null; continuity: StoredSummary | null;
}): TutorConversationContext {
  const entries = input.entries.map(({ attachmentIds, ...rawEntry }) => {
    const entry = withDataUpdates(withoutInactiveSourceContent(rawEntry, input.inactive));
    if (!attachmentIds) return entry;
    const known = input.attachments.get(entry.entryId) ?? [];
    const placeholders = known.flatMap((attachment) => attachmentPlaceholder(attachment) ?? []);
    const active = known.filter((attachment) => attachment.status === 'active').map(({ attachmentId, name }) => ({ attachmentId, name }));
    return { ...entry, ...(active.length ? { attachments: active } : {}), ...(placeholders.length ? { attachmentPlaceholders: placeholders } : {}) };
  });
  return {
    conversation: { ...input.conversation, entries },
    ...(input.compaction ? { riassunto_conversazione: input.compaction.text } : {}),
    ...(input.chat ? { riassunto_chat: input.chat.text } : {}),
    ...(input.continuity ? { riassunto_continuita: input.continuity.text } : {}),
  };
}

/**
 * The context of a Tutor turn, in the order the Tutor reads it: the goal, the node (`tutorNode`), the exercises of each of its targets
 * (`exercises`, TAUGHT: covered, the next level, a ready item, the highest pass, the last outcome and its origin) and the nodes it is
 * connected to by a prerequisite, the active attachments, the returned exercise (`evento`), the resumption, the «Riformula» choice being
 * answered and those of the recent window, the outcomes of the artifacts, the review with the prerequisites to revisit, and the conversation.
 */
export function tutorTurnContext(input: {
  roadmap: RoadmapProposal | null | undefined; nodeId: string; goal: unknown; node: unknown; exercises: readonly TargetExerciseState[]; attachments: readonly unknown[];
  returnFact: Record<string, unknown> | null; suspendedAt: Date | null;
  rephrase: { readonly choice: RephraseChoice; readonly originalText: string } | null; rephraseDays: number; rephraseCounts: Partial<Record<RephraseChoice, number>>;
  artifactOutcomes: readonly unknown[]; review: unknown; reviewPrerequisites: readonly PrerequisiteToRevisit[] | undefined; conversation: TutorConversationContext;
}): Record<string, unknown> {
  const concept = input.roadmap?.concepts.find((item) => item.id === input.nodeId);
  const connected = input.roadmap?.concepts.filter((item) => concept?.prerequisiteIds.includes(item.id) || item.prerequisiteIds.includes(input.nodeId)) ?? [];
  const rephraseCounts = Object.entries(input.rephraseCounts).map(([choice, count]) => [REPHRASE_LABELS[choice as RephraseChoice], count]);
  return { goal: input.goal, node: input.node, exercises: input.exercises, connected, ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}), ...(input.returnFact ? { evento: input.returnFact } : {}), ...(input.suspendedAt ? { ripresa: { sospesaIl: input.suspendedAt.toISOString() } } : {}),
    ...(input.rephrase ? { richiesta_riformulazione: { scelta: REPHRASE_LABELS[input.rephrase.choice], messaggioOriginale: input.rephrase.originalText } } : {}),
    ...(rephraseCounts.length ? { riformulazioni_recenti: { giorni: input.rephraseDays, scelte: Object.fromEntries(rephraseCounts) } } : {}),
    ...(input.artifactOutcomes.length ? { esiti_artefatti: input.artifactOutcomes } : {}),
    ...(input.review ? { review: input.review, prerequisiti_da_ripassare: input.reviewPrerequisites ?? [] } : {}),
    ...input.conversation };
}

/**
 * TUTORPREP: the context of a Tutor turn while the project is in preparation, with no node: the preparation as the cards show it to the
 * learner (`preparazione`, built by `preparationContext`: goal, competenze, the roadmap and its proposal, the step to take now), and the conversation.
 */
export function tutorPreparationContext(input: { preparation: PreparationProjectFacts; conversation: TutorConversationContext }): Record<string, unknown> {
  return { preparazione: preparationContext(input.preparation), ...input.conversation };
}
