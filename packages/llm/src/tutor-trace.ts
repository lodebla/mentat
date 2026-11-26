import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { TutorTraceStep } from '@mentat/contract';
import { redactSecrets } from '@mentat/engine';

/** A step of the turn trace as the Tutor loop saves it on the invocation (I21). */
export type TutorTraceRecord = Pick<TutorTraceStep, 'kind' | 'tool' | 'reason' | 'text'>;

/** The refusals of the model's arguments: the call was malformed, named another node, or cited code that is not there. The others are blocks of the turn's rules. */
const ARGUMENT_REFUSALS: Readonly<Record<string, true>> = { invalid_arguments: true, wrong_concept: true, invalid_code_reference: true };

/** A quote of the learner's request inside the arguments stays in the product only: the trace says it was there. */
function withoutLearnerQuotes(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutLearnerQuotes);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, key === 'learnerRequest' ? '[richiesta del learner]' : withoutLearnerQuotes(entry)]));
}

function shape(value: unknown): string {
  if (Array.isArray(value)) return `${value.length} elementi`;
  if (typeof value === 'string') return `testo di ${value.length} caratteri`;
  if (value && typeof value === 'object') return `oggetto con ${Object.keys(value).join(', ') || 'nessuna chiave'}`;
  return typeof value;
}

/**
 * The prompt as the trace may show it: the system instructions of the configuration and the outline of the context the turn sent (its
 * sections and their size), never its contents. The context carries the conversation, reads of the repository, earlier answers and, after
 * an answer, its criteria: none of them belongs to a technical log.
 */
export function describeTutorPrompt(input: { modelConfigId: string; mode: string; consecutiveExplains: number; internalReads: number; context: unknown }): string {
  const sections = input.context && typeof input.context === 'object' ? Object.entries(input.context) : [];
  return [
    `Istruzioni di sistema del Tutor della configurazione ${input.modelConfigId}; modalità ${input.mode}, spiegazioni di fila ${input.consecutiveExplains}, letture interne ${input.internalReads}.`,
    `Contesto inviato fra i delimitatori dei dati non attendibili (solo la forma): ${sections.map(([name, value]) => `${name} (${shape(value)})`).join('; ') || 'vuoto'}.`,
  ].join('\n');
}

/**
 * The steps of one Tutor invocation, redacted before they are saved: the prompt (first invocation of a run), every tool the model called
 * with its arguments, the refusal of its arguments or the block of the code with its reason, the correction the loop sent back, and the
 * raw output (or the provider's error). `known` are the secrets of the invocation (API key, endpoint).
 */
export function tutorTraceSteps(input: {
  message: AssistantMessage;
  prompt?: string;
  refusal?: { reason: string; feedback: string; corrected: boolean };
  known: readonly (string | null | undefined)[];
}): TutorTraceRecord[] {
  const redact = (text: string) => redactSecrets(text, input.known);
  const steps: TutorTraceRecord[] = [];
  if (input.prompt) steps.push({ kind: 'prompt', text: redact(input.prompt) });
  const calls = input.message.content.filter((part) => part.type === 'toolCall');
  for (const call of calls) steps.push({ kind: 'tool_call', tool: call.name, text: redact(JSON.stringify(withoutLearnerQuotes(call.arguments))) });
  if (input.refusal) {
    const tool = calls[0]?.name;
    steps.push({ kind: ARGUMENT_REFUSALS[input.refusal.reason] ? 'rejected_arguments' : 'code_block', ...(tool ? { tool } : {}), reason: input.refusal.reason, text: redact(input.refusal.feedback) });
    if (input.refusal.corrected) steps.push({ kind: 'correction', reason: input.refusal.reason, text: redact(input.refusal.feedback) });
  }
  const output = input.message.content.flatMap((part): unknown[] => part.type === 'text' ? [{ type: 'text', text: part.text }]
    : part.type === 'toolCall' ? [{ type: 'toolCall', name: part.name, arguments: withoutLearnerQuotes(part.arguments) }] : []);
  steps.push({ kind: 'raw_output', reason: input.message.stopReason, text: redact(JSON.stringify(input.message.errorMessage ? { content: output, error: input.message.errorMessage } : { content: output })) });
  return steps;
}
