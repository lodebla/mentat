'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ProjectSnapshot, ReviewPlanView, ReviewSessionView } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { ExercisePanel } from './exercise-panel';

/** «circa N min»: the estimate of the planned items still ahead, the current one included. */
function remainingMinutes(review: ReviewSessionView): number {
  const seconds = review.items
    .filter((item) => item.state === 'current' || item.state === 'evaluating' || item.state === 'pending')
    .reduce((sum, item) => sum + item.estimatedDurationSeconds, 0);
  return Math.max(1, Math.ceil(seconds / 60));
}

function refusal(error: unknown): { readonly code: string; readonly conflictType: string | null; readonly factId: string | null } | null {
  if (!(error instanceof MentatApiError)) return null;
  const details = (error.details ?? {}) as { conflictType?: unknown; factId?: unknown };
  return { code: error.code, conflictType: typeof details.conflictType === 'string' ? details.conflictType : null, factId: typeof details.factId === 'string' ? details.factId : null };
}

const refusalMessages: Record<string, string> = {
  exercise_difficulty_required: 'Chiudi la domanda sulla difficoltà prima di passare al prossimo ripasso.',
  review_completed: 'La review di oggi di questo progetto è già fatta.',
  review_budget_exceeded: 'Il tempo di review di oggi è esaurito.',
  review_not_planned: 'Il piano di oggi non propone una review per questo progetto.',
};

export type ReviewPanel =
  | { readonly kind: 'in_progress'; readonly review: ReviewSessionView }
  | { readonly kind: 'summary'; readonly review: ReviewSessionView }
  | { readonly kind: 'proposal'; readonly proposal: ReviewPlanView['projects'][number] }
  | { readonly kind: 'done' }
  | null;

/**
 * What the review panel of a project shows. A started review is driven only while its session is the active one; the closing summary
 * belongs to the review of the current plan day, whichever session the learner is in; otherwise the plan's offer for the project.
 */
export function reviewPanel(input: {
  readonly projectId: string; readonly review: ReviewSessionView | null | undefined; readonly plan: ReviewPlanView | null; readonly activeSessionId: string | null;
}): ReviewPanel {
  const { review, plan } = input;
  if (review?.status === 'started' && review.sessionId === input.activeSessionId) return { kind: 'in_progress', review };
  if (review?.status === 'completed' && plan && review.planDay === plan.planDay) return { kind: 'summary', review };
  const proposal = plan?.projects.find((entry) => entry.projectId === input.projectId);
  if (proposal?.status === 'proposed' || proposal?.status === 'started') return { kind: 'proposal', proposal };
  if (proposal?.status === 'completed') return { kind: 'done' };
  return null;
}

/**
 * V03: today's review of the project. Before the start it offers the plan's proposal; during the review it shows only
 * «Review · 2 di 4 · circa 4 min», the reduced map with the current concept, the current exercise and «Prossimo ripasso»; at the end
 * «Review di oggi fatte», in words. Every command carries its commandId and the state shown is the confirmed one, never assumed.
 */
export function ReviewSession({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const projectId = snapshot.projectId;
  const [plan, setPlan] = useState<ReviewPlanView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [openExerciseId, setOpenExerciseId] = useState<string | null>(null);
  // A command whose answer was lost is sent again with the same commandId; a refused one is settled.
  const pending = useRef<{ readonly key: string; readonly commandId: string } | null>(null);
  const review = snapshot.review;
  const activeReview = review && review.sessionId === snapshot.focus.activeSessionId ? review : null;
  // Any confirmed fact may change the plan (an admission, an evaluation, a switch): the plan is read again at every snapshot, and the
  // answer of an earlier reading never replaces a later one.
  const planReading = useRef(0);
  const loadPlan = useCallback(() => {
    const reading = ++planReading.current;
    void client.getReviewPlan()
      .then((loaded) => { if (reading === planReading.current) setPlan(loaded); })
      .catch(() => { if (reading === planReading.current) setPlan(null); });
  }, [client]);
  useEffect(loadPlan, [loadPlan, snapshot.asOfSeq]);

  const run = async (key: string, send: (commandId: string) => Promise<unknown>, refused: (conflictType: string | null, factId: string | null, code: string) => string) => {
    const commandId = pending.current?.key === key ? pending.current.commandId : newCommandId();
    pending.current = { key, commandId };
    setBusy(true);
    setMessage('');
    try {
      await send(commandId);
      pending.current = null;
    } catch (error) {
      const outcome = refusal(error);
      if (outcome) pending.current = null;
      setMessage(outcome ? refused(outcome.conflictType, outcome.factId, outcome.code) : 'Comando non confermato: riprova.');
    }
    try {
      onReload(await client.getProject(projectId));
    } finally {
      setBusy(false);
      loadPlan();
    }
  };

  const start = (dontKnowExerciseId?: string) => {
    if (!plan) return;
    void run(`start:${plan.version}:${dontKnowExerciseId ?? ''}`, async (commandId) => {
      await client.startReview(projectId, { commandId, expectedPlanVersion: plan.version, ...(dontKnowExerciseId ? { dontKnowExerciseId } : {}) });
      setOpenExerciseId(null);
    }, (conflictType, factId, code) => {
      if (conflictType === 'exercise_answer_required' && factId) {
        setOpenExerciseId(factId);
        return 'Hai un esercizio aperto nella sessione di studio: rispondi prima, oppure scegli «Non lo so».';
      }
      if (code === 'stale') return 'Il piano di oggi è cambiato: controlla la proposta aggiornata.';
      return (conflictType && refusalMessages[conflictType]) ?? 'La review non è partita: riprova.';
    });
  };

  const next = (current: ReviewSessionView) => void run(`next:${current.reviewId}:${current.version}`,
    (commandId) => client.nextReview(projectId, { commandId, reviewId: current.reviewId, expectedVersion: current.version }),
    (conflictType, _factId, code) => {
      if (conflictType === 'exercise_answer_required') return 'Rispondi al ripasso corrente, oppure scegli «Non lo so», prima di passare al prossimo.';
      if (code === 'stale') return 'La review è già andata avanti in un’altra scheda.';
      return (conflictType && refusalMessages[conflictType]) ?? 'Il prossimo ripasso non è partito: riprova.';
    });

  const resume = (current: ReviewSessionView) => {
    const target = current.resumeSession;
    if (!target) return;
    void run(`resume:${target.sessionId}:${snapshot.focus.activationVersion}`,
      (commandId) => client.activateSession(projectId, { commandId, expectedActivationVersion: snapshot.focus.activationVersion, nodeId: target.nodeId, sessionId: target.sessionId }),
      (conflictType) => conflictType === 'exercise_answer_required'
        ? 'Rispondi al ripasso aperto, oppure scegli «Non lo so», prima di riprendere la sessione.'
        : 'La sessione non è ripresa: riprova.');
  };

  const concepts = snapshot.roadmap?.proposal?.concepts ?? [];
  const targets = snapshot.roadmap?.proposal?.targets ?? [];
  const title = (conceptId: string) => concepts.find((concept) => concept.id === conceptId)?.title ?? conceptId;
  const statement = (targetId: string) => targets.find((target) => target.id === targetId)?.statement ?? targetId;
  const panel = reviewPanel({ projectId, review, plan, activeSessionId: snapshot.focus.activeSessionId });
  const announcement = panel?.kind === 'in_progress' ? `Ripasso ${panel.review.position} di ${panel.review.items.length}.`
    : panel?.kind === 'summary' ? 'Review di oggi fatte.' : '';
  let body: ReactNode = null;
  if (panel?.kind === 'in_progress') {
    const inProgress = panel.review;
    const current = inProgress.items[inProgress.position - 1];
    const exercise = inProgress.currentExerciseId ? snapshot.exercises?.find((entry) => entry.exerciseId === inProgress.currentExerciseId) : undefined;
    body = <>
      <h3>{`Review · ${inProgress.position} di ${inProgress.items.length} · circa ${remainingMinutes(inProgress)} min`}</h3>
      <ol aria-label="Mappa ridotta della review">
        {[...new Set(inProgress.items.map((item) => item.conceptId))].map((conceptId) => (
          <li key={conceptId} aria-current={conceptId === current?.conceptId ? 'step' : undefined}>
            {conceptId === current?.conceptId ? <strong>{title(conceptId)} (concetto in ripasso)</strong> : title(conceptId)}
          </li>
        ))}
      </ol>
      {exercise && <ExercisePanel key={exercise.exerciseId} exercise={exercise} client={client} />}
      <button type="button" disabled={busy || current?.state === 'current'} onClick={() => next(inProgress)}>Prossimo ripasso</button>
    </>;
  } else if (panel?.kind === 'summary') {
    const group = (state: string) => panel.review.items.filter((item) => item.state === state);
    const groups = [['Verificati', group('verified')], ['Non misurati', group('not_measured')], ['Non fatti', group('not_done')]] as const;
    body = <section aria-label="Review di oggi fatte">
      <h3>Review di oggi fatte</h3>
      {groups.map(([label, items]) => items.length > 0 && <div key={label}>
        <h4>{label}</h4>
        <ul aria-label={label}>{items.map((item) => <li key={item.targetId}>{statement(item.targetId)}</li>)}</ul>
      </div>)}
      {group('verified').length === 0 && <p>Nessun obiettivo verificato in questa review.</p>}
    </section>;
  } else if (panel?.kind === 'proposal') {
    const { proposal } = panel;
    body = <>
      <button type="button" disabled={busy} onClick={() => start()}>
        {proposal.status === 'started' ? 'Riprendi la review di oggi' : `Inizia la review · circa ${Math.max(1, Math.ceil(proposal.estimatedSeconds / 60))} min`}
      </button>
      {openExerciseId && <button type="button" disabled={busy} onClick={() => start(openExerciseId)}>Rispondo «Non lo so» e inizio la review</button>}
    </>;
  } else if (panel?.kind === 'done') {
    body = <p>Review di oggi fatte.</p>;
  }
  if (!body && !message) return null;
  return (
    <section aria-label={`Review di ${snapshot.topic}`} data-testid={`review-${projectId}`}>
      {body}
      {activeReview?.resumeSession && (
        <button type="button" disabled={busy} onClick={() => resume(activeReview)}>Riprendi la sessione su {title(activeReview.resumeSession.nodeId)}</button>
      )}
      <p role="status" aria-live="polite" data-testid={`review-status-${projectId}`}>{message || announcement}</p>
    </section>
  );
}
