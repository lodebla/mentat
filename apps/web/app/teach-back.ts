import { Value } from '@sinclair/typebox/value';
import { SendTutorMessageRequestSchema, type SendTutorMessageRequest, type TeachBackChoice, type TeachBackRequest } from '@mentat/contract';

const fields = SendTutorMessageRequestSchema.properties;
export type Submission = Pick<SendTutorMessageRequest, 'commandId' | 'sessionId' | 'expectedActivationVersion' | 'text'> & { teachBack: TeachBackRequest };
export type Section = Pick<Submission, 'sessionId' | 'expectedActivationVersion'> & { conceptId: string };
export type Anchor = Section & { afterTurnId: string };
export type Explanation = TeachBackChoice & { text: string };
export type TeachBackState =
  | { phase: 'closed' }
  | { phase: 'editing'; anchor: Anchor; draft: Explanation; feedback?: string }
  | { phase: 'sending' | 'uncertain' | 'refused'; request: Submission; hidden?: true };
type Event =
  | { type: 'open'; anchor: Anchor; seed?: Partial<Explanation>; feedback?: string }
  | { type: 'edit'; patch: Partial<Explanation> }
  | { type: 'send'; anchor: Anchor | null; commandId: string }
  | { type: 'uncertain' | 'refused' | 'accepted'; commandId: string }
  | { type: 'close' | 'discard' | 'show' | 'reset' };

export const explanationLimit = fields.text.maxLength!;
const topicField = fields.teachBack.properties.topic;
export const topicLimit = topicField.maxLength!;
export function validTopic(topic = '') {
  return !topic.trim() || Value.Check(topicField, topic.trim());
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
  if (!Value.Check(SendTutorMessageRequestSchema, value) || !value.teachBack || value.replyToEntryId || value.passage || value.explainAgain || value.attachments) return closed;
  const request = { ...value, teachBack: value.teachBack };
  return sameSection(request, section) ? { phase: 'uncertain', request, hidden: true } : closed;
}

export function currentDraft(original: Anchor, current: Anchor | null) {
  return current !== null && original.sessionId === current.sessionId && original.conceptId === current.conceptId
    && original.expectedActivationVersion === current.expectedActivationVersion && original.afterTurnId === current.afterTurnId;
}

export function canSubmit(state: TeachBackState, anchor: Anchor | null) {
  if (!anchor) return false;
  if (state.phase !== 'editing') return state.phase === 'uncertain' && !state.hidden && sameSection(state.request, anchor);
  return currentDraft(state.anchor, anchor) && Value.Check(fields.text, state.draft.text) && validTopic(state.draft.topic);
}

export function transition(state: TeachBackState, event: Event): TeachBackState {
  switch (event.type) {
    case 'reset': return closed;
    case 'open': return state.phase === 'closed' ? { phase: 'editing', anchor: event.anchor, draft: { text: '', ...event.seed }, feedback: event.feedback } : state;
    case 'edit': return state.phase === 'editing' ? {
      ...state, draft: { ...state.draft, ...event.patch },
      feedback: 'topic' in event.patch || 'strategy' in event.patch ? undefined : state.feedback,
    } : state;
    case 'close': return state.phase === 'uncertain' || state.phase === 'sending' ? { ...state, hidden: true } : closed;
    case 'discard': return state.phase === 'uncertain' ? closed : state;
    case 'show': return state.phase === 'uncertain' || state.phase === 'refused' ? { phase: state.phase, request: state.request } : state;
    case 'send': {
      if (!canSubmit(state, event.anchor)) return state;
      if (state.phase === 'uncertain') return { phase: 'sending', request: state.request };
      if (state.phase !== 'editing') return state;
      const { sessionId, expectedActivationVersion, conceptId, afterTurnId } = state.anchor;
      const { text, strategy } = state.draft;
      const topic = state.draft.topic?.trim();
      return { phase: 'sending', request: { commandId: event.commandId, sessionId, expectedActivationVersion, text,
        teachBack: { conceptId, afterTurnId, ...(topic ? { topic } : {}), ...(strategy ? { strategy } : {}) } } };
    }
    default:
      if (state.phase !== 'sending' || state.request.commandId !== event.commandId) return state;
      return event.type === 'accepted' ? closed : { ...state, phase: event.type };
  }
}
