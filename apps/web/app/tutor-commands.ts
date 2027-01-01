import { isTutorTopic, RephraseTutorEntryRequestSchema, type Conversation, type ExampleView, type RephraseChoice } from '@mentat/contract';

export interface RephraseCommand { readonly token: string; readonly choice: RephraseChoice; readonly label: string }
export type TutorCommand = RephraseCommand
  | { readonly token: 'teachback' | 'feynman'; readonly choice: 'teachback'; readonly label: string }
  | { readonly token: 'socratic'; readonly choice: 'socratic'; readonly label: string }
  | { readonly token: 'practice'; readonly choice: 'practice'; readonly label: string }
  | { readonly token: 'recall'; readonly choice: 'recall'; readonly label: string }
  | { readonly token: 'project'; readonly choice: 'project'; readonly label: string }
  | { readonly token: 'verify'; readonly choice: 'verify'; readonly label: string };

const BY_CHOICE = {
  shorter: { token: 'shorter', label: 'più breve' },
  example: { token: 'example', label: 'con un esempio' },
  diagram: { token: 'diagram', label: 'con un diagramma' },
  detailed: { token: 'detail', label: 'più dettagliata' },
  simplify: { token: 'simplify', label: 'più semplice' },
  code: { token: 'code', label: 'mostrami il codice' },
} as const satisfies Record<Exclude<RephraseChoice, Isolated>, Omit<RephraseCommand, 'choice'>>;

export const REPHRASE_COMMANDS: readonly RephraseCommand[] = (Object.keys(BY_CHOICE) as (keyof typeof BY_CHOICE)[]).map((choice) => ({ choice, ...BY_CHOICE[choice] }));

/**
 * Studies kept apart from the ordinary chat (H06): the request and its answer never become the rephrase target, the question
 * waiting for an answer or the last message, and they are not «Riformula» forms.
 */
export type Isolated = 'contrast' | 'challenge';
export type Study = 'example' | 'simplify' | Isolated;
type Unavailable = Record<'study' | 'exercise' | 'responding' | 'empty' | 'foreign', string>;

export const ISOLATED = {
  contrast: {
    command: { token: 'contrast', choice: 'contrast', label: 'confronta due casi' },
    title: 'Confronto fra casi', request: 'il confronto fra casi', from: 'Confronto a partire da',
    hint: 'Vedi due casi simili e prevedi dove vale l’ipotesi. Nessun voto.',
    unavailable: {
      study: 'Il confronto fra casi si usa solo nello studio di un nodo.',
      exercise: 'Il Tutor sta preparando un esercizio. Potrai chiedere un confronto dopo la prova.',
      responding: 'Il Tutor sta rispondendo: potrai chiedere un confronto quando ha finito.',
      empty: 'In questo nodo non c’è ancora una risposta completa del Tutor da cui partire per il confronto.',
      foreign: 'La domanda riprende un altro nodo. Apri quel nodo per confrontare i casi.',
    },
  },
  challenge: {
    command: { token: 'challenge', choice: 'challenge', label: 'risolvi un caso nuovo' },
    title: 'Sfida senza voto', request: 'la sfida senza voto', from: 'Sfida a partire da',
    hint: 'Decidi cosa fare in un caso nuovo. Puoi vedere una soluzione quando vuoi.',
    unavailable: {
      study: 'La sfida si usa solo nello studio di un nodo.',
      exercise: 'Il Tutor sta preparando un esercizio. Potrai chiedere una sfida dopo la prova.',
      responding: 'Il Tutor sta rispondendo: potrai chiedere una sfida quando ha finito.',
      empty: 'In questo nodo non c’è ancora una risposta completa del Tutor da cui partire per la sfida.',
      foreign: 'La domanda riprende un altro nodo. Apri quel nodo per affrontare la sfida.',
    },
  },
} as const satisfies Record<Isolated, { command: RephraseCommand & { choice: Isolated }; title: string; request: string; from: string; hint: string; unavailable: Unavailable }>;

/** The study each example phase belongs to, and how far it went: stage 2 once every solution is shown. */
export const EXAMPLE_PHASES = {
  completion: { study: 'example', stage: 0 },
  practice: { study: 'example', stage: 1 },
  review: { study: 'example', stage: 2 },
  contrast: { study: 'contrast', stage: 0 },
  compared: { study: 'contrast', stage: 2 },
  challenge: { study: 'challenge', stage: 0 },
  resolved: { study: 'challenge', stage: 2 },
} as const satisfies Record<ExampleView['phase'], { study: Study; stage: 0 | 1 | 2 }>;

/** What the learner asks for, in «Concludi la prova prima di chiedere …». */
export const STUDY_REQUEST = { example: 'un esempio', contrast: 'un confronto', challenge: 'una sfida', simplify: 'una spiegazione più semplice' } as const satisfies Record<Study, string>;

export function isIsolated(choice: string | null | undefined): choice is Isolated {
  return choice != null && Object.hasOwn(ISOLATED, choice);
}

export function studyOf(choice: TutorCommand['choice']): Study | null {
  return Object.hasOwn(STUDY_REQUEST, choice) ? choice as Study : null;
}

export function rephraseCommand(choice: RephraseChoice): RephraseCommand {
  return isIsolated(choice) ? ISOLATED[choice].command : REPHRASE_COMMANDS.find((command) => command.choice === choice)!;
}

const TUTOR_COMMANDS: readonly TutorCommand[] = [
  ...REPHRASE_COMMANDS,
  ISOLATED.contrast.command,
  ISOLATED.challenge.command,
  { token: 'teachback', choice: 'teachback', label: 'spiega tu' },
  { token: 'feynman', choice: 'teachback', label: 'difendi una scelta' },
  { token: 'verify', choice: 'verify', label: 'verifica un concetto' },
  { token: 'socratic', choice: 'socratic', label: 'guida passo passo' },
  { token: 'recall', choice: 'recall', label: 'richiama a memoria' },
  { token: 'practice', choice: 'practice', label: 'esercitati su un obiettivo' },
  { token: 'project', choice: 'project', label: 'prepara un compito finale' },
];

const TOPIC = RephraseTutorEntryRequestSchema.properties.topic;
export const TOPIC_MAX_LENGTH = TOPIC.maxLength!;

export type ParsedDraft =
  | { readonly kind: 'text' }
  | { readonly kind: 'menu'; readonly commands: readonly TutorCommand[] }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'invalid_topic'; readonly length: number }
  | { readonly kind: 'invalid_choice'; readonly length: number }
  | { readonly kind: 'command'; readonly command: TutorCommand; readonly topic?: string };

const SHAPE = /^\/([A-Za-z]*)(?: (.*))?$/;
const SINGLE_LINE_ARGUMENT = /^\/(?:verify|recall|socratic|example|contrast|challenge|practice|project|simplify)([\s\p{Cc}][\s\S]*)$/u;
const LINE_OR_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** Includes malformed topics, but not quotes or literal paths like /verify/appunti. */
export function isVerificationDraft(draft: string): boolean {
  return /^\/verify(?:$|[\s\p{Cc}])/u.test(draft);
}

export function parseDraft(draft: string): ParsedDraft {
  if (!draft.startsWith('/')) return { kind: 'text' };
  const argument = SINGLE_LINE_ARGUMENT.exec(draft)?.[1];
  if (argument !== undefined && (!argument.startsWith(' ') || LINE_OR_CONTROL.test(argument))) return { kind: 'invalid_topic', length: argument.trim().length };
  const match = SHAPE.exec(draft);
  if (!match) {
    const prepared = /^\/(feynman|teachback)\s(.*)$/su.exec(draft);
    if (!prepared) return { kind: 'text' };
    return { kind: prepared[1] === 'feynman' ? 'invalid_choice' : 'invalid_topic', length: prepared[2]!.length };
  }
  const [, token = '', rest] = match;
  const command = TUTOR_COMMANDS.find((candidate) => candidate.token === token);
  if (rest === undefined) {
    if (command) return { kind: 'command', command };
    const commands = TUTOR_COMMANDS.filter((candidate) => candidate.token.startsWith(token));
    return commands.length ? { kind: 'menu', commands } : { kind: 'unknown' };
  }
  if (token === '') return { kind: 'text' };
  if (!command) return { kind: 'unknown' };
  const topic = rest.trim();
  if (topic === '') return { kind: 'command', command };
  if (isTutorTopic(topic)) return { kind: 'command', command, topic };
  return { kind: command.token === 'feynman' ? 'invalid_choice' : 'invalid_topic', length: topic.length };
}

export function commandDraft(command: TutorCommand): string {
  return `/${command.token} `;
}

export function cancelledDraft(draft: string): string {
  if (parseDraft(draft).kind === 'text') return draft;
  const space = draft.search(/[\s\p{Cc}]/u);
  return space < 0 ? '' : literalTopic(draft.slice(space + 1).trim());
}

export function literalTopic(topic: string): string {
  return parseDraft(topic).kind === 'text' ? topic : ` ${topic}`;
}

type Entry = Pick<Conversation['entries'][number], 'entryId' | 'seq' | 'author' | 'interrupted' | 'text' | 'nodeId' | 'questionNodeId' | 'choice' | 'example' | 'simplified'>;
export type CommandTarget = { readonly kind: 'ready'; readonly entry: Entry } | { readonly kind: 'teachback' | 'verify' | 'recall' | 'socratic' | 'practice' | 'project' } | { readonly kind: 'unavailable'; readonly reason: string };

const REPHRASE_UNAVAILABLE = {
  study: 'Riformula si usa solo nello studio di un nodo.',
  exercise: 'Il Tutor sta preparando un esercizio. Potrai chiedere una riformulazione dopo la prova.',
  responding: 'Il Tutor sta rispondendo: potrai chiedere una riformulazione quando ha finito.',
  empty: 'In questo nodo non c’è ancora una risposta completa del Tutor da riformulare.',
} as const;

/** The isolated study a request or an answer belongs to, from the learner's choice or from the example phase. */
export function isolatedOf(entry: Pick<Entry, 'choice' | 'example'>): Isolated | null {
  if (isIsolated(entry.choice)) return entry.choice;
  const study = entry.example && EXAMPLE_PHASES[entry.example.phase].study;
  return isIsolated(study) ? study : null;
}

/** An isolated study whose solution was not opened: neither help already received nor the learner's own work. */
export function unrevealedStudy(entry: Pick<Entry, 'choice' | 'example'>): boolean {
  return isolatedOf(entry) !== null && (!entry.example || EXAMPLE_PHASES[entry.example.phase].stage === 0);
}

export function studyEntry(entry: Entry): boolean {
  return !entry.simplified && entry.choice !== 'simplify' && !isolatedOf(entry);
}
export function canRephrase(entry: Entry): boolean {
  return entry.author === 'tutor' && !entry.interrupted && studyEntry(entry);
}

export function foreignQuestion(entry: Entry): boolean {
  return !!entry.questionNodeId && entry.questionNodeId !== entry.nodeId;
}

export function commandTarget({ entries, sectionStart, study, responding, exerciseInFlight, studyCommand }: { entries: readonly Entry[]; sectionStart: number; study: boolean; responding: boolean; exerciseInFlight: boolean; studyCommand?: Study | null }): CommandTarget {
  const reasons = isIsolated(studyCommand) ? ISOLATED[studyCommand].unavailable : REPHRASE_UNAVAILABLE;
  if (!study) return { kind: 'unavailable', reason: reasons.study };
  if (exerciseInFlight) return { kind: 'unavailable', reason: reasons.exercise };
  if (responding) return { kind: 'unavailable', reason: reasons.responding };
  const entry = entries.findLast((candidate) => candidate.seq > sectionStart && canRephrase(candidate));
  if (entry && foreignQuestion(entry)) {
    if (isIsolated(studyCommand)) return { kind: 'unavailable', reason: ISOLATED[studyCommand].unavailable.foreign };
    if (studyCommand === 'simplify') return { kind: 'unavailable', reason: 'Apri l’altro nodo per semplificare questa domanda.' };
  }
  return entry ? { kind: 'ready', entry } : { kind: 'unavailable', reason: reasons.empty };
}
