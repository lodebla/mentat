'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectSnapshot, ReviewPlanView } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';

interface TodayProject {
  readonly projectId: string;
  readonly topic: string;
}

const minutes = (seconds: number): number => Math.max(1, Math.ceil(seconds / 60));
const reviewCount = (count: number): string => (count === 1 ? '1 review' : `${count} review`);

function refusal(error: unknown): { readonly code: string; readonly conflictType: string | null; readonly factId: string | null } | null {
  if (!(error instanceof MentatApiError)) return null;
  const details = (error.details ?? {}) as { conflictType?: unknown; factId?: unknown };
  return { code: error.code, conflictType: typeof details.conflictType === 'string' ? details.conflictType : null, factId: typeof details.factId === 'string' ? details.factId : null };
}

/**
 * V04, «Oggi»: the plan of the day within the budget, grouped by project in the plan's order, with the number of reviews, the estimate
 * and «Inizia»; the quick session of two minutes on the project at the head of the plan; the sessions open or suspended, reachable; the
 * empty queue and the missing exercises said in words. No backlog, debt, score or streak. It reads the learner's plan and reads it
 * again when the page turns visible or a project fact moves; the session itself runs in the project, which both «Inizia» lead to.
 */
export function TodayPlan({ client, projects, snapshots, onStarted }: {
  client: MentatClient;
  projects: readonly TodayProject[];
  snapshots: ReadonlyMap<string, ProjectSnapshot>;
  onStarted: (projectId: string) => Promise<void>;
}) {
  const [plan, setPlan] = useState<ReviewPlanView | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  // The exercise of the session being left, when the learner must choose «Non lo so» before a review can start.
  const [openExercise, setOpenExercise] = useState<{ readonly projectId: string; readonly exerciseId: string; readonly command: 'start' | 'quick' } | null>(null);
  const pending = useRef<{ readonly key: string; readonly commandId: string } | null>(null);
  const topicOf = useCallback((projectId: string) => projects.find((project) => project.projectId === projectId)?.topic ?? 'Progetto', [projects]);
  // The facts of every project move the plan: its reading follows the sum of what the tab knows of them.
  const revision = [...snapshots.values()].reduce((sum, snapshot) => sum + snapshot.asOfSeq, 0);

  const load = useCallback(() => {
    void client.getReviewPlan().then((next) => { setPlan(next); setUnavailable(false); }).catch(() => setUnavailable(true));
  }, [client]);
  useEffect(load, [load, revision]);
  useEffect(() => {
    const visible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [load]);

  const run = async (
    key: string,
    projectId: string,
    send: (commandId: string) => Promise<{ readonly outcome?: string; readonly message?: string }>,
    command: 'start' | 'quick',
  ) => {
    const commandId = pending.current?.key === key ? pending.current.commandId : newCommandId();
    pending.current = { key, commandId };
    setBusy(true);
    setMessage('');
    try {
      const receipt = await send(commandId);
      pending.current = null;
      setOpenExercise(null);
      if (receipt.outcome === 'no_eligible_review') setMessage(receipt.message ?? 'Nessuna review da fare ora.');
      else await onStarted(projectId);
    } catch (error) {
      const outcome = refusal(error);
      if (outcome) pending.current = null;
      if (outcome?.conflictType === 'exercise_answer_required' && outcome.factId) {
        setOpenExercise({ projectId, exerciseId: outcome.factId, command });
        setMessage('Hai un esercizio aperto nella sessione di studio: rispondi prima, oppure scegli «Non lo so».');
      } else if (outcome?.code === 'stale') setMessage('Il piano di oggi è cambiato: controlla la proposta aggiornata.');
      else if (outcome) setMessage('La review non è partita: riprova.');
      else setMessage('Comando non confermato: riprova.');
    } finally {
      setBusy(false);
      load();
    }
  };

  const start = (projectId: string, dontKnowExerciseId?: string) => {
    if (!plan) return;
    void run(`start:${projectId}:${plan.version}:${dontKnowExerciseId ?? ''}`, projectId, (commandId) => client.startReview(projectId, {
      commandId, expectedPlanVersion: plan.version, ...(dontKnowExerciseId ? { dontKnowExerciseId } : {}),
    }).then(() => ({})), 'start');
  };

  // The quick session belongs to the project at the head of the plan; with an empty queue the first project answers in words.
  const quickProjectId = plan?.projects.find((entry) => entry.status === 'proposed' && entry.items.length > 0)?.projectId ?? plan?.projects[0]?.projectId ?? projects[0]?.projectId ?? null;
  const quick = (dontKnowExerciseId?: string) => {
    if (!quickProjectId) return;
    void run(`quick:${quickProjectId}:${dontKnowExerciseId ?? ''}`, quickProjectId, (commandId) => client.startQuickReview(quickProjectId, {
      commandId, ...(dontKnowExerciseId ? { dontKnowExerciseId } : {}),
    }), 'quick');
  };

  // Sessions the learner can reach: the active and the suspended ones; a review session only while its review is still going.
  const open = [...snapshots.values()].flatMap((snapshot) => snapshot.focus.sessions
    .filter((session) => (session.status === 'active' || session.status === 'suspended')
      && (session.kind !== 'review' || (snapshot.review?.sessionId === session.sessionId && snapshot.review.status === 'started')))
    .map((session) => ({ projectId: snapshot.projectId, topic: snapshot.topic, nodeId: session.nodeId, kind: session.kind, status: session.status, sessionId: session.sessionId })));

  return (
    <section aria-label="Oggi" data-testid="today-plan">
      <h2>Oggi</h2>
      {unavailable && !plan && <p role="status">Il piano di oggi non è disponibile: riprova tra poco.</p>}
      {plan && (
        <>
          {plan.projects.length === 0 ? (
            <p data-testid="today-empty">
              {plan.emptyReason === 'no_exercises'
                ? 'Oggi nessuna review è pronta: mancano esercizi per gli obiettivi da ripassare.'
                : 'Oggi non c’è nessuna review da fare: la coda è vuota.'}
            </p>
          ) : (
            <>
              <p>{`Piano di oggi: circa ${minutes(plan.totalEstimatedSeconds)} min su ${minutes(plan.budgetSeconds)} min di tempo per le review.`}</p>
              <ul aria-label="Piano di oggi per progetto">
                {plan.projects.map((entry) => (
                  <li key={entry.projectId} data-testid={`today-project-${entry.projectId}`}>
                    <strong>{topicOf(entry.projectId)}</strong>
                    {entry.status === 'completed'
                      ? ' — review di oggi fatte'
                      : ` — ${reviewCount(entry.items.length)} · circa ${minutes(entry.estimatedSeconds)} min`}
                    {entry.status !== 'completed' && (
                      <button type="button" disabled={busy} aria-label={`Inizia la review di ${topicOf(entry.projectId)}`} onClick={() => start(entry.projectId)}>
                        {entry.status === 'started' ? 'Riprendi' : 'Inizia'}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
          {plan.quickReviewAvailable && quickProjectId && (
            <p>
              <button type="button" disabled={busy} onClick={() => quick()}>Sessione lampo · 2 min</button>
            </p>
          )}
          {openExercise && (
            <button type="button" disabled={busy} onClick={() => (openExercise.command === 'quick' ? quick(openExercise.exerciseId) : start(openExercise.projectId, openExercise.exerciseId))}>
              Rispondo «Non lo so» e inizio la review
            </button>
          )}
          {open.length > 0 && (
            <>
              <h3>Sessioni aperte</h3>
              <ul aria-label="Sessioni aperte o sospese">
                {open.map((session) => (
                  <li key={session.sessionId}>
                    {`${session.topic} — ${session.kind === 'review' ? 'review' : 'sessione di studio'} ${session.status === 'active' ? 'attiva' : 'sospesa'} sul nodo ${session.nodeId} `}
                    <a href={`#project-${session.projectId}`} aria-label={`Apri ${session.topic}`}>Apri</a>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      )}
      <p role="status" aria-live="polite" data-testid="today-status">{message}</p>
    </section>
  );
}
