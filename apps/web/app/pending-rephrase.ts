import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { useState, useSyncExternalStore } from 'react';
import { RephraseTutorEntryRequestSchema, type Conversation, type RephraseTutorEntryRequest } from '@mentat/contract';

const Sequence = Type.Integer({ minimum: 1 });
const Origin = Type.Object({ seq: Sequence, question: Type.Boolean() });
type Origin = Static<typeof Origin>;
const Pending = Type.Object({
  request: RephraseTutorEntryRequestSchema,
  origin: Type.Union([Origin, Type.Null()]),
  result: Type.Union([Type.Literal('uncertain'), Type.Literal('refused')]),
}, { additionalProperties: false });
const SingleAttempt = Type.Omit(Pending, ['origin'], { additionalProperties: false });
const Stored = Type.Object({
  pending: Type.Array(Pending),
  point: Type.Union([Type.Null(), Type.Object({ origin: Origin, requestSeq: Sequence, paused: Type.Boolean() })]),
}, { additionalProperties: false });
export type Rephrases = Static<typeof Stored>;
const empty: Rephrases = { pending: [], point: null };

export function studyPoint(entries: Conversation['entries'], section: number, selected?: string, olderOpenQuestionSeq?: number): Origin | null {
  const chosen = selected && entries.find((entry) => entry.entryId === selected && entry.seq > section && entry.open);
  const latest = entries.at(-1);
  const question = chosen || entries.findLast((entry) => entry.seq > section
    && (entry.open || (entry === latest && !entry.interrupted && (entry.action === 'ask' || entry.hasQuestion))));
  if (question) return { seq: question.seq, question: true };
  if (olderOpenQuestionSeq !== undefined && olderOpenQuestionSeq > section) return { seq: olderOpenQuestionSeq, question: true };
  const message = entries.findLast((entry) => entry.seq > section && entry.author === 'tutor' && !entry.interrupted);
  return message ? { seq: message.seq, question: false } : null;
}

export function currentRephrase(point: Rephrases['point'], entries: Conversation['entries'], section: number) {
  if (!point || point.origin.seq <= section) return null;
  const choice = entries.findLast((entry) => entry.author === 'learner');
  if (!choice?.choice || choice.seq !== point.requestSeq) return null;
  const answer = entries.findLast((entry) => entry.author === 'tutor' && entry.rephraseRequestSeq === choice.seq && !entry.interrupted);
  return answer ? { ...point, answer: answer.seq } : null;
}

export function beginRephrase(state: Rephrases, request: RephraseTutorEntryRequest, origin: Origin | null): Rephrases {
  const pending = state.pending.filter(({ request: previous }) => previous.expectedActivationVersion === request.expectedActivationVersion
    && (previous.entryId !== request.entryId || previous.choice !== request.choice || previous.topic !== request.topic || previous.guided !== request.guided));
  pending.push({ request, origin, result: 'uncertain' });
  return { pending, point: state.point };
}

export function changeRephrases(state: Rephrases, commandId: string, outcome: number | 'refused' | 'discard'): Rephrases {
  const attempt = state.pending.find(({ request }) => request.commandId === commandId);
  if (!attempt) return state;
  const pending = state.pending.filter((item) => item !== attempt);
  if (outcome === 'refused') pending.push({ ...attempt, result: outcome });
  const point = typeof outcome === 'number' && attempt.origin && outcome > (state.point?.requestSeq ?? 0)
    ? { origin: attempt.origin, requestSeq: outcome, paused: false } : state.point;
  return { pending, point };
}

export function readRephrases(sessionId: string, raw: string | null): Rephrases {
  if (!raw) return empty;
  try {
    const state: unknown = JSON.parse(raw);
    if (Value.Check(SingleAttempt, state) && state.request.sessionId === sessionId) {
      return { pending: [{ ...state, origin: null }], point: null };
    }
    return Value.Check(Stored, state) && state.pending.every(({ request }) => request.sessionId === sessionId) ? state : empty;
  } catch { return empty; }
}

interface RephraseSession {
  snapshot: { state: Rephrases; sending: ReadonlyMap<string, 'sending' | 'retrying'> };
  listeners: Set<() => void>;
  subscribe: (listener: () => void) => () => void;
}

const inFlight = new Map<string, RephraseSession>();

export function useRephrases(sessionId: string) {
  const key = `mentat-tutor-rephrase:${sessionId}`;
  const [session] = useState<RephraseSession>(() => {
    const active = inFlight.get(sessionId);
    if (active) return active;
    let state: Rephrases;
    try { state = readRephrases(sessionId, sessionStorage.getItem(key)); } catch { state = empty; }
    const listeners = new Set<() => void>();
    return {
      snapshot: { state, sending: new Map() },
      listeners,
      subscribe(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    };
  });
  const getSnapshot = () => session.snapshot;
  const { state, sending } = useSyncExternalStore(session.subscribe, getSnapshot, getSnapshot);
  function update(next: Rephrases, active = session.snapshot.sending) {
    const changed = next !== session.snapshot.state;
    session.snapshot = { state: next, sending: active };
    for (const listener of session.listeners) listener();
    if (!changed) return;
    try {
      if (next.pending.length || next.point) sessionStorage.setItem(key, JSON.stringify(next));
      else sessionStorage.removeItem(key);
    } catch { return; }
  }
  function begin(request: RephraseTutorEntryRequest, origin: Origin | null, retry: boolean) {
    inFlight.set(sessionId, session);
    const ids = new Map(session.snapshot.sending).set(request.commandId, retry ? 'retrying' : 'sending');
    update(beginRephrase(session.snapshot.state, request, origin), ids);
  }
  function finish(commandId: string, outcome: number | 'uncertain' | 'refused' | 'discard') {
    const current = session.snapshot.state;
    const ids = new Map(session.snapshot.sending);
    ids.delete(commandId);
    if (!ids.size) inFlight.delete(sessionId);
    update(outcome === 'uncertain' ? current : changeRephrases(current, commandId, outcome), ids);
  }
  function navigate(requestSeq: number, destination: 'study' | 'help' | 'close') {
    const current = session.snapshot.state;
    if (current.point?.requestSeq !== requestSeq) return;
    update({ ...current, point: destination === 'close' ? null : { ...current.point, paused: destination === 'study' } });
  }
  return { ...state, sending, begin, finish, navigate };
}
