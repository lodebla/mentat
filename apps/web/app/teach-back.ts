import { Value } from '@sinclair/typebox/value';
import { isTutorTopic, SendTutorMessageRequestSchema, SOCRATIC_NODE_MESSAGE, type NotebookPassage, type SendTutorMessageRequest, type TeachBackChoice, type TeachBackRequest } from '@mentat/contract';

const fields = SendTutorMessageRequestSchema.properties;
export type Submission = Pick<SendTutorMessageRequest, 'commandId' | 'sessionId' | 'expectedActivationVersion' | 'text'> & { teachBack: TeachBackRequest };
export type Section = Pick<Submission, 'sessionId' | 'expectedActivationVersion'> & { conceptId: string };
export type Anchor = Section & { afterTurnId: string };
export type Explanation = TeachBackChoice & { text: string; choice?: string; reference?: NotebookPassage };
type Defense = { choice: string; question: string };
type Refusal = 'passage' | 'exercise';
export type GuidePoint = { title: string } & (
  | { question: { entryId: string; text: string; options?: readonly string[] }; topic?: never }
  | { topic?: string; question?: never }
);
export type TeachBackState =
  | { phase: 'closed' }
  | { phase: 'guiding'; anchor: Anchor; point: GuidePoint }
  | { phase: 'editing'; anchor: Anchor; draft: Explanation; feedback?: string; defense?: Defense }
  | { phase: 'sending' | 'uncertain'; request: Submission; hidden?: true }
  | { phase: 'refused'; request: Submission; hidden?: true; reason?: Refusal };
type Event =
  | { type: 'guide'; anchor: Anchor; point: GuidePoint }
  | { type: 'open'; anchor: Anchor; seed?: Partial<Explanation>; feedback?: string; defense?: Defense }
  | { type: 'edit'; patch: Partial<Omit<Explanation, 'reference'>> }
  | { type: 'send'; anchor: Anchor | null; commandId: string }
  | { type: 'uncertain' | 'accepted'; commandId: string }
  | { type: 'refused'; commandId: string; reason?: Refusal }
  | { type: 'close' | 'discard' | 'show' | 'reset' };

export const explanationLimit = fields.text.maxLength!;
export const topicLimit = fields.teachBack.anyOf[0].properties.topic.maxLength!;
export function validTopic(topic = '') {
  return !topic.trim() || isTutorTopic(topic.trim());
}

const closed: TeachBackState = { phase: 'closed' };
function sameSection(request: Submission, section: Section) {
  return request.sessionId === section.sessionId && request.expectedActivationVersion === section.expectedActivationVersion
    && request.teachBack.conceptId === section.conceptId;
}

export function recoverTeachBack(raw: string | null, section: Section): TeachBackState {
  if (!raw) return closed;
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return closed; }
  const refusal = value && typeof value === 'object' && 'refused' in value ? value : null;
  if (refusal) value = refusal.refused;
  if (!Value.Check(SendTutorMessageRequestSchema, value) || !value.teachBack || value.replyToEntryId || value.passage || value.explainAgain || value.attachments) return closed;
  const request = { ...value, teachBack: value.teachBack };
  if (request.sessionId !== section.sessionId) return closed;
  if (request.teachBack.strategy === 'socratic' && !sameSection(request, section)) return closed;
  if (refusal) {
    const reason = 'reason' in refusal ? refusal.reason : undefined;
    return { phase: 'refused', request, hidden: true, reason: reason === 'passage' || reason === 'exercise' ? reason : undefined };
  }
  // A different node may display the original text for copying, never retry it (canSubmit).
  return { phase: 'uncertain', request, hidden: true };
}

export function currentDraft(original: Anchor, current: Anchor | null) {
  return current !== null && original.sessionId === current.sessionId && original.conceptId === current.conceptId
    && original.expectedActivationVersion === current.expectedActivationVersion && original.afterTurnId === current.afterTurnId;
}

export function canSubmit(state: TeachBackState, anchor: Anchor | null) {
  if (!anchor) return false;
  if (state.phase === 'guiding') return currentDraft(state.anchor, anchor);
  if (state.phase !== 'editing') return state.phase === 'uncertain' && !state.hidden && sameSection(state.request, anchor);
  if (!currentDraft(state.anchor, anchor)) return false;
  if (state.defense) return Value.Check(fields.text, state.draft.text);
  if (state.draft.strategy === 'critico') return !state.draft.reference && isTutorTopic(state.draft.choice?.trim() ?? '');
  return Value.Check(fields.text, state.draft.text) && validTopic(state.draft.topic);
}

export function transition(state: TeachBackState, event: Event): TeachBackState {
  switch (event.type) {
    case 'reset': return closed;
    case 'guide': return state.phase === 'closed' ? { phase: 'guiding', anchor: event.anchor, point: event.point } : state;
    case 'open': return state.phase === 'closed' ? { phase: 'editing', anchor: event.anchor,
      draft: event.defense ? { text: '', strategy: 'critico' } : { text: '', ...event.seed }, feedback: event.feedback, defense: event.defense } : state;
    case 'edit': return state.phase === 'editing' ? {
      ...state, draft: { ...state.draft, ...event.patch },
      feedback: 'topic' in event.patch || 'strategy' in event.patch ? undefined : state.feedback,
    } : state;
    case 'close': return state.phase === 'uncertain' || state.phase === 'sending' ? { ...state, hidden: true } : closed;
    case 'discard': return state.phase === 'uncertain' ? closed : state;
    case 'show': return state.phase === 'uncertain' || state.phase === 'refused' ? { ...state, hidden: undefined } : state;
    case 'send': {
      if (!canSubmit(state, event.anchor)) return state;
      if (state.phase === 'uncertain') return { phase: 'sending', request: state.request };
      if (state.phase !== 'editing' && state.phase !== 'guiding') return state;
      const { sessionId, expectedActivationVersion, conceptId, afterTurnId } = state.anchor;
      const request = { commandId: event.commandId, sessionId, expectedActivationVersion };
      if (state.phase === 'guiding') {
        const { question, topic } = state.point;
        return { phase: 'sending', request: { ...request,
          text: question ? 'Spiegami la domanda selezionata.' : topic ?? SOCRATIC_NODE_MESSAGE,
          teachBack: { conceptId, afterTurnId, strategy: 'socratic',
            point: question ? { questionEntryId: question.entryId } : topic === undefined ? 'node' : 'topic' } } };
      }
      const { text, strategy, reference } = state.draft;
      if (state.defense || strategy === 'critico') {
        return { phase: 'sending', request: { ...request, text: state.defense ? text : state.draft.choice!.trim(),
          teachBack: { conceptId, afterTurnId, strategy: 'critico', critic: state.defense ? 'answer' : 'choice' } } };
      }
      const topic = state.draft.topic?.trim();
      return { phase: 'sending', request: { ...request, text,
        teachBack: { conceptId, afterTurnId, ...(topic ? { topic } : {}), ...(strategy ? { strategy } : {}), ...(reference ? { reference } : {}) } } };
    }
    default:
      if (state.phase !== 'sending' || state.request.commandId !== event.commandId) return state;
      if (event.type === 'refused') return { ...state, phase: 'refused', reason: event.reason };
      return event.type === 'accepted' ? closed : { ...state, phase: 'uncertain' };
  }
}
