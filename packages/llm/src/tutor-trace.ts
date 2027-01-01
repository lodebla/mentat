import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { TutorPluginCall, TutorTraceStep } from '@mentat/contract';
import { redactSecrets } from '@mentat/engine';
import { isSpiegaMove } from './teach-back';

/** A step of the turn trace as the Tutor loop saves it on the invocation (I21). */
export type TutorTraceRecord = Pick<TutorTraceStep, 'kind' | 'tool' | 'reason' | 'text'>;

/** The refusals of the model's arguments: the call was malformed, named another node, cited code that is not there, or a node it cannot open. The others are blocks of the turn's rules. */
const ARGUMENT_REFUSALS: Readonly<Record<string, true>> = { invalid_arguments: true, invalid_plugin_output: true, wrong_concept: true, invalid_code_reference: true, node_not_available: true };

/**
 * How the trace keeps each field of the tools' arguments (I21). The trace is a technical log, which never copies texts of answers or code
 * of the repository: it is structural. `keep` are names, ids, enums, paths and line ranges; every free text (`text`), the learner's words
 * (`learner`), solutions (`solution`) and criteria (`criterion`) become `{ redacted, length }`. `verdict` (TUTOR12, `previousAnswer`) keeps
 * only one of its two values: anything else the model wrote there, as the learner's answer itself, is redacted as the learner's words. A
 * field not listed counts as free text; the test of this module fails when a tool schema has a string field that is not listed.
 */
export const TRACE_FIELDS: Readonly<Record<string, 'keep' | 'verdict' | 'text' | 'learner' | 'solution' | 'criterion'>> = {
  conceptId: 'keep', knowledgeTarget: 'keep', type: 'keep', kind: 'keep', reason: 'keep', scope: 'keep', path: 'keep', from: 'keep', to: 'keep',
  artifactId: 'keep', sessionId: 'keep', targetIds: 'keep', previousAnswer: 'verdict',
  intent: 'text', message: 'text', goal: 'text', options: 'text', text: 'text', alternatives: 'text', cells: 'text', question: 'text',
  pattern: 'text', query: 'text', language: 'text',
  objective: 'text', entry: 'text', content: 'text', task: 'text', hint: 'text', name: 'text', source: 'criterion',
  quote: 'learner', learnerRequest: 'learner', alreadyKnown: 'learner',
  comparison: 'learner', reference: 'learner', example: 'solution', consequence: 'solution', unit: 'solution',
  variable: 'text', given: 'text', step: 'solution', result: 'solution',
  situation: 'text', claim: 'text', caseA: 'text', caseB: 'text', counterexample: 'solution', rule: 'solution',
  prerequisites: 'criterion', facts: 'text', decision: 'text', connection: 'solution', limit: 'solution',
  left: 'solution', right: 'solution', operation: 'solution', relation: 'solution',
  errorCheck: 'learner', outsideCorrections: 'learner', criterionId: 'criterion', basis: 'learner',
  criteria: 'criterion', rubric: 'criterion',
  solution: 'solution', referenceAnswer: 'solution', acceptedAnswers: 'solution', correct: 'solution', correctOptionId: 'solution', distractorRationale: 'solution',
};

/** At most this many characters per saved step, and this many steps per invocation: the trace stays a bounded technical log. */
export const TRACE_STEP_MAX_CHARACTERS = 4000;
export const TRACE_MAX_STEPS = 64;

function presentationTrace(entry: unknown, teachBack: boolean) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { redacted: 'learner', length: JSON.stringify(entry ?? null).length };
  const withReferences = !teachBack && !('kind' in entry) && 'message' in entry && typeof entry.message === 'string';
  const fields = Object.entries(entry);
  const visible = teachBack ? fields.filter(([name]) => name === 'result' || Object.hasOwn(TRACE_FIELDS, name)) : fields;
  return Object.fromEntries(visible.map(([name, value]) => {
    if (name === 'kind' && isSpiegaMove(value)) return [name, value];
    if (withReferences && (name === 'codeRefs' || name === 'artifacts')) return [name, structuralArguments(value, name)];
    const field = TRACE_FIELDS[name];
    const redacted = name === 'kind' || field === 'learner' ? 'learner' : field === 'solution' ? 'solution' : 'text';
    const length = name === 'message' && typeof value === 'string' ? value.length : JSON.stringify(value ?? null).length;
    return [name, { redacted, length }];
  }));
}

// A rejected call may invent a role, ids, nested file references or even field names. Trust only the turn's own scope.
function teachBackArguments(args: unknown, conceptId: string) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return structuralArguments(args);
  return {
    ...('conceptId' in args && args.conceptId === conceptId ? { conceptId } : {}),
    ...('presentation' in args ? { presentation: presentationTrace(args.presentation, true) } : {}),
  };
}

/** The arguments as the trace keeps them: structure, ids and sizes, never a text. */
export function structuralArguments(value: unknown, key: string | null = null): unknown {
  // Arguments that are not an object at the root (sent encoded twice, a bare string): free text, never kept.
  if (key === null && (!value || typeof value !== 'object' || Array.isArray(value))) return { redacted: 'text', length: JSON.stringify(value ?? null).length };
  const field = key === null ? 'keep' : TRACE_FIELDS[key] ?? 'text';
  if (field === 'verdict' && (value === 'correct' || value === 'incorrect')) return value;
  if (field === 'learner' || field === 'solution' || field === 'criterion' || field === 'verdict') return { redacted: field === 'verdict' ? 'learner' : field, length: JSON.stringify(value ?? null).length };
  if (Array.isArray(value)) return value.map((entry) => structuralArguments(entry, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, entry]) => {
    if (name === 'presentation') return [name, presentationTrace(entry, 'intent' in value && value.intent === 'allievo')];
    return [name, structuralArguments(entry, name)];
  }));
  if (typeof value === 'string') return field === 'keep' ? redactSecrets(value) : { redacted: 'text', length: value.length };
  if (typeof value === 'number' && field !== 'keep') return { redacted: 'text', length: String(value).length };
  return value;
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
export function describeTutorPrompt(input: { modelConfigId: string; mode: string; internalReads: number; context: unknown }): string {
  const sections = input.context && typeof input.context === 'object' ? Object.entries(input.context) : [];
  return [
    `Istruzioni di sistema del Tutor della configurazione ${input.modelConfigId}; modalità ${input.mode}, letture interne ${input.internalReads}.`,
    `Contesto inviato fra i delimitatori dei dati non attendibili (solo la forma): ${sections.map(([name, value]) => `${name} (${shape(value)})`).join('; ') || 'vuoto'}.`,
  ].join('\n');
}

/**
 * The steps of one Tutor invocation as they are saved: the prompt outline (first invocation of a run), every tool the model called with
 * its structural arguments, the refusal of its arguments or the block of the code with its reason, the correction the loop sent back, and
 * the raw output reduced to its size and stop reason. Provider errors can quote previous tool inputs and results verbatim. The prose of the model is never saved: while
 * the invocation runs, the trace shows the stream the learner already sees, and nothing of it once it ends. `known` are the secrets of
 * the invocation (API key, endpoint).
 */
export function tutorTraceSteps(input: {
  message: AssistantMessage;
  prompt?: string;
  teachBackConceptId?: string;
  pluginStatus?: TutorPluginCall['status'];
  refusal?: { reason: string; corrected: boolean };
  known: readonly (string | null | undefined)[];
}): TutorTraceRecord[] {
  const bounded = (text: string) => {
    const redacted = redactSecrets(text, input.known);
    return redacted.length > TRACE_STEP_MAX_CHARACTERS ? `${redacted.slice(0, TRACE_STEP_MAX_CHARACTERS)}…[troncato]` : redacted;
  };
  const steps: TutorTraceRecord[] = [];
  if (input.prompt) steps.push({ kind: 'prompt', text: bounded(input.prompt) });
  const calls = input.message.content.filter((part) => part.type === 'toolCall');
  const toolName = (name: string) => (input.teachBackConceptId ? name !== 'explain'
    : input.refusal?.reason === 'unknown_tool' || !/^[a-z][a-z0-9_]{0,63}$/.test(name)) ? 'unknown' : name;
  for (const call of calls) {
    const tool = toolName(call.name);
    // Plugin authors choose the fields, including names such as `path` that have special meaning only for our own tools.
    const args = input.teachBackConceptId ? teachBackArguments(call.arguments, input.teachBackConceptId)
      : tool === 'unknown' || /^(tool|artifact|exercise)_/.test(call.name)
      ? { redacted: 'plugin', length: JSON.stringify(call.arguments)?.length ?? 0 }
      : structuralArguments(call.arguments);
    steps.push({ kind: 'tool_call', tool, ...(input.pluginStatus ? { reason: input.pluginStatus } : {}), text: bounded(JSON.stringify(args)) });
  }
  if (input.refusal) {
    const tool = calls[0] && toolName(calls[0].name);
    steps.push({ kind: ARGUMENT_REFUSALS[input.refusal.reason] ? 'rejected_arguments' : 'code_block', ...(tool ? { tool } : {}), reason: input.refusal.reason });
    if (input.refusal.corrected) steps.push({ kind: 'correction', reason: input.refusal.reason });
  }
  const length = input.message.content.reduce((total, part) => total + (part.type === 'text' ? part.text.length : part.type === 'toolCall' ? JSON.stringify(part.arguments ?? null).length : 0), 0);
  steps.push({ kind: 'raw_output', reason: input.message.stopReason, text: bounded(JSON.stringify({ length })) });
  return steps.slice(0, TRACE_MAX_STEPS);
}
