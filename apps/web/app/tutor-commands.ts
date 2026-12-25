import { Value } from '@sinclair/typebox/value';
import { RephraseTutorEntryRequestSchema, type Conversation, type RephraseChoice } from '@mentat/contract';

export interface RephraseCommand { readonly token: string; readonly choice: RephraseChoice; readonly label: string }
export type TutorCommand = RephraseCommand | { readonly token: 'teachback'; readonly choice: 'teachback'; readonly label: string };

const BY_CHOICE = {
  shorter: { token: 'shorter', label: 'più breve' },
  example: { token: 'example', label: 'con un esempio' },
  diagram: { token: 'diagram', label: 'con un diagramma' },
  detailed: { token: 'detail', label: 'più dettagliata' },
} as const satisfies Record<RephraseChoice, Omit<RephraseCommand, 'choice'>>;

export const REPHRASE_COMMANDS: readonly RephraseCommand[] = (Object.keys(BY_CHOICE) as RephraseChoice[]).map((choice) => ({ choice, ...BY_CHOICE[choice] }));
const TUTOR_COMMANDS: readonly TutorCommand[] = [...REPHRASE_COMMANDS, { token: 'teachback', choice: 'teachback', label: 'spiega tu' }];

const TOPIC = RephraseTutorEntryRequestSchema.properties.topic;
export const TOPIC_MAX_LENGTH = TOPIC.maxLength!;

export type ParsedDraft =
  | { readonly kind: 'text' }
  | { readonly kind: 'menu'; readonly commands: readonly TutorCommand[] }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'invalid_topic'; readonly length: number }
  | { readonly kind: 'command'; readonly command: TutorCommand; readonly topic?: string };

const SHAPE = /^\/([A-Za-z]*)(?: (.*))?$/;

export function parseDraft(draft: string): ParsedDraft {
  if (!draft.startsWith('/')) return { kind: 'text' };
  const match = SHAPE.exec(draft);
  if (!match) return { kind: 'text' };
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
  const length = topic.length;
  return Value.Check(TOPIC, topic) ? { kind: 'command', command, topic } : { kind: 'invalid_topic', length };
}

export function commandDraft(command: TutorCommand): string {
  return `/${command.token} `;
}

export function cancelledDraft(draft: string): string {
  if (parseDraft(draft).kind === 'text') return draft;
  const space = draft.indexOf(' ');
  return space < 0 ? '' : literalTopic(draft.slice(space + 1).trim());
}

export function literalTopic(topic: string): string {
  return parseDraft(topic).kind === 'text' ? topic : ` ${topic}`;
}

type Entry = Pick<Conversation['entries'][number], 'entryId' | 'seq' | 'author' | 'interrupted' | 'text'>;
export type CommandTarget = { readonly kind: 'ready'; readonly entry: Entry } | { readonly kind: 'teachback' } | { readonly kind: 'unavailable'; readonly reason: string };

export function commandTarget({ entries, sectionStart, study, responding, exerciseInFlight }: { entries: readonly Entry[]; sectionStart: number; study: boolean; responding: boolean; exerciseInFlight: boolean }): CommandTarget {
  if (!study) return { kind: 'unavailable', reason: 'Riformula si usa solo nello studio di un nodo.' };
  if (exerciseInFlight) return { kind: 'unavailable', reason: 'Il Tutor sta preparando un esercizio. Potrai chiedere una riformulazione dopo la prova.' };
  if (responding) return { kind: 'unavailable', reason: 'Il Tutor sta rispondendo: potrai chiedere una riformulazione quando ha finito.' };
  const entry = entries.findLast((candidate) => candidate.seq > sectionStart && candidate.author === 'tutor' && !candidate.interrupted);
  return entry ? { kind: 'ready', entry } : { kind: 'unavailable', reason: 'In questo nodo non c’è ancora una risposta completa del Tutor da riformulare.' };
}
