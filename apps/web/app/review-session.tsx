'use client';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ProjectSnapshot, ReviewPlanView, ReviewSessionView } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { ExplainAgain } from './assessment-panels';
import { ExercisePanel } from './exercise-panel';
import { EntryArtifacts } from './tutor-block';
import { ReviewNextStep, type ReviewNodeChoice } from './review-next-step';
import { notNowKey } from './today-plan';

/** «circa N min»: the estimate of the planned items still ahead, the current one included. */
function remainingMinutes(review: ReviewSessionView): number {
  const seconds = review.items
    .filter((item) => item.state === 'current' || item.state === 'evaluating' || item.state === 'pending')
    .reduce((sum, item) => sum + item.estimatedDurationSeconds, 0);
  return Math.max(1, Math.ceil(seconds / 60));
}

const conceptList = (titles: readonly string[]): string => (titles.length === 1 ? titles[0]! : `${titles.slice(0, -1).join(', ')} e ${titles.at(-1)!}`);

/**
 * V11: what the learner is told of the other reviews of a return once its samples are graded (V09): those placed within the horizon
 * come «nei prossimi giorni», those beyond it stay in the queue. Never a concept declared remembered on the strength of a sample.
 */
export function distributionSentences(comingTitles: readonly string[], deferredTitles: readonly string[]): string[] {
  return [
    ...(comingTitles.length > 0 ? [`Le altre review di ${conceptList(comingTitles)} arrivano nei prossimi giorni, nel tempo che hai scelto per le review.`] : []),
    ...(deferredTitles.length > 0 ? [`Altre review di ${conceptList(deferredTitles)} restano in coda e tornano quando c’è posto nel tempo per le review.`] : []),
  ];
}

function refusal(error: unknown): { readonly code: string; readonly conflictType: string | null; readonly factId: string | null } | null {
  if (!(error instanceof MentatApiError)) return null;
  const details = (error.details ?? {}) as { conflictType?: unknown; factId?: unknown };
  return { code: error.code, conflictType: typeof details.conflictType === 'string' ? details.conflictType : null, factId: typeof details.factId === 'string' ? details.factId : null };
}

const modeTitles = { ordinary: 'Review', quick: 'Sessione lampo', voluntary: 'Ripasso in più' } as const;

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
 * Until the plan is read its day is unknown: meanwhile a completed review whose session is the active one keeps its summary.
 */
export function reviewPanel(input: {
  readonly projectId: string; readonly review: ReviewSessionView | null | undefined; readonly plan: ReviewPlanView | null; readonly activeSessionId: string | null;
}): ReviewPanel {
  const { review, plan } = input;
  if (review?.status === 'started' && review.sessionId === input.activeSessionId) return { kind: 'in_progress', review };
  if (review?.status === 'completed' && (plan ? review.planDay === plan.planDay : review.sessionId === input.activeSessionId)) return { kind: 'summary', review };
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
export function ReviewSession({ snapshot, client, onReload, focusPlan, onChoose, notNow }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void; focusPlan?: ReviewPlanView | undefined; onChoose?: ReviewNodeChoice | undefined; notNow?: ReadonlySet<string> | undefined }) {
  const projectId = snapshot.projectId;
  const [plan, setPlan] = useState<ReviewPlanView | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [openExerciseId, setOpenExerciseId] = useState<string | null>(null);
  const [question, setQuestion] = useState('');
  // A command whose answer was lost is sent again with the same commandId; a refused one is settled.
  const pending = useRef<{ readonly key: string; readonly commandId: string } | null>(null);
  const panel = useRef<HTMLElement>(null);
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
  useEffect(() => { if (focusPlan) setPlan(focusPlan); }, [focusPlan]);
  useEffect(() => { if (focusPlan && plan === focusPlan) panel.current?.focus(); }, [focusPlan, plan]);

  const run = async (key: string, send: (commandId: string) => Promise<unknown>, refused: (conflictType: string | null, factId: string | null, code: string) => string) => {
    const commandId = pending.current?.key === key ? pending.current.commandId : newCommandId();
    pending.current = { key, commandId };
    setBusy(true);
    setMessage('');
    try {
      const result = await send(commandId);
      pending.current = null;
      // An offer with nothing eligible is no failure: it says so in words and creates nothing.
      if (typeof result === 'object' && result !== null && 'outcome' in result && result.outcome === 'no_eligible_review' && 'message' in result) setMessage(String(result.message));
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

  // «Ripassa ancora»: more review than the plan holds, started only by this choice.
  const reviewMore = (current: ReviewSessionView) => void run(`more:${current.sessionId}`,
    (commandId) => client.continueReview(projectId, { commandId, reviewSessionId: current.sessionId }),
    (conflictType, _factId, code) => {
      if (conflictType === 'exercise_answer_required') return 'Rispondi all’esercizio aperto, oppure scegli «Non lo so», prima di ripassare ancora.';
      if (conflictType === 'continuation_completed') return 'Hai già ripassato ancora da questa sessione: continua dall’ultima.';
      if (code === 'not_found') return 'Questa sessione di review non c’è più.';
      return 'Il ripasso in più non è partito: riprova.';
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

  // V05: between two trials the learner may talk with the Tutor, which explains or asks and never grades, skips or completes a trial.
  const ask = (current: ReviewSessionView) => {
    const text = question.trim();
    if (!text) return;
    void run(`ask:${current.sessionId}:${text}`,
      async (commandId) => { await client.sendTutorMessage(projectId, { commandId, sessionId: current.sessionId, expectedActivationVersion: snapshot.focus.activationVersion, text }); setQuestion(''); },
      (conflictType) => conflictType === 'exercise_answer_required' ? 'Rispondi prima al ripasso in corso: il Tutor aiuta fra una prova e l’altra.' : 'Il messaggio non è stato inviato: riprova.');
  };

  const concepts = snapshot.roadmap?.proposal?.concepts ?? [];
  const targets = snapshot.roadmap?.proposal?.targets ?? [];
  const title = (conceptId: string) => concepts.find((concept) => concept.id === conceptId)?.title ?? conceptId;
  const statement = (targetId: string) => targets.find((target) => target.id === targetId)?.statement ?? targetId;
  const shown = reviewPanel({ projectId, review, plan, activeSessionId: snapshot.focus.activeSessionId });
  const proposal = plan?.projects.find((entry) => entry.projectId === projectId) ?? null;
  const announcement = shown?.kind === 'in_progress' ? `Ripasso ${shown.review.position} di ${shown.review.items.length}.`
    : shown?.kind === 'summary' ? 'Review di oggi fatte.' : '';
  const notice = shown?.kind === 'in_progress' ? plan?.sessions.find((entry) => entry.sessionId === shown.review.sessionId)?.budgetNotice ?? null : null;
  let body: ReactNode = null;
  if (shown?.kind === 'in_progress') {
    const inProgress = shown.review;
    const current = inProgress.items[inProgress.position - 1];
    // With the offer the review stands before its next trial: the map shows the concept about to be reviewed.
    const highlighted = inProgress.explainAgain ? inProgress.items[inProgress.position] : current;
    const exercise = inProgress.currentExerciseId ? snapshot.exercises?.find((entry) => entry.exerciseId === inProgress.currentExerciseId) : undefined;
    const trialOpen = exercise && (exercise.phase === 'awaiting_answer' || exercise.phase === 'difficulty_pending' || exercise.phase === 'evaluating');
    const conversation = snapshot.conversation?.sessionId === inProgress.sessionId ? snapshot.conversation : undefined;
    body = <>
      <h3>{`${modeTitles[inProgress.mode]} · ${inProgress.position} di ${inProgress.items.length} · circa ${remainingMinutes(inProgress)} min`}</h3>
      {notice && <p>{notice}</p>}
      <ol aria-label="Mappa ridotta della review">
        {[...new Set(inProgress.items.map((item) => item.conceptId))].map((conceptId) => (
          <li key={conceptId} aria-current={conceptId === highlighted?.conceptId ? 'step' : undefined}>
            {conceptId === highlighted?.conceptId ? <strong>{title(conceptId)} (concetto in ripasso)</strong> : title(conceptId)}
          </li>
        ))}
      </ol>
      {exercise && <ExercisePanel key={exercise.exerciseId} exercise={exercise} client={client} />}
      {!trialOpen && <section aria-label="Conversazione fra le prove">
        {inProgress.explainAgain && <ExplainAgain offer={inProgress.explainAgain} snapshot={snapshot} client={client} onReload={onReload} showReply={false} ignore="passare al prossimo ripasso" />}
        {conversation && conversation.entries.length > 0 && <ol aria-label="Conversazione della review">
          {conversation.entries.map((entry) => <li key={entry.entryId}>
            <strong>{entry.author === 'tutor' ? 'Tutor' : 'Tu'}:</strong> {entry.text}
            {entry.artifacts && <EntryArtifacts artifacts={entry.artifacts} projectId={projectId} />}
          </li>)}
        </ol>}
        {conversation?.status === 'responding' && <p role="status">Il Tutor sta rispondendo…</p>}
        {onChoose && <ReviewNextStep snapshot={snapshot} review={inProgress} client={client} title={title} onChoose={onChoose} />}
        <form onSubmit={(event) => { event.preventDefault(); ask(inProgress); }}>
          <label>Chiedi al Tutor <textarea data-testid={`review-question-${projectId}`} value={question} onChange={(event) => setQuestion(event.target.value)} /></label>
          <button type="submit" data-testid={`review-question-send-${projectId}`} disabled={busy || !question.trim()}>Invia</button>
        </form>
      </section>}
      <button type="button" data-testid={`review-next-${projectId}`} disabled={busy || current?.state === 'current'} onClick={() => next(inProgress)}>Prossimo ripasso</button>
    </>;
  } else {
    // The plan's own review of the project can start whenever none of its reviews is going: also after a quick session or a
    // continuation, which hold no share of the plan.
    // V11: «Non ora» in «Oggi» hides the proposal here too, for this visit: the project is reached without passing through the review.
    const planStart = (proposal?.status === 'proposed' && !notNow?.has(notNowKey(plan!.planDay, projectId))) || proposal?.status === 'started' ? <>
      <button type="button" data-testid={`review-start-${projectId}`} disabled={busy} onClick={() => start()}>
        {proposal.status === 'started' ? 'Riprendi la review di oggi' : `Inizia la review · circa ${Math.max(1, Math.ceil(proposal.estimatedSeconds / 60))} min`}
      </button>
      {openExerciseId && <button type="button" data-testid={`review-start-dont-know-${projectId}`} disabled={busy} onClick={() => start(openExerciseId)}>Rispondo «Non lo so» e inizio la review</button>}
    </> : null;
    // V11: the other reviews of a return's concepts, spread by the graded samples (V09), said in words.
    const distributed = plan?.distributedReviews.find((entry) => entry.projectId === projectId);
    const distribution = distributed ? distributionSentences(distributed.conceptIds.map(title), distributed.deferredConceptIds.map(title)) : [];
    if (shown?.kind === 'summary') {
      const summary = shown.review;
      const group = (state: string) => summary.items.filter((item) => item.state === state);
      const groups = [['Verificati', group('verified')], ['Non misurati', group('not_measured')], ['Non fatti', group('not_done')]] as const;
      body = <>
        <section aria-label="Review di oggi fatte">
          <h3>Review di oggi fatte</h3>
          {groups.map(([label, items]) => items.length > 0 && <div key={label}>
            <h4>{label}</h4>
            <ul aria-label={label}>{items.map((item) => <li key={item.targetId}>{statement(item.targetId)}</li>)}</ul>
          </div>)}
          {group('verified').length === 0 && <p>Nessun obiettivo verificato in questa review.</p>}
          {summary.mode === 'ordinary' && distribution.map((sentence) => <p key={sentence}>{sentence}</p>)}
          <p id={`review-more-note-${projectId}`}>Ripassare ancora supera il tempo di review di oggi: lo scegli tu, nulla parte da solo.</p>
          <button type="button" data-testid={`review-more-${projectId}`} disabled={busy} aria-describedby={`review-more-note-${projectId}`} onClick={() => reviewMore(summary)}>Ripassa ancora</button>
          {activeReview?.resumeSession && (
            <button type="button" data-testid={`review-summary-resume-session-${projectId}`} disabled={busy} onClick={() => resume(activeReview)}>Riprendi la sessione su {title(activeReview.resumeSession.nodeId)}</button>
          )}
        </section>
        {summary.mode !== 'ordinary' && planStart}
      </>;
    } else if (planStart) {
      body = planStart;
    } else if (proposal?.status === 'completed') {
      body = <p>Review di oggi fatte.</p>;
    }
    // A sample graded late, on a day after the return's (after a Reviewer failure): the words come on the day of the distribution.
    if (shown?.kind !== 'summary' && !plan?.reentry && distribution.length > 0) {
      body = <>{body}{distribution.map((sentence) => <p key={sentence}>{sentence}</p>)}</>;
    }
  }
  if (!body && !message) return null;
  return (
    <section ref={panel} id={`review-${projectId}`} tabIndex={-1} aria-label={`Review di ${snapshot.topic}`} data-testid={`review-${projectId}`}>
      {body}
      {shown?.kind !== 'summary' && activeReview?.resumeSession && (
        <button type="button" data-testid={`review-resume-session-${projectId}`} disabled={busy} onClick={() => resume(activeReview)}>Riprendi la sessione su {title(activeReview.resumeSession.nodeId)}</button>
      )}
      <p role="status" aria-live="polite" data-testid={`review-status-${projectId}`}>{message || announcement}</p>
    </section>
  );
}
