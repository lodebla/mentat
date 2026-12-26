import { isTutorTopic, RephraseTutorEntryRequestSchema, type Conversation, type RephraseChoice } from '@mentat/contract';

export interface RephraseCommand { readonly token: string; readonly choice: RephraseChoice; readonly label: string }
export type TutorCommand = RephraseCommand
  | { readonly token: 'teachback' | 'feynman'; readonly choice: 'teachback'; readonly label: string }
  | { readonly token: 'socratic'; readonly choice: 'socratic'; readonly label: string }
  | { readonly token: 'verify'; readonly choice: 'verify'; readonly label: string };

const BY_CHOICE = {
  shorter: { token: 'shorter', label: 'più breve' },
  example: { token: 'example', label: 'con un esempio' },
  diagram: { token: 'diagram', label: 'con un diagramma' },
  detailed: { token: 'detail', label: 'più dettagliata' },
} as const satisfies Record<RephraseChoice, Omit<RephraseCommand, 'choice'>>;

export const REPHRASE_COMMANDS: readonly RephraseCommand[] = (Object.keys(BY_CHOICE) as RephraseChoice[]).map((choice) => ({ choice, ...BY_CHOICE[choice] }));
const TUTOR_COMMANDS: readonly TutorCommand[] = [
  ...REPHRASE_COMMANDS,
  { token: 'teachback', choice: 'teachback', label: 'spiega tu' },
  { token: 'feynman', choice: 'teachback', label: 'difendi una scelta' },
  { token: 'verify', choice: 'verify', label: 'verifica un concetto' },
  { token: 'socratic', choice: 'socratic', label: 'guida passo passo' },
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
const SINGLE_LINE_ARGUMENT = /^\/(?:verify|socratic|example)([\s\p{Cc}][\s\S]*)$/u;
const LINE_OR_CONTROL = /[\p{Cc}\p{Zl}\p{Zp}]/u;

export function parseDraft(draft: string): ParsedDraft {
  if (!draft.startsWith('/')) return { kind: 'text' };
  const argument = SINGLE_LINE_ARGUMENT.exec(draft)?.[1];
  if (argument !== undefined && (!argument.startsWith(' ') || LINE_OR_CONTROL.test(argument))) return { kind: 'invalid_topic', length: argument.trim().length };
  const match = SHAPE.exec(draft);
  if (!match) {
    const choice = /^\/feynman\s(.*)$/su.exec(draft);
    return choice ? { kind: 'invalid_choice', length: choice[1]!.length } : { kind: 'text' };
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

type Entry = Pick<Conversation['entries'][number], 'entryId' | 'seq' | 'author' | 'interrupted' | 'text'>;
export type CommandTarget = { readonly kind: 'ready'; readonly entry: Entry } | { readonly kind: 'teachback' | 'verify' | 'socratic' } | { readonly kind: 'unavailable'; readonly reason: string };

export function commandTarget({ entries, sectionStart, study, responding, exerciseInFlight }: { entries: readonly Entry[]; sectionStart: number; study: boolean; responding: boolean; exerciseInFlight: boolean }): CommandTarget {
  if (!study) return { kind: 'unavailable', reason: 'Riformula si usa solo nello studio di un nodo.' };
  if (exerciseInFlight) return { kind: 'unavailable', reason: 'Il Tutor sta preparando un esercizio. Potrai chiedere una riformulazione dopo la prova.' };
  if (responding) return { kind: 'unavailable', reason: 'Il Tutor sta rispondendo: potrai chiedere una riformulazione quando ha finito.' };
  const entry = entries.findLast((candidate) => candidate.seq > sectionStart && candidate.author === 'tutor' && !candidate.interrupted);
  return entry ? { kind: 'ready', entry } : { kind: 'unavailable', reason: 'In questo nodo non c’è ancora una risposta completa del Tutor da riformulare.' };
}
