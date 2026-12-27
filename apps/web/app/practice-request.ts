import type { AdministerExerciseRequest, PracticeAnchor, ProjectSnapshot, WaitingPracticeRequest } from '@mentat/contract';

export type PracticeOrder =
  | Extract<WaitingPracticeRequest, { action: 'practice' }>
  | (Pick<AdministerExerciseRequest, 'commandId' | 'targetId' | 'alreadyKnown'> & { study: PracticeAnchor });

export type PracticeRefusal = { message: string; exhaustedTargetId?: string };

export type PracticeDelivery =
  | { phase: 'idle' | 'reading' }
  | { phase: 'sending' | 'unknown'; order: PracticeOrder }
  | { phase: 'unread'; order: PracticeOrder; refusal?: PracticeRefusal }
  | { phase: 'refused'; order: PracticeOrder; refusal: PracticeRefusal };

export function stalePracticeOrder(order: PracticeOrder, snapshot: ProjectSnapshot): boolean {
  const anchor = 'action' in order ? order : order.study;
  return anchor.sessionId !== snapshot.focus.activeSessionId || anchor.sessionId !== snapshot.conversation?.sessionId
    || anchor.turnId !== snapshot.conversation.turnId || anchor.expectedActivationVersion !== snapshot.focus.activationVersion;
}

type PracticeGate =
  | { kind: 'ready'; sessionId: string; turnId: string; expectedActivationVersion: number; conceptId: string }
  | { kind: 'preparing' | 'assessment' | 'training' | 'unavailable'; reason: string };

/**
 * ONECHAT: the exercises a chat shows and is held by, in the conversation and in the side panel alike: those of the node it is on, and
 * those given since its latest change of node (`sectionStart`); those of a node it left stay with that node.
 */
export function chatExercise(snapshot: ProjectSnapshot, sessionId: string | null | undefined, sectionStart: number) {
  const chat = snapshot.focus.sessions.find((session) => session.sessionId === sessionId);
  const targetNodes = new Map((snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal?.targets ?? [] : []).map((target) => [target.id, target.conceptId]));
  return (entry: { sessionId?: string | null; targetId: string; administeredSeq?: number }) => !entry.sessionId
    || (entry.sessionId === sessionId && (chat?.kind !== 'study' || (targetNodes.get(entry.targetId) ?? chat.nodeId) === chat.nodeId || (entry.administeredSeq ?? 0) > sectionStart));
}

export function practiceGate(snapshot: ProjectSnapshot, training: boolean): PracticeGate {
  const { conversation, focus } = snapshot;
  const active = focus.sessions.find((session) => session.sessionId === focus.activeSessionId);
  if (active?.kind !== 'study' || !active.nodeId || snapshot.roadmap?.status !== 'approved' || conversation?.sessionId !== active.sessionId) {
    return { kind: 'unavailable', reason: 'Apri un nodo di studio per scegliere l’esercizio.' };
  }
  const pending = snapshot.exercisePreparations?.find((p) => p.status === 'pending' && (p.pendingTestOut || p.pendingSessionId === active.sessionId));
  if (pending) {
    return { kind: 'preparing', reason: pending.pendingTestOut ? 'Sto preparando la verifica che hai chiesto. Concludila prima di iniziare un esercizio.'
      : 'Sto preparando la prova. Si aprirà nella chat.' };
  }
  const ofChat = chatExercise(snapshot, active.sessionId, conversation.sections?.at(-1)?.seq ?? 0);
  if (conversation.exerciseInFlight || snapshot.pretest?.status === 'running' || snapshot.testOut?.status === 'running'
    || snapshot.exercises?.some((e) => e.phase !== 'evaluated' && e.phase !== 'error' && ofChat(e))) {
    return { kind: 'assessment', reason: 'Concludi la prova in corso prima di iniziare un altro esercizio.' };
  }
  if (training) return { kind: 'training', reason: 'Finisci o salta la domanda di allenamento nella chat.' };
  if (conversation.commentingExercise) return { kind: 'unavailable', reason: 'Il Tutor sta commentando la tua risposta.' };
  if (conversation.status === 'responding') return { kind: 'unavailable', reason: 'Il Tutor sta rispondendo. Potrai iniziare appena finisce.' };
  if (conversation.status === 'failed') return { kind: 'unavailable', reason: 'La risposta del Tutor si è interrotta. Premi «Riprova» nella chat.' };
  if (!conversation.turnId) return { kind: 'unavailable', reason: 'Inizia la conversazione sul nodo prima di scegliere un esercizio.' };
  return { kind: 'ready', sessionId: active.sessionId, turnId: conversation.turnId, expectedActivationVersion: focus.activationVersion, conceptId: active.nodeId };
}

export function practiceOrder(gate: PracticeGate, target: { targetId: string; revision: string; covered: boolean },
  action: 'train' | 'trial' | 'known', commandId: string): PracticeOrder | undefined {
  if (gate.kind !== 'ready' || target.covered === (action === 'known')) return;
  const study = { sessionId: gate.sessionId, turnId: gate.turnId, expectedActivationVersion: gate.expectedActivationVersion, targetRevision: target.revision };
  const { targetId } = target;
  return action === 'train' ? { commandId, targetId, action: 'practice', ...study }
    : { commandId, targetId, study, ...(action === 'known' ? { alreadyKnown: true as const } : {}) };
}
