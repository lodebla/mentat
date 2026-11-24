'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProjectSnapshot, ReviewMode, ReviewPlanView } from '@mentat/contract';
import { returnPlanSentence } from '@mentat/engine';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { ReturnPlanEditor } from './return-plan';

interface TodayProject {
  readonly projectId: string;
  readonly topic: string;
}

/** A command «Oggi» sends to open a review session: the plan's start, the quick session, or the continuation of a parent session. */
export type ReviewCommand =
  | { readonly kind: 'start' }
  | { readonly kind: 'quick' }
  | { readonly kind: 'continue'; readonly parentSessionId: string };

/** A session «Oggi» lists as open or suspended; a review session carries its mode and, when it can be resumed, the command that does. */
export interface OpenSession {
  readonly projectId: string;
  readonly topic: string;
  readonly nodeId: string;
  readonly status: 'active' | 'suspended';
  readonly sessionId: string;
  readonly mode: ReviewMode | null;
  readonly command: ReviewCommand | null;
}

const minutes = (seconds: number): number => Math.max(1, Math.ceil(seconds / 60));
const reviewCount = (count: number): string => (count === 1 ? '1 review' : `${count} review`);

/** How a review session of each mode is named in the list of open sessions, and in the name of its «Riprendi». */
const modeNames: Record<ReviewMode, { readonly noun: string; readonly suspended: string; readonly active: string; readonly resume: string }> = {
  ordinary: { noun: 'review', active: 'attiva', suspended: 'sospesa', resume: 'la review sospesa' },
  quick: { noun: 'sessione lampo', active: 'attiva', suspended: 'sospesa', resume: 'la sessione lampo' },
  voluntary: { noun: 'ripasso in più', active: 'attivo', suspended: 'sospeso', resume: 'il ripasso in più' },
};

function refusal(error: unknown): { readonly code: string; readonly conflictType: string | null; readonly factId: string | null } | null {
  if (!(error instanceof MentatApiError)) return null;
  const details = (error.details ?? {}) as { conflictType?: unknown; factId?: unknown };
  return { code: error.code, conflictType: typeof details.conflictType === 'string' ? details.conflictType : null, factId: typeof details.factId === 'string' ? details.factId : null };
}

/**
 * Sessions the learner can reach: the study sessions active or suspended, and the review sessions still going, whatever their mode. Those
 * of today's plan carry the command that resumes a suspended one (a continuation through its parent session); one left open on an earlier
 * day is not in today's plan and is only opened in its project.
 */
export function openSessions(snapshots: Iterable<Pick<ProjectSnapshot, 'projectId' | 'topic' | 'focus' | 'review'>>, plan: ReviewPlanView | null): OpenSession[] {
  return [...snapshots].flatMap((snapshot) => snapshot.focus.sessions.flatMap((session): readonly OpenSession[] => {
    if (session.status !== 'active' && session.status !== 'suspended') return [];
    const base = { projectId: snapshot.projectId, topic: snapshot.topic, nodeId: session.nodeId, status: session.status, sessionId: session.sessionId };
    if (session.kind !== 'review') return [{ ...base, mode: null, command: null }];
    const summary = plan?.sessions.find((entry) => entry.sessionId === session.sessionId);
    if (!summary) {
      const earlier = snapshot.review;
      return earlier?.sessionId === session.sessionId && earlier.status === 'started' ? [{ ...base, mode: earlier.mode, command: null }] : [];
    }
    if (summary.status !== 'active') return [];
    const command: ReviewCommand | null = summary.mode === 'ordinary' ? { kind: 'start' } : summary.mode === 'quick' ? { kind: 'quick' }
      : summary.parentSessionId ? { kind: 'continue', parentSessionId: summary.parentSessionId } : null;
    return [{ ...base, mode: summary.mode, command }];
  }));
}

/**
 * V04, «Oggi»: the plan of the day within the budget, grouped by project in the plan's order, with the number of reviews, the estimate
 * and «Inizia»; the quick session of two minutes on the project at the head of the plan; the sessions open or suspended, reachable, a
 * suspended review session resumed by the command of its mode; the empty queue, the reviews longer than the day's time and the missing
 * exercises said in words. No backlog, debt, score or streak. It reads the learner's plan and reads it again when the page turns visible
 * or a project fact moves, keeping only the latest reading; the session itself runs in the project, which every start leads to.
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
  const [openExercise, setOpenExercise] = useState<{ readonly projectId: string; readonly exerciseId: string; readonly command: ReviewCommand } | null>(null);
  const pending = useRef<{ readonly key: string; readonly commandId: string } | null>(null);
  // V10: «Modifica» opens the plan's editor in place; leaving it gives the focus back to «Modifica».
  const [editingPlan, setEditingPlan] = useState(false);
  const editPlanButton = useRef<HTMLButtonElement>(null);
  const wasEditingPlan = useRef(false);
  useEffect(() => {
    if (wasEditingPlan.current && !editingPlan) editPlanButton.current?.focus();
    wasEditingPlan.current = editingPlan;
  }, [editingPlan]);
  const topicOf = useCallback((projectId: string) => projects.find((project) => project.projectId === projectId)?.topic ?? 'Progetto', [projects]);
  // The facts of every project move the plan: its reading follows the sum of what the tab knows of them.
  const revision = [...snapshots.values()].reduce((sum, snapshot) => sum + snapshot.asOfSeq, 0);

  // Readings may answer out of order: only the latest one asked for is shown, so an older plan never replaces a newer one.
  const latestRequest = useRef(0);
  const load = useCallback(() => {
    const request = ++latestRequest.current;
    void client.getReviewPlan()
      .then((next) => { if (request === latestRequest.current) { setPlan(next); setUnavailable(false); } })
      .catch(() => { if (request === latestRequest.current) setUnavailable(true); });
  }, [client]);
  useEffect(load, [load, revision]);
  useEffect(() => {
    const visible = () => { if (document.visibilityState === 'visible') load(); };
    document.addEventListener('visibilitychange', visible);
    return () => document.removeEventListener('visibilitychange', visible);
  }, [load]);

  const send = (projectId: string, command: ReviewCommand, commandId: string, dontKnowExerciseId: string | undefined): Promise<{ readonly outcome?: string; readonly message?: string }> => {
    const consent = dontKnowExerciseId ? { dontKnowExerciseId } : {};
    if (command.kind === 'quick') return client.startQuickReview(projectId, { commandId, ...consent });
    if (command.kind === 'continue') return client.continueReview(projectId, { commandId, reviewSessionId: command.parentSessionId, ...consent });
    return client.startReview(projectId, { commandId, expectedPlanVersion: plan!.version, ...consent }).then(() => ({}));
  };

  const run = async (projectId: string, command: ReviewCommand, dontKnowExerciseId?: string) => {
    if (!plan) return;
    const target = command.kind === 'continue' ? command.parentSessionId : command.kind === 'start' ? String(plan.version) : '';
    const key = `${command.kind}:${projectId}:${target}:${dontKnowExerciseId ?? ''}`;
    const commandId = pending.current?.key === key ? pending.current.commandId : newCommandId();
    pending.current = { key, commandId };
    setBusy(true);
    setMessage('');
    try {
      const receipt = await send(projectId, command, commandId, dontKnowExerciseId);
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

  const quickProjectId = plan?.quickReviewProjectId;

  const open = openSessions(snapshots.values(), plan);

  return (
    <section aria-label="Oggi" data-testid="today-plan">
      <h2>Oggi</h2>
      {unavailable && !plan && <p role="status">Il piano di oggi non è disponibile: riprova tra poco.</p>}
      {plan && (
        <>
          {plan.returnPlan && (editingPlan ? (
            <section aria-label="Modifica il piano per le review">
              <ReturnPlanEditor client={client} initial={plan.returnPlan.text} submitLabel="Salva"
                onSaved={(text) => { setEditingPlan(false); setMessage(`Piano aggiornato: «${returnPlanSentence(text)}».`); load(); }}
                onCancel={() => setEditingPlan(false)} />
            </section>
          ) : (
            <p data-testid="today-return-plan">
              {`Il tuo piano: «${returnPlanSentence(plan.returnPlan.text)}». `}
              <button ref={editPlanButton} type="button" aria-label="Modifica il piano per le review" onClick={() => setEditingPlan(true)}>Modifica</button>
            </p>
          ))}
          {plan.projects.length === 0 ? (
            <p data-testid="today-empty">
              {plan.emptyReason === 'no_exercises'
                ? 'Oggi nessuna review è pronta: mancano esercizi per gli obiettivi da ripassare.'
                : plan.emptyReason === 'over_budget'
                  ? 'Oggi nessuna review entra nel tempo che hai scelto per le review.'
                  : 'Oggi non c’è nessuna review da fare: la coda è vuota.'}
            </p>
          ) : (
            <>
              <p>{`Piano di oggi: circa ${minutes(plan.totalEstimatedSeconds)} min su ${minutes(plan.budgetSeconds)} min di tempo per le review.`}</p>
              <ul aria-label="Piano di oggi per progetto">
                {plan.projects.map((entry) => {
                  const verb = entry.status === 'started' ? 'Riprendi' : 'Inizia';
                  return (
                    <li key={entry.projectId} data-testid={`today-project-${entry.projectId}`}>
                      <strong>{topicOf(entry.projectId)}</strong>
                      {entry.status === 'completed'
                        ? ' — review di oggi fatte'
                        : ` — ${reviewCount(entry.items.length)} · circa ${minutes(entry.estimatedSeconds)} min`}
                      {entry.status !== 'completed' && (
                        <button type="button" disabled={busy} aria-label={`${verb} la review di ${topicOf(entry.projectId)}`} onClick={() => void run(entry.projectId, { kind: 'start' })}>
                          {verb}
                        </button>
                      )}
                      {/* V07: the plan after a pause looks like any other; only the reason of its order is said. */}
                      {entry.status !== 'completed' && plan.reentry?.orderReason && plan.reentry.referenceProjectId === entry.projectId && (
                        <p data-testid={`today-order-reason-${entry.projectId}`}>{plan.reentry.orderReason}</p>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {quickProjectId && (
            <p>
              <button type="button" disabled={busy} onClick={() => void run(quickProjectId, { kind: 'quick' })}>Sessione lampo · 2 min</button>
            </p>
          )}
          {openExercise && (
            <button type="button" disabled={busy} onClick={() => void run(openExercise.projectId, openExercise.command, openExercise.exerciseId)}>
              Rispondo «Non lo so» e inizio la review
            </button>
          )}
          {open.length > 0 && (
            <>
              <h3>Sessioni aperte</h3>
              <ul aria-label="Sessioni aperte o sospese">
                {open.map((session) => {
                  const names = session.mode ? modeNames[session.mode] : null;
                  const described = names
                    ? `${names.noun} ${session.status === 'active' ? names.active : names.suspended}`
                    : `sessione di studio ${session.status === 'active' ? 'attiva' : 'sospesa'}`;
                  const command = session.status === 'suspended' ? session.command : null;
                  return (
                    <li key={session.sessionId}>
                      {`${session.topic} — ${described} sul nodo ${session.nodeId} `}
                      {names && command
                        ? <button type="button" disabled={busy} aria-label={`Riprendi ${names.resume} di ${session.topic}`} onClick={() => void run(session.projectId, command)}>Riprendi</button>
                        : <a href={`#project-${session.projectId}`} aria-label={`Apri ${session.topic}`}>Apri</a>}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </>
      )}
      <p role="status" aria-live="polite" data-testid="today-status">{message}</p>
    </section>
  );
}
