'use client';

import { useState } from 'react';
import type { ProjectSnapshot } from '@mentat/contract';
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
  readonly state: 'ready' | 'preparing' | 'unavailable' | 'none';
  /** How the learner's latest closed exercise on this goal went, in any session («Non lo so» included); absent before the first one. */
  readonly lastOutcome?: 'pass' | 'partial' | 'fail' | 'dont_know';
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
  const seen = new Set((snapshot.exercises ?? []).flatMap((exercise) => (exercise.item ? [exercise.item.itemId] : [])));
  for (const session of snapshot.focus.sessions) for (const activity of session.activities) if (activity.item) seen.add(activity.item.itemId);
  // The latest closed exercise per goal, from the exercises the project shows: the goal's row says how it went, and a goal whose latest
  // exercise was correct is not offered again unasked. «Non lo so» counts: after it the row must not go on saying «corretta».
  const outcomes = new Map<string, { seq: number; outcome: 'pass' | 'partial' | 'fail' | 'dont_know' }>();
  for (const exercise of [...snapshot.focus.sessions.flatMap((session) => session.activities), ...(snapshot.exercises ?? [])]) {
    if (exercise.phase !== 'evaluated') continue;
    const seq = exercise.administeredSeq ?? 0;
    if (seq >= (outcomes.get(exercise.targetId)?.seq ?? -1)) outcomes.set(exercise.targetId, { seq, outcome: exercise.answer.kind === 'dont_know' ? 'dont_know' : exercise.evidence.outcome });
  }
  return proposal.targets.filter((target) => target.conceptId === conceptId).map((target) => {
    // Without a valid pass the ladder starts at level 1.
    const level = snapshot.studyLevels?.[target.id] ?? 1;
    // A pretest probe is prepared for the pretest only: it neither readies nor holds a study exercise.
    const preparations = (snapshot.exercisePreparations ?? []).filter((entry) => !entry.purpose && entry.targetId === target.id && entry.targetRevision === target.revision && entry.level === level);
    const ready = preparations.find((entry) => entry.status === 'admitted' && entry.itemId !== null && !entry.retirement && !seen.has(entry.itemId));
    // The server's stop of a learner's request (`preparationStops`) decides «unavailable»; the panel does not read one of its own.
    const state = ready ? 'ready' : preparationStop(snapshot, target.id, level) ? 'unavailable'
      : preparations.some((entry) => entry.status === 'pending') ? 'preparing' : 'none';
    const lastOutcome = outcomes.get(target.id)?.outcome;
    return { targetId: target.id, statement: target.statement, level, state, covered: snapshot.coveredTargets?.includes(target.id) ?? false, ...(lastOutcome ? { lastOutcome } : {}) };
  });
}

/** Why an exercise did not start, in the learner's words. */
export function practiceRefusal(error: unknown): string {
  const conflict = error instanceof MentatApiError && error.details && 'conflictType' in error.details ? error.details.conflictType : null;
  if (conflict === 'exercise_answer_required') return 'Hai già una prova aperta: rispondi prima a quella.';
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
  const [message, setMessage] = useState('');
  const targets = practiceTargets(snapshot, conceptId);
  if (targets.length === 0) return null;
  // TAUGHT: the Tutor comments an outcome before the next exercise; meanwhile nothing starts, and the panel says why.
  const commenting = snapshot.conversation?.commentingExercise === true;
  const locked = disabled || commenting || busy !== null;
  const start = (target: PracticeTarget, alreadyKnown = false) => {
    setBusy(target.targetId);
    setMessage('');
    void client.administerExercise(snapshot.projectId, { commandId: newCommandId(), targetId: target.targetId, ...(alreadyKnown ? { alreadyKnown: true as const } : {}) })
      .then(() => client.getProject(snapshot.projectId)).then(onReload)
      .then(() => { if (target.state !== 'ready') setMessage('Esercizio in preparazione: si apre nella conversazione appena è pronto, di solito entro un minuto.'); })
      .catch((error: unknown) => setMessage(practiceRefusal(error)))
      .finally(() => setBusy(null));
  };
  return <div className="study-side-card study-checks" data-testid="study-practice">
    <h3><Icon name="target" />Mettiti alla prova</h3>
    <p className="study-checks-lede">Un esercizio per obiettivo, quando vuoi: si apre nella conversazione. Anche il Tutor te ne propone.</p>
    <ul className="study-practice-list">{targets.map((target) => <li key={target.targetId} className="study-check" data-state={target.state}>
      <p className="study-check-target">{target.statement}</p>
      {target.lastOutcome && <p className="study-check-last" data-outcome={target.lastOutcome}>Ultimo esito: {{ pass: 'corretta', partial: 'in parte', fail: 'errata', dont_know: 'non lo so' }[target.lastOutcome]}</p>}
      <div className="study-check-action">
        {target.covered && target.state === 'ready' && <Badge tone="success" dot>Pronto</Badge>}
        {/* An uncovered goal shows its notice and «Lo so già» whatever the pool is doing: the request can take over a preparation. */}
        {!target.covered
          ? <>
            <span className="study-check-wait">Prima la spiegazione: chiedila al Tutor.</span>
            <button type="button" className="small ghost" data-testid={`practice-known-${target.targetId}`} disabled={locked} aria-busy={busy === target.targetId}
              aria-label={`Lo so già, mettimi alla prova: ${target.statement}`} onClick={() => start(target, true)}>Lo so già</button>
          </>
          : target.state === 'preparing'
          ? <span className="study-check-wait" role="status">In preparazione…</span>
          : target.state !== 'unavailable' && <button type="button" className="small" data-testid={`practice-start-${target.targetId}`} disabled={locked} aria-busy={busy === target.targetId}
            aria-label={`${target.state === 'ready' ? 'Inizia l’esercizio' : 'Prepara un esercizio'}: ${target.statement}`} onClick={() => start(target)}>
            {target.state === 'ready' ? target.lastOutcome ? 'Un altro' : 'Inizia' : 'Prepara un esercizio'}
          </button>}
      </div>
      {target.state === 'unavailable' && <ExercisePreparationStatus snapshot={snapshot} targetId={target.targetId} level={target.level} client={client} onReload={onReload} />}
    </li>)}</ul>
    <p role="status" className="study-checks-status">{commenting ? 'Il Tutor sta commentando la tua risposta.' : message}</p>
  </div>;
}
