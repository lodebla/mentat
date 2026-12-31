'use client';

import { useState } from 'react';
import type { ExerciseView, ProjectSnapshot } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { ExercisePreparationStatus, preparationStop } from './exercise-preparation-status';
import { Badge } from './ui';
import { Icon } from './icons';

/** What the learner can do with one goal of the node in study: an exercise is ready, one is being prepared, the last one failed, or none yet. */
export interface PracticeTarget {
  readonly targetId: string;
  readonly statement: string;
  /** The level the code asks the next exercise at (`snapshot.studyLevels`): the panel only describes it, the request never carries it. */
  readonly level: 1 | 2 | 3;
  readonly requiredLevel: number;
  readonly state: 'ready' | 'preparing' | 'unavailable' | 'none';
  readonly latest?: {
    readonly outcome: 'pass' | 'partial' | 'fail' | 'dont_know';
    readonly exclusion: 'clarification' | 'contestation' | null;
  };
  /** TAUGHT: the Tutor explained it, or the learner passed it or proved it in the pretest (`snapshot.coveredTargets`); otherwise the explanation comes first. */
  readonly covered: boolean;
}

/**
 * The goals of a node as practice, at the level the code would ask each one: «ready» is a validated exercise at that level the learner
 * has not seen yet. The panel used to list only what was being prepared or had failed, so a ready exercise made it disappear and nothing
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
    const ready = preparations.find((entry) => entry.status === 'admitted' && entry.itemId !== null && !entry.retirement && !seen.has(entry.itemId));
    // The server's stop of a learner's request (`preparationStops`) decides «unavailable»; the panel does not read one of its own.
    const state = ready ? 'ready' : preparationStop(snapshot, target.id, level) ? 'unavailable'
      : preparations.some((entry) => entry.status === 'pending') ? 'preparing' : 'none';
    const last = outcomes.get(target.id);
    const latest: PracticeTarget['latest'] = last && last.targetRevision === target.revision ? {
      outcome: last.answer.kind === 'dont_know' ? 'dont_know' : last.evidence.outcome,
      exclusion: last.contestation ? 'contestation' : last.evidence.afterClarification ? 'clarification' : null,
    } : undefined;
    return { targetId: target.id, statement: target.statement, requiredLevel: target.requiredLevel, level, state,
      covered: snapshot.coveredTargets?.includes(target.id) ?? false, ...(latest ? { latest } : {}) };
  });
}

/** Why an exercise did not start, in the learner's words. */
export function practiceRefusal(error: unknown): string {
  if (error instanceof MentatApiError && error.code === 'stale') return 'La sessione è cambiata. Ricarica e scegli di nuovo l’obiettivo.';
  const conflict = error instanceof MentatApiError && error.details && 'conflictType' in error.details ? error.details.conflictType : null;
  if (conflict === 'exercise_answer_required') return 'Hai già una prova aperta: rispondi prima a quella.';
  if (conflict === 'exercise_preparation_in_progress') return 'Una prova è già in preparazione. Si aprirà nella chat.';
  if (conflict === 'tutor_turn_active') return 'Il Tutor sta rispondendo: riprova appena ha finito.';
  if (conflict === 'review_in_progress') return 'Hai un ripasso in corso: finiscilo o riprendi lo studio per altri esercizi.';
  if (conflict === 'target_not_covered') return 'Prima la spiegazione: chiedi al Tutor di spiegarti questo obiettivo.';
  return 'L’esercizio non è partito. Riprova.';
}

/**
 * «Mettiti alla prova» beside the conversation: every goal of the node with its exercise, started by the learner. The exercise belongs to
 * the study session (it opens in the conversation, the Tutor comments its outcome, and it counts in the session's summary); the Tutor
 * starts exercises the same way. A goal not covered yet (TAUGHT) has no exercise to start: the explanation comes first, unless the learner
 * says they already know it («Lo so già»).
 */
export function StudyPractice({ snapshot, conceptId, client, onReload, disabled }: {
  snapshot: ProjectSnapshot; conceptId: string | undefined; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void;
  /** An exercise is open or the session is read-only: nothing new starts. */
  disabled: boolean;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [workId, setWorkId] = useState<string>();
  const [message, setMessage] = useState('');
  const targets = practiceTargets(snapshot, conceptId);
  if (targets.length === 0) return null;
  const preparing = workId && snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'pending');
  const waiting = snapshot.conversation?.commentingExercise ? 'Il Tutor sta commentando la tua risposta.'
    : snapshot.conversation?.status === 'responding' ? 'Il Tutor sta rispondendo. Potrai iniziare appena finisce.'
    : preparing ? 'Sto preparando la prova. Si aprirà nella chat.' : '';
  const locked = disabled || !!waiting || busy !== null;
  const start = (target: PracticeTarget, alreadyKnown = false) => {
    setBusy(target.targetId);
    setMessage('');
    void client.administerExercise(snapshot.projectId, { commandId: newCommandId(), targetId: target.targetId, expectedActivationVersion: snapshot.focus.activationVersion, ...(alreadyKnown ? { alreadyKnown: true as const } : {}) })
      .then((receipt) => {
        setWorkId(receipt.status === 'accepted' ? receipt.workId : undefined);
        return client.getProject(snapshot.projectId);
      }).then(onReload)
      .catch((error: unknown) => setMessage(practiceRefusal(error)))
      .finally(() => setBusy(null));
  };
  return <div className="study-side-card study-checks" data-testid="study-practice">
    <h3><Icon name="target" />Mettiti alla prova</h3>
    <p className="study-checks-lede">In chat si apre un esercizio valutato su un solo obiettivo, non sull’intero nodo.</p>
    <p role="status" className="study-checks-status">{waiting || message}</p>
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
            <button type="button" className="small ghost" data-testid={`practice-known-${target.targetId}`} disabled={locked} aria-busy={busy === target.targetId}
              aria-label={`Lo so già, mettimi alla prova: ${target.statement}`} onClick={() => start(target, true)}>Lo so già, mettimi alla prova</button>
          </>
          : target.state === 'preparing'
          ? <span className="study-check-wait" role="status">In preparazione…</span>
          : target.state !== 'unavailable' && <button type="button" className="small" data-testid={`practice-start-${target.targetId}`} disabled={locked} aria-busy={busy === target.targetId}
            aria-label={`${target.state === 'ready' ? 'Inizia l’esercizio' : 'Prepara un esercizio'}: ${target.statement}`} onClick={() => start(target)}>
            {target.state === 'ready' ? target.latest ? 'Un altro' : 'Inizia' : 'Prepara un esercizio'}
          </button>}
      </div>
      {target.state === 'unavailable' && <ExercisePreparationStatus snapshot={snapshot} targetId={target.targetId} level={target.level} client={client} onReload={onReload} />}
    </li>)}</ul>
  </div>;
}
