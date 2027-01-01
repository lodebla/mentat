import type { ExerciseView, WebResource } from '@mentat/contract';
import { attachmentPlaceholder, preparationContext, probeVerifiedTargetIds, recentErrors, REPHRASE_LABELS, type ConceptAvailability, type ErrorAttempt, type LearningResult, type PreparationProjectFacts, type PrerequisiteToRevisit, type PretestOrientation, type RephraseChoice, type ReviewNeedFact, type RoadmapProposal, type SummaryAttachment, type TargetExerciseState, type TargetProgress } from '@mentat/engine';
import { dataDate, withoutInactiveSourceContent, type NotebookHit, type PretestQuestion, type ReviewReport, type StoredSummary } from '@mentat/db';
import { exerciseFocus, offCriterionQuotes } from './exercise-focus';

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

/** TUTOR12: what the Tutor is told when it gives `previousAnswer` while no message the turn takes answers an open question. */
export const PREVIOUS_ANSWER_REFUSAL = 'previousAnswer vale solo quando domandaAperta ha rispostaOra, cioè quando un messaggio del learner a cui rispondi adesso risponde a quella domanda: qui non è così. Ripeti l’azione senza previousAnswer.';

/** TUTOR12: what the Tutor is told when the message that answers a failed evaluation declares targets: that message covers nothing. */
export const FAILED_EVALUATION_COVERAGE_REFUSAL = 'Questo messaggio risponde a una valutazione non riuscita: dice solo che il learner può riprovare la valutazione e non spiega né copre obiettivi. Ripeti l’azione con targetIds vuoto.';

type NodeMap = {
  concepts: readonly Pick<RoadmapProposal['concepts'][number], 'id' | 'title'>[];
  targets: readonly Pick<RoadmapProposal['targets'][number], 'conceptId' | 'statement'>[];
};

// Keep quotes, signs (C++), and the rest of the sentence: a fragment may omit a negation or a correction.
const wording = (text: string) => text.trim().toLowerCase().replace(/\s+/gu, ' ').replace(/[.!?]+$/u, '').trimEnd();
const nodeName = (text: string) => text.replace(/^(?:(?:il|lo|la|i|gli|le) |l['’])/u, '');

/** A direct request names a single node. A subject mentioned in a question is not a destination. */
function requestedNode(text: string, roadmap: NodeMap): string | undefined {
  const request = /^(?:per favore[,:]? )?(?:apri|passiamo|andiamo|torniamo|studiamo|facciamo|portami|spostiamoci|(?:possiamo|posso|voglio|vorrei) (?:passare|andare|tornare|aprire|fare|studiare)) (.+)$/u.exec(text);
  if (!request) return undefined;
  const destination = nodeName(request[1]!.replace(/,? per favore$/u, '').replace(/^(?:(?:a|al|allo|alla|ai|agli|alle|su|sul|sulla) |all['’])/u, '')).replace(/^nodo /u, '');
  let found: string | undefined;
  for (const { id, title } of roadmap.concepts) {
    if (wording(id) !== destination && nodeName(wording(title)) !== destination) continue;
    if (found) return undefined;
    found = id;
  }
  // «Torniamo a WHERE?»: a technical term written in capitals in the objectives of just one node.
  if (found || !/^[a-z]{2,}$/u.test(destination)) return found;
  const term = destination.toUpperCase();
  for (const { conceptId, statement } of roadmap.targets) {
    if (!statement.split(/[^\p{L}\p{N}_]+/u).includes(term)) continue;
    if (found && found !== conceptId) return undefined;
    found = conceptId;
  }
  return found;
}

/** ONECHAT: a study chat can move only to an accessible node and never from a section the learner has not used. */
export function openNodeRefusal(input: {
  conceptId: string; activeNodeId: string; roadmap: NodeMap | null | undefined; locked: boolean; idleSection: boolean; activeLearned: boolean;
  latest: { text: string; canRequestMove: boolean } | undefined; quote: string | undefined;
}): string | undefined {
  const { roadmap, latest, quote } = input;
  if (!roadmap?.concepts.some((node) => node.id === input.conceptId)) return `Il nodo «${input.conceptId}» non è nella mappa: usa uno degli id di mappa[].id.`;
  if (input.conceptId === input.activeNodeId) return 'La chat è già su questo nodo: scegli un’altra azione.';
  if (input.locked) return `Il nodo «${input.conceptId}» è bloccato dai prerequisiti e non puoi aprirlo tu: dillo al learner e lascia a lui la scelta; se vuole, può aprirlo dalla mappa confermando.`;
  // ONECHAT: a section opened by a change of node is worked before the chat moves again (no chain of moves without the learner).
  if (input.idleSection) return 'La chat è appena arrivata su questo nodo e il learner non ha ancora fatto nulla qui: lavora su questo nodo con lui; potrai aprirne un altro dopo un suo messaggio o un suo esercizio.';
  if (!latest && !quote && input.activeLearned) return undefined;
  if (latest && latest.canRequestMove && quote) {
    const request = wording(latest.text);
    if (wording(quote) === request && requestedNode(request, roadmap) === input.conceptId) return undefined;
  }
  const progress = input.activeLearned ? '' : 'Il nodo attivo non è ancora appreso. ';
  return progress + 'Resta su questo nodo e rispondi qui. Per cambiare nodo serve una richiesta diretta che lo nomini: cita in learnerRequest l’ultimo messaggio intero di chi studia. Una domanda di passaggio o un’opzione del Tutor non bastano. Se la destinazione non è chiara, chiedi quale nodo aprire.';
}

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

export const RECENT_EVIDENCE_LIMIT = 10;
export interface NodeEvidenceRow extends ErrorAttempt {
  readonly outcome: string;
  readonly answered_at: Date;
  readonly recent: {
    readonly item: unknown;
    readonly answer: unknown;
    readonly criteria: unknown;
    readonly detail: unknown;
    readonly reviewerVersion: string | null;
    readonly engineVersion: string;
    readonly closedScorerVersion: string | null;
  } | null;
}

/**
 * A node of the roadmap as the Tutor reads it, in its context and from `read_node`: the node, its targets and performances, what the
 * learning says of it as of the account's time, and its latest evidence, whose item shows the placeholder of a source no longer active
 * (`inactive`) instead of its excerpts.
 */
export function tutorNode(input: { roadmap: RoadmapProposal; concept: RoadmapProposal['concepts'][number]; learning: LearningResult | null; evidence: readonly NodeEvidenceRow[]; inactive: ReadonlyMap<string, string> }) {
  const { roadmap, concept, learning, evidence, inactive } = input;
  const targets = roadmap.targets.filter((target) => target.conceptId === concept.id);
  const ids = new Set(targets.map((target) => target.id));
  return { concept, targets, performances: roadmap.performances.filter((performance) => performance.conceptIds.includes(concept.id)),
    progress: learning?.projections.concepts.find((item) => item.conceptId === concept.id) ?? null,
    availability: learning?.projections.availability.find((item) => item.conceptId === concept.id) ?? null,
    mastery: learning?.projections.mastery.filter((item) => ids.has(item.targetId)) ?? [],
    memory: learning?.projections.memory.filter((item) => ids.has(item.targetId)) ?? [],
    recentEvidence: evidence.flatMap(({ id, targetId, outcome, answered_at, recent }) => recent ? [{
      evidenceId: id, targetId, outcome, answeredAt: answered_at.toISOString(),
      item: withoutInactiveSourceContent(recent.item, inactive), answer: recent.answer, criteria: recent.criteria, detail: recent.detail,
      reviewerVersion: recent.reviewerVersion, engineVersion: recent.engineVersion, closedScorerVersion: recent.closedScorerVersion,
    }] : []),
    recentErrors: recentErrors(evidence, RECENT_EVIDENCE_LIMIT) };
}

/**
 * What the Tutor receives about a returned exercise (`buildExerciseView`), as a fact. An outcome carries what the reserved phases hid
 * (solution, criteria, citations, misconceptions); a failure carries only the state «non valutato», never the answer.
 */
export function exerciseReturnFact(view: ExerciseView | null, kind: 'outcome' | 'failure') {
  if (!view) return null;
  if (kind === 'failure') return { tipo: 'valutazione_non_riuscita', stato: 'non valutato', targetId: view.targetId, livello: view.item?.level, domandaDellEsercizio: view.item?.prompt };
  if (view.phase !== 'evaluated') return null;
  if (view.contestation) return { tipo: 'esito_contestato', targetId: view.targetId };
  return { tipo: 'esito_esercizio', targetId: view.targetId, livello: view.item?.level, esercizio: view.item, rispostaDelLearner: view.answer,
    esito: { risultato: view.evidence.outcome, etichetta: view.evidence.label, criteri: view.evidence.criteria, dettaglio: view.evidence.detail, dopoChiarimento: view.evidence.afterClarification },
    difficoltaPercepita: view.difficulty, rispostaDiRiferimento: view.solution, guida: exerciseFocus(view),
    fuoriCriterio: offCriterionQuotes(view).length || undefined };
}

export interface TutorContextEntry {
  readonly seq: number;
  readonly entryId: string;
  readonly interrupted?: boolean;
  readonly nodeId?: string;
  readonly delivery?: string;
  readonly teachBack?: { readonly entryId?: string };
  readonly replyToEntryId?: string;
  readonly rephraseOf?: string;
  readonly attachmentIds?: readonly string[];
  readonly webResources?: readonly WebResource[];
  readonly artifacts?: readonly { readonly artifactVersion?: number; readonly dataSource?: { readonly retrievedAt: string } }[];
}

// Web titles may themselves include an address. The learner keeps the verbatim copy.
function withoutWebAddresses(text: string) {
  return text.replace(/https?:\/\/\S+/gi, '[indirizzo omesso]');
}

/** Both the tool result and later context carry metadata only. The link stays in the learner’s copy. */
export function tutorWebResource({ title, source, resourceId, language, estimatedDuration, contentType, reasonForSelection }: WebResource) {
  return { title: withoutWebAddresses(title), source, resourceId, language, estimatedDuration, contentType, reasonForSelection };
}

/** The local citation keeps its exact range. Even a note can be anchored to the saved URL. */
export function tutorNotebookHit(hit: NotebookHit) {
  if (hit.format !== 'link') return hit;
  return { title: withoutWebAddresses(hit.title), source: 'Link salvato. Pagina non importata.', note: hit.note && withoutWebAddresses(hit.note) };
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
  // Teach Back never triggers compaction. Only its last exchange and explicit references belong in ordinary study.
  const eligible = (entry: TutorContextEntry) => entry.seq > covered && !entry.interrupted && entry.delivery !== 'queued';
  const latest = all.findLast((entry) => entry.teachBack && eligible(entry));
  if (!latest) return all.filter(eligible);
  const references = new Set([latest.entryId]);
  if (latest.teachBack?.entryId) references.add(latest.teachBack.entryId);
  for (const entry of all) {
    if (!eligible(entry)) continue;
    if (entry.replyToEntryId) references.add(entry.replyToEntryId);
    if (entry.rephraseOf) references.add(entry.rephraseOf);
  }
  return all.filter((entry) => eligible(entry) && (!entry.teachBack || references.has(entry.entryId)));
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
 * cancellato: nome]») instead of its ID. ONECHAT: an entry of another section than the active node's (`nodeId`) keeps its `nodeId`, the
 * others lose it, and the sections are not repeated. Nothing here is ever published.
 */
export function tutorConversationContext(input: {
  conversation: Record<string, unknown>; entries: readonly TutorContextEntry[]; attachments: ReadonlyMap<string, readonly SummaryAttachment[]>;
  inactive: ReadonlyMap<string, string>; compaction: StoredSummary | null; chat: StoredSummary | null; continuity: StoredSummary | null; nodeId?: string;
}): TutorConversationContext {
  const entries = input.entries.map(({ attachmentIds, nodeId, webResources, ...rawEntry }) => {
    const entry = { ...withDataUpdates(withoutInactiveSourceContent(rawEntry, input.inactive)),
      ...(webResources ? { webResources: webResources.map(tutorWebResource) } : {}),
      ...(nodeId !== undefined && nodeId !== input.nodeId ? { nodeId } : {}) };
    if (!attachmentIds) return entry;
    const known = input.attachments.get(entry.entryId) ?? [];
    const placeholders = known.flatMap((attachment) => attachmentPlaceholder(attachment) ?? []);
    const active = known.filter((attachment) => attachment.status === 'active').map(({ attachmentId, name }) => ({ attachmentId, name }));
    return { ...entry, ...(active.length ? { attachments: active } : {}), ...(placeholders.length ? { attachmentPlaceholders: placeholders } : {}) };
  });
  return {
    // The sections are the view's: the Tutor reads the node of each entry (an undefined key is not sent).
    conversation: { ...input.conversation, entries, sections: undefined },
    ...(input.compaction ? { riassunto_conversazione: input.compaction.text } : {}),
    ...(input.chat ? { riassunto_chat: input.chat.text } : {}),
    ...(input.continuity ? { riassunto_continuita: input.continuity.text } : {}),
  };
}

/** TUTORCTX: a node's progress and access in the map, in the words the map of the app shows them (`nodeState`, roadmap-map.tsx). */
const PROGRESS_WORDS: Readonly<Record<TargetProgress, string>> = { unseen: 'da iniziare', learning: 'in corso', learned: 'appreso' };
const ACCESS_WORDS: Readonly<Record<ConceptAvailability, string>> = { available: 'disponibile', available_relaxed: 'con riserva', locked: 'bloccato dai prerequisiti' };

/**
 * A primary pass verifies the node; a follow-up pass verifies only the objective it tested.
 */
function pretestReading(orientations: readonly PretestOrientation[], conceptId: string): 'da verificare' | 'presunto' | 'non valutato' {
  const own = orientations.filter((orientation) => orientation.conceptId === conceptId);
  if (own.some((orientation) => orientation.origin === 'direct' && orientation.status !== 'unassessed' && orientation.status !== 'verified_l2')) return 'da verificare';
  return own.some((orientation) => orientation.origin === 'inferred' && orientation.status === 'presumed_known') ? 'presunto' : 'non valutato';
}

/**
 * A Tutor action of the session, the latest first: the action and the targets it declared (`targetIds`). Two facts of the session that
 * are no message of the Tutor come among them, in their place in time, with no targets: `exercise` also for a graded exercise the learner
 * started alone, and `node_change` when the chat moved to another node.
 */
export interface TutorActionFact {
  readonly action: string | null;
  readonly targetIds: readonly string[];
}

/**
 * TUTORCTX: the approved roadmap as the Tutor reads it in every turn of a node (`mappa`, D12): every node with its progress, access and
 * prerequisites; the node and its direct neighbours (prerequisites and dependents) also with their targets: statement, required level, the
 * pretest of the node, covered, the highest level passed and the last outcome (`targetExerciseStates`). TUTOR12: every other node with the
 * id and statement of its targets, so that the Tutor finds in the map the node where a topic is treated (a question or request that belongs
 * to another node is pointed there by the map, never by a name in the conversation); the rest of them it reads with `read_node`. Each
 * target of the active node says how to open it (`partenza`, D25): from a problem when the pretest verified it
 * (`probeVerifiedTargetIds`) or it has a valid pass, otherwise from an explanation; and how many questions in a row the Tutor asked on it
 * (`domandeDiFila`): the latest Tutor messages that are `ask` declaring it. No rule of the code acts on either: the prompt does.
 */
export function tutorMap(input: {
  roadmap: RoadmapProposal; nodeId: string; learning: LearningResult | null; targetStates: readonly TargetExerciseState[];
  pretestOrientations: readonly PretestOrientation[]; tutorActions: readonly TutorActionFact[];
}): Record<string, unknown>[] {
  const { roadmap, nodeId, learning } = input;
  const active = roadmap.concepts.find((concept) => concept.id === nodeId);
  const withTargets = new Set([nodeId, ...active?.prerequisiteIds ?? [], ...roadmap.concepts.filter((concept) => concept.prerequisiteIds.includes(nodeId)).map((concept) => concept.id)]);
  const states = new Map(input.targetStates.map((state) => [state.targetId, state]));
  const verified = probeVerifiedTargetIds(input.pretestOrientations, roadmap.targets);
  const asksInARow = (targetId: string) => {
    const broken = input.tutorActions.findIndex((entry) => entry.action !== 'ask' || !entry.targetIds.includes(targetId));
    return broken < 0 ? input.tutorActions.length : broken;
  };
  return roadmap.concepts.map((concept) => {
    const progress = learning?.projections.concepts.find((entry) => entry.conceptId === concept.id)?.progress ?? 'unseen';
    const availability = learning?.projections.availability.find((entry) => entry.conceptId === concept.id)?.availability ?? 'locked';
    const node = { id: concept.id, titolo: concept.title, stato: PROGRESS_WORDS[progress], accesso: ACCESS_WORDS[availability], prerequisiti: concept.prerequisiteIds };
    if (!withTargets.has(concept.id)) return { ...node, obiettivi: roadmap.targets.filter((target) => target.conceptId === concept.id).map((target) => ({ id: target.id, enunciato: target.statement })) };
    const nodePretest = pretestReading(input.pretestOrientations, concept.id);
    return { ...node, obiettivi: roadmap.targets.filter((target) => target.conceptId === concept.id).map((target) => {
      const state = states.get(target.id);
      const pretest = verified.has(target.id) ? 'verificato' : nodePretest;
      const objective = { id: target.id, enunciato: target.statement, livelloRichiesto: target.requiredLevel, pretest, coperto: state?.covered ?? false,
        livelloSuperato: state?.highestPassedLevel ?? null, ultimoEsito: state?.lastOutcome ?? null };
      if (concept.id !== nodeId) return objective;
      return { ...objective, partenza: pretest === 'verificato' || objective.livelloSuperato !== null ? 'problema' : 'spiegazione', domandeDiFila: asksInARow(target.id) };
    }) };
  });
}

/** A node with targets to review when a study chat resumes, as `ripresa.daRipassare` gives it. */
export interface ReviewAtResumption {
  readonly id: string;
  readonly titolo: string;
  readonly obiettivi: readonly { readonly id: string; readonly enunciato: string; readonly motivo: 'da ripassare' | 'da riconfermare' }[];
}

/**
 * TUTORCTX (D14): the targets the review plan gives to review now (`readProjectReviewNeed`), by node in the order of the queue, for the
 * Tutor of a study chat that resumes: it may open with one short recall question on one of them.
 */
export function reviewsAtResumption(roadmap: RoadmapProposal, need: readonly Pick<ReviewNeedFact, 'targetId' | 'reason'>[]): ReviewAtResumption[] {
  const byNode = new Map<string, { id: string; titolo: string; obiettivi: ReviewAtResumption['obiettivi'][number][] }>();
  for (const fact of need) {
    const target = roadmap.targets.find((entry) => entry.id === fact.targetId);
    const concept = roadmap.concepts.find((entry) => entry.id === target?.conceptId);
    if (!target || !concept) continue;
    const node = byNode.get(concept.id) ?? { id: concept.id, titolo: concept.title, obiettivi: [] };
    node.obiettivi.push({ id: target.id, enunciato: target.statement, motivo: fact.reason === 'due' ? 'da ripassare' : 'da riconfermare' });
    byNode.set(concept.id, node);
  }
  return [...byNode.values()];
}

/** TUTOR12: a question a Tutor message left to the learner (`question`), with its node and the Tutor's verdict on the reply, if any. */
export interface TutorQuestionFact {
  readonly seq: number;
  readonly question: string;
  readonly nodeId: string | null;
  readonly outcome: 'correct' | 'incorrect' | null;
}

/** TUTOR12: the open question of the chat; `answered`: a message this turn takes answers it (the Tutor may then give its verdict). */
export type OpenTutorQuestionFact = TutorQuestionFact & { readonly answered: boolean };

/**
 * TUTOR12: the Tutor's questions as it reads them. `domandeRisolte`: those on the active node the learner solved (the Tutor answered their
 * reply `correct`), in every chat of the project, the oldest first; `domandaAperta`: the question a message of this turn answers
 * (`rispostaOra`), else the latest question of this chat, while it is not solved, with its node when it is another one and «sbagliata»
 * once a reply was not right. Both are absent when empty.
 */
export function tutorQuestions(input: { solved: readonly TutorQuestionFact[]; open: OpenTutorQuestionFact | null; nodeId: string }): Record<string, unknown> {
  const { open } = input;
  return {
    ...(input.solved.length ? { domandeRisolte: input.solved.map(({ seq, question }) => ({ seq, domanda: question })) } : {}),
    ...(open ? { domandaAperta: { seq: open.seq, domanda: open.question, ...(open.nodeId !== null && open.nodeId !== input.nodeId ? { nodeId: open.nodeId } : {}),
      ...(open.outcome === 'incorrect' ? { ultimaRisposta: 'sbagliata' } : {}), ...(open.answered ? { rispostaOra: true } : {}) } } : {}),
  };
}

/** ONECHAT: the section of the active node has just begun: the chat came from `daNodo`, moved by the learner or by the Tutor. */
export interface NodeChangeFact {
  readonly daNodo: string;
  readonly da: 'learner' | 'tutor';
}

/**
 * LEARNQA: how many of the Tutor's latest actions in a row proposed no graded exercise (`messaggiSenzaProva`): its messages and its `next`
 * proposals, back to the last graded exercise of the session (one the Tutor proposed or one the learner started alone) or to the last
 * change of node, whichever is later. Only a graded exercise moves a target towards «learned», and a Tutor that answers one question
 * after the other never gets there: the prompt acts on the count. A new node starts from zero: its first explanations are not late.
 */
export function messagesWithoutExercise(tutorActions: readonly TutorActionFact[]): number {
  const end = tutorActions.findIndex((entry) => entry.action === 'exercise' || entry.action === 'node_change');
  return end < 0 ? tutorActions.length : end;
}

/**
 * The context of a Tutor turn, in the order the Tutor reads it: the goal, the node (`tutorNode`), the exercises of each of its targets
 * (`exercises`, TAUGHT: covered, the next level, a ready item, the highest pass, the last outcome and its origin), the map of the roadmap
 * (`tutorMap`), the Tutor's messages in a row with no graded exercise (`messaggiSenzaProva`, not in a review, where the Tutor administers
 * none), the Tutor's solved and open questions (`tutorQuestions`), the active attachments, the returned exercise (`evento`), the
 * resumption with the targets to review (`reviewsAtResumption`), the change of node that opened this section (`cambioNodo`), the report of
 * a review ended since the Tutor last wrote (`ripasso`), the «Riformula» choice being answered and those of the recent window, the outcomes
 * of the artifacts, the review with the prerequisites to revisit, and the conversation.
 */
export function tutorTurnContext(input: {
  roadmap: RoadmapProposal | null | undefined; nodeId: string; goal: unknown; node: unknown; learning: LearningResult | null; targetStates: readonly TargetExerciseState[];
  pretestOrientations: readonly PretestOrientation[]; tutorActions: readonly TutorActionFact[]; questions: { readonly solved: readonly TutorQuestionFact[]; readonly open: OpenTutorQuestionFact | null };
  attachments: readonly unknown[];
  returnFact: Record<string, unknown> | null; suspendedAt: Date | null; reviewsAtResumption: readonly ReviewAtResumption[];
  nodeChange: NodeChangeFact | null; reviewReport: ReviewReport | null;
  rephrase: { readonly choice: RephraseChoice; readonly originalText: string } | null; rephraseDays: number; rephraseCounts: Partial<Record<RephraseChoice, number>>;
  artifactOutcomes: readonly unknown[]; review: unknown; reviewPrerequisites: readonly PrerequisiteToRevisit[] | undefined; conversation: TutorConversationContext;
}): Record<string, unknown> {
  const { roadmap } = input;
  const nodeTargetIds = new Set(roadmap?.targets.filter((target) => target.conceptId === input.nodeId).map((target) => target.id));
  const mappa = roadmap ? tutorMap({ roadmap, nodeId: input.nodeId, learning: input.learning, targetStates: input.targetStates, pretestOrientations: input.pretestOrientations, tutorActions: input.tutorActions }) : [];
  const rephraseCounts = Object.entries(input.rephraseCounts).map(([choice, count]) => [REPHRASE_LABELS[choice as RephraseChoice], count]);
  return { goal: input.goal, node: input.node, exercises: input.targetStates.filter((state) => nodeTargetIds.has(state.targetId)), mappa,
    ...(input.review ? {} : { messaggiSenzaProva: messagesWithoutExercise(input.tutorActions) }),
    ...tutorQuestions({ ...input.questions, nodeId: input.nodeId }),
    ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}), ...(input.returnFact ? { evento: input.returnFact } : {}),
    ...(input.suspendedAt ? { ripresa: { sospesaIl: input.suspendedAt.toISOString(), ...(input.reviewsAtResumption.length ? { daRipassare: input.reviewsAtResumption } : {}) } } : {}),
    ...(input.nodeChange ? { cambioNodo: input.nodeChange } : {}), ...(input.reviewReport ? { ripasso: input.reviewReport } : {}),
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
