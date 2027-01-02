'use client';

import { useState } from 'react';
import type { ExerciseView, ProjectSnapshot } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { missingPointsOf } from '@mentat/engine';
import { practiceGate, practiceOrder, stalePracticeOrder, type PracticeDelivery, type PracticeOrder, type PracticeRefusal } from './practice-request';
import { ExercisePreparationStatus, preparationStop } from './exercise-preparation-status';
import { Badge } from './ui';
import { Icon } from './icons';

/** What the learner can do with one goal of the node in study: an exercise is ready, one is being prepared, the last one failed, or none yet. */
export interface PracticeTarget {
  readonly targetId: string;
  readonly revision: string;
  readonly statement: string;
  /** The level the code asks the next exercise at (`snapshot.studyLevels`): the panel only describes it, the request never carries it. */
  readonly level: 1 | 2 | 3;
  readonly requiredLevel: number;
  readonly state: 'ready' | 'preparing' | 'unavailable' | 'none';
  /** The next exercise asks again only for the points the last answer missed. */
  readonly completes?: true;
  readonly latest?: {
    readonly outcome: 'pass' | 'partial' | 'fail' | 'dont_know';
    readonly exclusion: 'clarification' | 'contestation' | null;
  };
  /** TAUGHT: the Tutor explained it, or the learner passed it or proved it in the pretest (`snapshot.coveredTargets`); otherwise the explanation comes first. */
  readonly covered: boolean;
}

/**
 * The goals of a node as practice, at the level the code would ask each one: «ready» is a validated exercise at that level the learner
 * has not seen yet, or the last one to complete. The panel used to list only what was being prepared or had failed, so a ready exercise made it disappear and nothing
 * told the learner that it was there.
 */
export function practiceTargets(snapshot: ProjectSnapshot, conceptId: string | undefined): PracticeTarget[] {
  const proposal = snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal : null;
  if (!proposal || !conceptId) return [];
  const seen = new Set<string>();
  const outcomes = new Map<string, Extract<ExerciseView, { phase: 'evaluated' }>>();
  function observe(exercise: ExerciseView) {
    if (exercise.item) seen.add(exercise.item.itemId);
    // The pretest and test-out are not practice in a learning session.
    if (!exercise.sessionId || exercise.phase !== 'evaluated') return;
    const previous = outcomes.get(exercise.targetId);
    if (!previous || (exercise.administeredSeq ?? 0) >= (previous.administeredSeq ?? 0)) outcomes.set(exercise.targetId, exercise);
  }
  for (const session of snapshot.focus.sessions) session.activities.forEach(observe);
  snapshot.exercises?.forEach(observe);
  return proposal.targets.filter((target) => target.conceptId === conceptId).map((target) => {
    // Without a valid pass the ladder starts at level 1.
    const level = snapshot.studyLevels?.[target.id] ?? 1;
    // A pretest probe is prepared for the pretest only: it neither readies nor holds a study exercise.
    const preparations = (snapshot.exercisePreparations ?? []).filter((entry) => !entry.purpose && entry.targetId === target.id && entry.targetRevision === target.revision && entry.level === level);
    const ready = preparations.find((entry) => entry.status === 'admitted' && entry.itemId !== null && !entry.retirement && !entry.practiceOnly && !seen.has(entry.itemId));
    // The server's stop of a learner's request (`preparationStops`) decides «unavailable»; the panel does not read one of its own.
    const state = ready ? 'ready' : preparationStop(snapshot, target.id, level) ? 'unavailable'
      : preparations.some((entry) => entry.status === 'pending') ? 'preparing' : 'none';
    const last = outcomes.get(target.id);
    const latest: PracticeTarget['latest'] = last && last.targetRevision === target.revision ? {
      outcome: last.answer.kind === 'dont_know' ? 'dont_know' : last.evidence.outcome,
      exclusion: last.contestation ? 'contestation' : last.evidence.afterClarification ? 'clarification' : null,
    } : undefined;
    // After an answer «In parte» the next exercise is the same question, only for what it missed: nothing has to be prepared.
    const completes = state !== 'preparing' && last !== undefined && latest?.outcome === 'partial' && latest.exclusion === null && last.item?.type === 'open_short'
      && last.item.level === level && missingPointsOf(last.exerciseId, last.evidence.criteria, last.evidence.detail) !== null;
    return { targetId: target.id, revision: target.revision, statement: target.statement, requiredLevel: target.requiredLevel, level, state: completes ? 'ready' : state, ...(completes ? { completes } : {}),
      covered: snapshot.coveredTargets?.includes(target.id) ?? false, ...(latest ? { latest } : {}) };
  });
}

/** Why an exercise did not start, in the learner's words. */
export function practiceRefusal(error: unknown): string {
  if (error instanceof MentatApiError && error.code === 'stale') return 'La sessione è cambiata. Ricarica e scegli di nuovo l’obiettivo.';
  const conflict = error instanceof MentatApiError && error.details && 'conflictType' in error.details ? error.details.conflictType : null;
  if (conflict === 'waiting_practice_exhausted') return 'Non ci sono altre domande brevi su questo obiettivo. Cambia obiettivo o riprova più tardi.';
  if (conflict === 'waiting_practice_open') return 'Hai già una domanda di allenamento. Finiscila o saltala nella chat.';
  if (conflict === 'exercise_answer_required') return 'Hai già una prova aperta: rispondi prima a quella.';
  if (conflict === 'exercise_preparation_in_progress') return 'Una prova è già in preparazione. Si aprirà nella chat.';
  if (conflict === 'tutor_turn_active') return 'Il Tutor sta rispondendo: riprova appena ha finito.';
  if (conflict === 'review_in_progress') return 'Hai un ripasso in corso: finiscilo o riprendi lo studio per altri esercizi.';
  if (conflict === 'target_not_covered') return 'Prima la spiegazione: chiedi al Tutor di spiegarti questo obiettivo.';
  if (error instanceof MentatApiError && error.status === 409) return 'La sessione è cambiata. Controlla il nodo e scegli di nuovo.';
  return 'L’esercizio non è partito. Riprova.';
}

export type StudyPracticeActions = ReturnType<typeof useStudyPractice>;

export function useStudyPractice(snapshot: ProjectSnapshot, client: MentatClient, onReload: (snapshot: ProjectSnapshot) => void) {
  const [delivery, setDelivery] = useState<PracticeDelivery>({ phase: 'idle' });
  const [training, setTraining] = useState(false);
  const [refresh, setRefresh] = useState<{ focus?: Extract<PracticeOrder, { action: 'practice' }> }>();
  const gate = practiceGate(snapshot, training);
  const { projectId } = snapshot;
  const busy = delivery.phase === 'sending' || delivery.phase === 'reading';
  const locked = gate.kind !== 'ready' || (delivery.phase !== 'idle' && delivery.phase !== 'refused');
  const reserved = gate.kind === 'training' || gate.kind === 'preparing' || gate.kind === 'assessment';
  const refusal = delivery.phase === 'refused' ? delivery.refusal : undefined;
  if (delivery.phase === 'unknown' || delivery.phase === 'refused' || delivery.phase === 'unread') {
    if ((reserved && delivery.phase !== 'unread') || stalePracticeOrder(delivery.order, snapshot)) setDelivery({ phase: 'idle' });
  }

  async function readBack(order: PracticeOrder, reason?: PracticeRefusal) {
    setDelivery({ phase: 'reading' });
    try {
      const current = await client.getProject(projectId);
      onReload(current);
      setDelivery(reason ? { phase: 'refused', order, refusal: reason } : { phase: 'idle' });
    } catch {
      setDelivery({ phase: 'unread', order, refusal: reason });
    }
  }

  async function submit(order: PracticeOrder) {
    setDelivery({ phase: 'sending', order });
    try {
      if ('action' in order) {
        await client.waitingPractice(projectId, order);
        setTraining(true);
        setRefresh({ focus: order });
      } else {
        await client.administerExercise(projectId, order);
      }
    } catch (error) {
      if (!(error instanceof MentatApiError) || error.status >= 500) {
        setDelivery({ phase: 'unknown', order });
        if ('action' in order) setRefresh({ focus: order });
      } else {
        setRefresh({});
        const exhausted = 'action' in order && error.details && 'conflictType' in error.details && error.details.conflictType === 'waiting_practice_exhausted';
        await readBack(order, { message: practiceRefusal(error), exhaustedTargetId: exhausted ? order.targetId : undefined });
      }
      return;
    }
    await readBack(order);
  }

  const start = (target: PracticeTarget, action: 'train' | 'trial' | 'known') => {
    if (locked) return;
    const order = practiceOrder(gate, target, action, newCommandId());
    if (order) return submit(order);
  };
  const reset = () => { if (delivery.phase === 'refused') setDelivery({ phase: 'idle' }); };
  const recovery = delivery.phase === 'unknown'
    ? { text: 'Invio non confermato.', action: 'Riprova la stessa richiesta', run: () => submit(delivery.order) }
    : delivery.phase === 'unread'
      ? { text: `${delivery.refusal ? `${delivery.refusal.message} ` : ''}Non riesco ad aggiornare la chat.`, action: 'Aggiorna senza reinviare', run: () => readBack(delivery.order, delivery.refusal) }
      : null;
  const message = gate.kind !== 'ready' ? gate.reason : busy ? 'Apro l’esercizio…' : refusal?.message;
  return { gate, reserved, locked, busy, recovery, message, refusal, start, reset, refresh, setTraining };
}

export function PracticeNotice({ practice }: { practice: StudyPracticeActions }) {
  const { message, recovery } = practice;
  return recovery ? <p role="alert">{recovery.text} <button type="button" className="small" onClick={recovery.run}>{recovery.action}</button></p>
    : <p role="status" tabIndex={-1} className="study-checks-status">{message}
      {practice.refusal && <button type="button" className="ghost small" onClick={practice.reset}>Nascondi avviso</button>}
    </p>;
}

/**
 * «Mettiti alla prova» beside the conversation: every goal of the node with its exercise, started by the learner. The exercise belongs to
 * the study session (it opens in the conversation, the Tutor comments its outcome, and it counts in the session's summary); the Tutor
 * starts exercises the same way. A goal not covered yet (TAUGHT) has no exercise to start: the explanation comes first, unless the learner
 * says they already know it («Lo so già»).
 */
export function StudyPractice({ snapshot, conceptId, client, onReload, disabled, practice }: {
  snapshot: ProjectSnapshot; conceptId: string | undefined; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void;
  practice: StudyPracticeActions;
  /** An exercise is open or the session is read-only: nothing new starts. */
  disabled: boolean;
}) {
  const targets = practiceTargets(snapshot, conceptId);
  if (targets.length === 0) return null;
  const locked = disabled || practice.locked;
  return <div className="study-side-card study-checks" data-testid="study-practice">
    <h3><Icon name="target" />Mettiti alla prova</h3>
    <p className="study-checks-lede">La prova è valutata e riguarda un solo obiettivo, non l’intero nodo. Per allenarti senza voto, scrivi /practice nella chat.</p>
    <PracticeNotice practice={practice} />
    <ul className="study-practice-list">{targets.map((target) => <li key={target.targetId} className="study-check" data-state={target.state}>
      <p className="study-check-target">{target.statement}</p>
      <p className="study-check-level">Livello {target.level} di {target.requiredLevel} · {{ 1: 'Riconoscimento', 2: 'Richiamo', 3: 'Applicazione' }[target.level]}</p>
      {target.latest && <p className="study-check-last" data-outcome={target.latest.exclusion ?? target.latest.outcome}>
        {target.latest.exclusion === 'contestation' ? 'Ultimo voto contestato. La prova non conta.' : <>
          Ultima risposta: {{ pass: 'corretta', partial: 'in parte', fail: 'errata', dont_know: 'non lo so' }[target.latest.outcome]}
          {target.latest.exclusion === 'clarification' && ' · Solo pratica, con aiuto'}
        </>}
      </p>}
      <div className="study-check-action">
        {target.covered && target.state === 'ready' && <Badge tone="success" dot>Pronto</Badge>}
        {/* An uncovered goal shows its notice and «Lo so già» whatever the pool is doing: the request can take over a preparation. */}
        {!target.covered
          ? <>
            <span className="study-check-wait">Prima la spiegazione: chiedila al Tutor.</span>
            <button type="button" className="small ghost" data-testid={`practice-known-${target.targetId}`} disabled={locked}
              aria-label={`Lo so già, mettimi alla prova: ${target.statement}`} onClick={() => practice.start(target, 'known')}>Lo so già, mettimi alla prova</button>
          </>
          : target.state === 'preparing'
          ? <span className="study-check-wait" role="status">In preparazione…</span>
          : target.state !== 'unavailable' && <button type="button" className="small" data-testid={`practice-start-${target.targetId}`} disabled={locked}
            aria-label={`${target.state === 'ready' ? 'Inizia l’esercizio' : 'Prepara un esercizio'}: ${target.statement}`} onClick={() => practice.start(target, 'trial')}>
            {target.completes ? 'Completa la risposta' : target.state === 'ready' ? target.latest ? 'Un altro' : 'Inizia' : 'Prepara un esercizio'}
          </button>}
      </div>
      {target.state === 'unavailable' && <ExercisePreparationStatus snapshot={snapshot} targetId={target.targetId} level={target.level} client={client} onReload={onReload} />}
    </li>)}</ul>
  </div>;
}
