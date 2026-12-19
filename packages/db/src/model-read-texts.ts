/*
 * The fixed texts that the database readers put into what the Tutor reads: the notes of the artifacts and the resumption labels of the
 * conversation (`readConversation`), the date of the downloaded data of a chart, the labels of an evaluated exercise (`buildExerciseView`),
 * and the results and refusals of the repository and history tools. The same texts reach the learner where those views are shown.
 * The file is in the Tutor's prompt fingerprint (T25, `packages/llm/src/prompt-revisions.ts`), by its texts: a text changed here asks a new
 * revision of the Tutor's prompts, so a new verification of the role. Only fixed texts live here; which data they go with stays in the readers.
 */

/** The note under an artifact of the conversation, by its state. */
export const ARTIFACT_NOTES = {
  retired: 'Artefatto ritirato: si riferisce a una copia precedente del codice.',
  browserFailure: 'Il grafico non si è potuto mostrare.',
  reported: 'Grazie, non lo userò più',
  checked: 'Controllato che funzioni, non che sia corretto',
  fixedFallback: 'Il grafico interattivo non è riuscito: ecco una versione fissa. Controllato che funzioni, non che sia corretto',
  chartFailed: 'Non è stato possibile preparare il grafico, nemmeno in versione fissa. Prosegui con il testo.',
  artifactFailed: 'Non è stato possibile preparare l’artefatto dopo i tentativi disponibili. Prosegui con il testo.',
  preparingChart: 'Sto preparando il grafico interattivo…',
  preparingDiagram: 'Sto preparando il diagramma…',
  preparingLab: 'Sto preparando la simulazione…',
  checkedLab: 'Caricamento verificato. Il risultato della simulazione può contenere errori.',
  failedLab: 'Non è stato possibile visualizzare la simulazione. Puoi proseguire con la descrizione.',
} as const;

/** The note of an interactive chart: what its checks proved, the deterministic sample, never correctness. */
export function interactiveChartNote(sampledStates: number): string {
  return `Supera il campione deterministico di ${sampledStates} stati: controllato che funzioni, non che sia corretto`;
}

/** The summary of a prediction block once the learner has chosen. */
export function predictionSummary(semanticSummary: string, chosen: string | undefined, result: string): string {
  return `${semanticSummary} Hai scelto: ${chosen}. Risultato: ${result}`;
}

const resumptionDate = new Intl.DateTimeFormat('it-IT', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' });

/** The separator of a resumed session in the conversation. */
export function resumptionLabel(suspendedAt: Date): string {
  return `Ripresa · in pausa dal ${resumptionDate.format(suspendedAt)}`;
}

/** «2 gennaio 2026»: the day the copy shown was downloaded. */
export function dataDate(date: Date): string {
  return new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(date);
}

/** The label of the downloaded data of a chart. */
export function dataSourceLabel(retrievedAt: Date): string {
  return `Dati del ${dataDate(retrievedAt)} · Fonte`;
}

/** The label of an evaluated exercise, by outcome. */
export const OUTCOME_LABELS: Readonly<Record<string, string>> = { pass: 'Corretta', partial: 'In parte', fail: 'Errata' };
export const afterClarificationNote = 'Dopo un chiarimento: vale come pratica, non come prova';
export const dontKnowLabel = 'Non risposta: hai scelto «Non lo so»';
/** The instruction of a multiple choice item with more than one correct option (also a literal of its contract schema). */
export const MULTIPLE_ANSWERS_INSTRUCTION = 'Seleziona tutte le risposte corrette';

/** Results and refusals of the repository tools (`list_files`, `read_file`, `search_code`, references of an action). */
export const REPOSITORY_TOOL_TEXTS = {
  fileNotFound: 'File non trovato',
  repositoryUnavailable: 'Repository non disponibile',
  rangeOutsideFile: 'Intervallo fuori dal file',
  invalidRegex: 'Espressione regolare non valida',
  copyUnavailable: 'Copia del repository non disponibile. Correggi i riferimenti prima di rispondere.',
} as const;

/** A file or folder the import excluded, with its reason. */
export function excludedMark(reason: string): string {
  return `[escluso: ${reason}]`;
}

/** An alias of the copy in a listing: its path and where it points. */
export function aliasEntry(path: string, targetPath: string): string {
  return `${path} → ${targetPath}`;
}

/** The refusal of a reference that does not resolve on the copy. */
export function invalidReference(path: string, status: string, excludedReason: string | undefined): string {
  return `Riferimento ${path} non valido: ${status}${excludedReason !== undefined ? ` ${excludedMark(excludedReason)}` : ''}. Correggilo prima di rispondere.`;
}

/** The refusal of a reference to a file that the copy no longer has. */
export function unavailableFile(path: string): string {
  return `File ${path} non disponibile. Correggi il riferimento.`;
}

/** Results and refusals of the history tools (`list_sessions`, `search_history`, `read_history`). */
export const HISTORY_TOOL_TEXTS = {
  unavailableSession: 'Sessione non disponibile.',
  invalidScope: 'Ambito non valido: usa «project», «all» o l’ID di un progetto.',
  unavailableProject: 'Progetto non disponibile.',
  dontKnow: 'Non lo so',
} as const;

export function invalidDate(value: string): string {
  return `Data non valida: ${value}.`;
}

/** Placeholder of a source another project holds: its content never leaves that project, only where it is (its node, or its preparation, which has none). */
export function foreignSource(project: string, nodeId: string | null, kind: string): string {
  return `[fonte del progetto «${project}» (${nodeId === null ? 'preparazione' : `nodo ${nodeId}`}): ${kind}]`;
}

/** Placeholder of an attachment another project holds. */
export function foreignAttachment(project: string, nodeId: string | null): string {
  return foreignSource(project, nodeId, 'allegato');
}

/** What a read of another project was, as its placeholder names it: an attachment, the repository, or nothing to name. */
export function sourceKind(source: string): 'repository' | 'allegato' | null {
  return source.startsWith('repository:allegati/') ? 'allegato' : source.startsWith('repository:') ? 'repository' : null;
}

/** An attachment of the project read that is still active, by name (an archived or deleted one has its own placeholder). */
export function attachmentMention(name: string): string {
  return `[allegato: ${name}]`;
}
