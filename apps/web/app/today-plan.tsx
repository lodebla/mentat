'use client';

import { useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { ProjectSnapshot, ReviewMode, ReviewPlanView } from '@mentat/contract';
import { returnPlanSentence } from '@mentat/engine';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { ReturnPlanEditor } from './return-plan';
import { Icon } from './icons';
import { DotSeparated } from './ui';
import { BrowserTimeZoneSaved } from './time-zone-settings';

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

/**
 * V11: the ordinary title of a project's review card, «Review · System Design · 4 concetti · ~8 min», the same on a day after a pause:
 * the distinct concepts of the plan's items and the estimate rounded up. No days, missed reviews or backlog.
 */
export function reviewCardTitle(topic: string, entry: Pick<ReviewPlanView['projects'][number], 'items' | 'estimatedSeconds'>): string {
  const concepts = new Set(entry.items.map(({ conceptId }) => conceptId)).size;
  return `Review · ${topic} · ${concepts === 1 ? '1 concetto' : `${concepts} concetti`} · ~${minutes(entry.estimatedSeconds)} min`;
}

/** V11: «Non ora» hides a project's review of the plan day for this visit of the page only: no command, no fact, nothing stored. */
export const notNowKey = (planDay: string, projectId: string): string => `${planDay}:${projectId}`;

/**
 * V11: the cards «Oggi» shows in this visit, with their total and where the quick session stands: in the card of the project at the head
 * of the queue while its review is proposed and shown, otherwise below the plan, also after «Non ora» (the quick session is always on
 * offer). A started review is never hidden.
 */
export function todayCards(plan: ReviewPlanView, notNow: ReadonlySet<string>): {
  readonly cards: ReviewPlanView['projects']; readonly estimatedSeconds: number; readonly quickInCard: string | null; readonly quickOutside: boolean;
} {
  const cards = plan.projects.filter((entry) => entry.status !== 'proposed' || !notNow.has(notNowKey(plan.planDay, entry.projectId)));
  const quickCard = cards.find((entry) => entry.projectId === plan.quickReviewProjectId && entry.status === 'proposed');
  return {
    cards,
    estimatedSeconds: cards.reduce((sum, entry) => sum + entry.estimatedSeconds, 0),
    quickInCard: quickCard?.projectId ?? null,
    quickOutside: plan.quickReviewProjectId !== null && !quickCard,
  };
}

/** V11: a suspended study session is resumed from «Oggi»; an active one has nothing to resume and is opened in its project. */
export function studySessionControl(session: Pick<OpenSession, 'topic' | 'status'>): { readonly kind: 'resume' | 'open'; readonly label: string } {
  return session.status === 'suspended'
    ? { kind: 'resume', label: `Riprendi la sessione di studio di ${session.topic}` }
    : { kind: 'open', label: `Apri ${session.topic}` };
}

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
 * V04, «Oggi»: the plan of the day within the budget, grouped by project in the plan's order. V11: each proposal is an ordinary card,
 * on a return's day too: the title «Review · <tema> · <n> concetti · ~<m> min», the number of reviews, at most the reason of the order,
 * then «Inizia», «Sessione lampo» (head project) and «Non ora», which hides it for this visit only. The quick session of two minutes on
 * the project at the head of the queue; the sessions open or suspended, reachable, a suspended review session resumed by the command
 * of its mode and a suspended study session by «Riprendi»; the empty queue, the reviews longer than the day's time and the missing
 * exercises said in words. No backlog, debt, score or streak. It reads the learner's plan and reads it again when the page turns visible
 * or a project fact moves, keeping only the latest reading; the session itself runs in the project, which every start leads to.
 */
export function TodayPlan({ client, projects, snapshots, onStarted, notNow, onNotNow, onResumeStudy }: {
  client: MentatClient;
  projects: readonly TodayProject[];
  snapshots: ReadonlyMap<string, ProjectSnapshot>;
  onStarted: (projectId: string) => Promise<void>;
  /** The reviews hidden by «Non ora» in this visit (`notNowKey`). */
  notNow: ReadonlySet<string>;
  onNotNow: (key: string) => void;
  /**
   * Resumes a suspended study session of a project with the ordinary change of focus, never through the review; `onResumed` runs only
   * once the change is confirmed.
   */
  onResumeStudy: (projectId: string, nodeId: string, sessionId: string, onResumed: () => void) => void;
}) {
  const [plan, setPlan] = useState<ReviewPlanView | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [busy, setBusy] = useState(false);
  // Which command is in flight («start:<project>», «quick:<project>», …): its button shows the spinner.
  const [running, setRunning] = useState<string | null>(null);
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

  // Readings may answer out of order: only the latest one asked for is shown, so an older plan never replaces a newer one. The first
  // waits for the browser's zone at the account's first access (TZ), so the plan is dated in the learner's zone.
  const zoneSaved = useContext(BrowserTimeZoneSaved);
  const latestRequest = useRef(0);
  const load = useCallback(() => {
    const request = ++latestRequest.current;
    void zoneSaved.then(() => client.getReviewPlan())
      .then((next) => { if (request === latestRequest.current) { setPlan(next); setUnavailable(false); } })
      .catch(() => { if (request === latestRequest.current) setUnavailable(true); });
  }, [client, zoneSaved]);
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
    setRunning(dontKnowExerciseId ? 'dont-know' : `${command.kind}:${projectId}`);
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
      setRunning(null);
      load();
    }
  };

  const quickProjectId = plan?.quickReviewProjectId;
  // V11: a proposed review hidden by «Non ora» stays out of the page for this visit; the quick session stays on offer below the plan.
  const shown = plan ? todayCards(plan, notNow) : null;
  const todayHeading = useRef<HTMLHeadingElement>(null);
  const notNowFor = (projectId: string) => {
    onNotNow(notNowKey(plan!.planDay, projectId));
    setMessage(`Review di ${topicOf(projectId)} nascosta: torna alla prossima apertura di «Oggi». Il resto del tuo studio resta qui.`);
    // The card and its buttons leave the page: the focus stays in «Oggi», on its heading.
    todayHeading.current?.focus();
  };

  // V11: once a suspended study session is resumed its row shows «Apri» in place of «Riprendi»: the focus follows it there.
  const [resumedSession, setResumedSession] = useState<string | null>(null);
  useEffect(() => {
    if (!resumedSession) return;
    const control = document.querySelector<HTMLElement>(`[data-session-control="${resumedSession}"]`);
    if (control?.tagName === 'A') {
      control.focus();
      setResumedSession(null);
    }
  }, [resumedSession, snapshots]);

  const open = openSessions(snapshots.values(), plan);
  const inFlight = (key: string) => busy && running === key;
  // The learner's words for a node: its title in the project's roadmap, the id only when the roadmap does not name it.
  const nodeTitle = (projectId: string, nodeId: string) => snapshots.get(projectId)?.roadmap?.proposal?.concepts.find((concept) => concept.id === nodeId)?.title ?? nodeId;
  // The ordinary review of a project is already going (the plan says so, or the project does before the plan is read again).
  const live = (entry: ReviewPlanView['projects'][number]) => entry.status === 'started'
    || (entry.status === 'proposed' && snapshots.get(entry.projectId)?.review?.status === 'started' && snapshots.get(entry.projectId)?.review?.mode === 'ordinary');
  // Nothing left to start: the band stays one compact row (done and running reviews are short rows, the session itself is in the project).
  const compact = plan !== null && (plan.projects.length === 0 || shown!.cards.length === 0 || shown!.cards.every((entry) => entry.status === 'completed' || live(entry)));
  // The projects whose review the band shows as running: their active review session is not offered a second time under «Sessioni aperte».
  const liveProjects = new Set(shown?.cards.filter(live).map((entry) => entry.projectId) ?? []);
  const shownTwice = (session: OpenSession) => session.mode !== null && session.status === 'active' && liveProjects.has(session.projectId);
  // A review of the project (any mode) is going: the quick session is not offered on top of it, whatever the plan read last says.
  const reviewing = (projectId: string) => snapshots.get(projectId)?.review?.status === 'started' || liveProjects.has(projectId);
  const emptyHint = plan?.emptyReason === 'no_exercises'
    ? 'Gli esercizi si preparano mentre studi: ricontrolla più tardi.'
    : plan?.emptyReason === 'over_budget'
      ? 'Se hai due minuti, una sessione lampo prende uno o due ripassi.'
      : 'Studia un nodo del percorso: i ripassi compaiono qui quando servono.';

  return (
    <section id="today" className="card today" aria-label="Oggi" data-testid="today-plan" data-compact={compact || undefined}>
      <header className="card-header today-header">
        <div className="card-heading">
          <h2 ref={todayHeading} tabIndex={-1}>Oggi</h2>
          {plan && plan.projects.length > 0 && shown!.cards.length > 0 && (
            <p className="card-description">{`Piano di oggi: circa ${minutes(shown!.estimatedSeconds)} min su ${minutes(plan.budgetSeconds)} min di tempo per le review.`}</p>
          )}
        </div>
      </header>
      {unavailable && !plan && <p role="status">Il piano di oggi non è disponibile: riprova tra poco.</p>}
      {!plan && !unavailable && (
        <div className="today-loading" aria-hidden="true">
          <div className="skeleton" /><div className="skeleton" />
        </div>
      )}
      {plan && (
        <>
          {plan.returnPlan && (editingPlan ? (
            <section className="today-return-editor" aria-label="Modifica il piano per le review">
              <ReturnPlanEditor client={client} initial={plan.returnPlan.text} submitLabel="Salva"
                onSaved={(text) => { setEditingPlan(false); setMessage(`Piano aggiornato: «${returnPlanSentence(text)}».`); load(); }}
                onCancel={() => setEditingPlan(false)} />
            </section>
          ) : (
            <p className="today-return-plan" data-testid="today-return-plan">
              <Icon name="repeat" />
              <span className="today-return-text">{`Il tuo piano: «${returnPlanSentence(plan.returnPlan.text)}». `}</span>
              <button ref={editPlanButton} type="button" className="ghost small" data-testid="today-plan-edit-return-plan" aria-label="Modifica il piano per le review" onClick={() => setEditingPlan(true)}>Modifica</button>
            </p>
          ))}
          {plan.projects.length === 0 ? (
            <p className="today-empty-line" title={emptyHint}>
              <Icon name="check" />
              <strong className="today-empty-title">Niente da ripassare adesso</strong>{' '}
              <span className="today-empty-reason" data-testid="today-empty">
                {plan.emptyReason === 'no_exercises'
                  ? 'Oggi nessuna review è pronta: mancano esercizi per gli obiettivi da ripassare.'
                  : plan.emptyReason === 'over_budget'
                    ? 'Oggi nessuna review entra nel tempo che hai scelto per le review.'
                    : 'Oggi non c’è nessuna review da fare: la coda è vuota.'}
              </span>
            </p>
          ) : (
            shown!.cards.length > 0 && (
              <ul className="today-list" aria-label="Piano di oggi per progetto">
                {shown!.cards.map((entry) => {
                  const topic = topicOf(entry.projectId);
                  if (entry.status === 'completed') {
                    return (
                      <li key={entry.projectId} className="today-item" data-state="done" data-testid={`today-project-${entry.projectId}`}>
                        <span className="today-item-icon"><Icon name="check" /></span>
                        <span className="today-item-done"><strong>{topic}</strong> — review di oggi fatte</span>
                      </li>
                    );
                  }
                  const going = live(entry);
                  const verb = going ? 'Riprendi' : 'Inizia';
                  // V11: the ordinary card, on a day after a pause too: its title, the number of reviews (V04), at most the reason of the
                  // order, and the commands. A review already going is a short «in corso» row whose one command goes back to it.
                  return (
                    <li key={entry.projectId} className="today-item" data-state={going ? 'started' : entry.status} data-testid={`today-project-${entry.projectId}`}>
                      <span className="today-item-icon"><Icon name="repeat" /></span>
                      <div className="today-item-main">
                        <h3><DotSeparated text={reviewCardTitle(topic, entry)} /></h3>
                        <p className="today-item-meta">{`${entry.items.length} review`}{going && <span className="today-item-live"> · in corso</span>}</p>
                        {/* V07: the plan after a pause looks like any other; only the reason of its order is said. */}
                        {!going && plan.reentry?.orderReason && plan.reentry.referenceProjectId === entry.projectId && (
                          <p className="today-item-reason" data-testid={`today-order-reason-${entry.projectId}`}>{plan.reentry.orderReason}</p>
                        )}
                      </div>
                      <div className="today-card-actions">
                        <button type="button" className={going ? 'secondary' : 'primary'} data-testid={`today-plan-start-${entry.projectId}`} disabled={busy} aria-busy={inFlight(`start:${entry.projectId}`)}
                          aria-label={`${verb} la review di ${topic}`} onClick={() => void run(entry.projectId, { kind: 'start' })}>
                          {verb}
                        </button>
                        {!going && shown!.quickInCard === entry.projectId && (
                          <button type="button" data-testid={`today-plan-quick-${entry.projectId}`} disabled={busy} aria-busy={inFlight(`quick:${entry.projectId}`)}
                            onClick={() => void run(entry.projectId, { kind: 'quick' })}>Sessione lampo · 2 min</button>
                        )}
                        {!going && entry.status === 'proposed' && (
                          <button type="button" className="ghost" data-testid={`today-plan-not-now-${entry.projectId}`} aria-label={`Non ora: nascondi la review di ${topic} fino alla prossima apertura di «Oggi»`} onClick={() => notNowFor(entry.projectId)}>
                            Non ora
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )
          )}
          {quickProjectId && shown!.quickOutside && !reviewing(quickProjectId) && (
            <div className="today-quick">
              <span className="today-item-icon"><Icon name="bolt" /></span>
              <p className="today-quick-text">Uno o due ripassi rapidi, quando hai un momento.</p>
              <button type="button" data-testid={`today-plan-quick-outside-${quickProjectId}`} disabled={busy} aria-busy={inFlight(`quick:${quickProjectId}`)}
                onClick={() => void run(quickProjectId, { kind: 'quick' })}>Sessione lampo · 2 min</button>
            </div>
          )}
          {openExercise && (
            <div className="actions">
              <button type="button" className="primary" data-testid={`today-plan-dont-know-${openExercise.exerciseId}`} disabled={busy} aria-busy={inFlight('dont-know')}
                onClick={() => void run(openExercise.projectId, openExercise.command, openExercise.exerciseId)}>
                Rispondo «Non lo so» e inizio la review
              </button>
            </div>
          )}
          {open.length > 0 && (
            // The review already running in the band keeps its row for assistive tech only (the band says it and resumes it); with nothing
            // else open the block is read the same way.
            <div className={open.every(shownTwice) ? 'today-sessions visually-hidden' : 'today-sessions'}>
              <h3>Sessioni aperte</h3>
              <ul className="list-rows" aria-label="Sessioni aperte o sospese">
                {open.map((session) => {
                  const names = session.mode ? modeNames[session.mode] : null;
                  const described = names
                    ? `${names.noun} ${session.status === 'active' ? names.active : names.suspended}`
                    : `sessione di studio ${session.status === 'active' ? 'attiva' : 'sospesa'}`;
                  const command = session.status === 'suspended' ? session.command : null;
                  if (shownTwice(session)) {
                    return (
                      <li key={session.sessionId} data-status={session.status} className="visually-hidden">
                        {`${session.topic} — ${described} sul nodo «${nodeTitle(session.projectId, session.nodeId)}»`}
                      </li>
                    );
                  }
                  return (
                    <li key={session.sessionId} data-status={session.status}>
                      <span className="row-main">
                        <span className="row-title">{session.topic}</span>
                        <span className="row-meta"><span className="visually-hidden"> — </span>{`${described} sul nodo «${nodeTitle(session.projectId, session.nodeId)}» `}</span>
                      </span>
                      {names && command
                        ? <button type="button" className="small" data-testid={`today-session-resume-${session.sessionId}`} disabled={busy} aria-busy={inFlight(`${command.kind}:${session.projectId}`)}
                          aria-label={`Riprendi ${names.resume} di ${session.topic}`} onClick={() => void run(session.projectId, command)}>Riprendi</button>
                        : names
                          ? <a className="today-link-button" href={`#project-${session.projectId}`} data-testid={`today-session-open-${session.sessionId}`} aria-label={`Apri ${session.topic}`}>Apri</a>
                          // V11: a suspended study session is resumed from «Oggi», never through the review; an active one is opened.
                          : studySessionControl(session).kind === 'resume'
                            ? <button type="button" className="small" data-testid={`today-session-resume-${session.sessionId}`} disabled={busy} data-session-control={session.sessionId} aria-label={studySessionControl(session).label}
                              onClick={() => onResumeStudy(session.projectId, session.nodeId, session.sessionId, () => setResumedSession(session.sessionId))}>Riprendi</button>
                            : <a className="today-link-button" href={`#project-${session.projectId}`} data-testid={`today-session-open-${session.sessionId}`} data-session-control={session.sessionId} aria-label={studySessionControl(session).label}>Apri</a>}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </>
      )}
      <p role="status" aria-live="polite" data-testid="today-status">{message}</p>
    </section>
  );
}
