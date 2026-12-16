'use client';

import { useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ProjectSnapshot, ReviewPlanView, ReviewSessionView } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { ExplainAgain } from './assessment-panels';
import { ExercisePanel } from './exercise-panel';
import { EntryArtifacts } from './tutor-block';
import { ReviewNextStep, type ReviewNodeChoice } from './review-next-step';
import { DotSeparated, EmptyState } from './ui';
import { Icon } from './icons';
import { notNowKey } from './today-plan';
import { BrowserTimeZoneSaved } from './time-zone-settings';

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
    ...(comingTitles.length > 0 ? [`Gli altri ripassi di ${conceptList(comingTitles)} arrivano nei prossimi giorni, nel tempo che hai scelto per il ripasso.`] : []),
    ...(deferredTitles.length > 0 ? [`Altri ripassi di ${conceptList(deferredTitles)} restano in coda e tornano quando c’è posto nel tempo per il ripasso.`] : []),
  ];
}

function refusal(error: unknown): { readonly code: string; readonly conflictType: string | null; readonly factId: string | null } | null {
  if (!(error instanceof MentatApiError)) return null;
  const details = (error.details ?? {}) as { conflictType?: unknown; factId?: unknown };
  return { code: error.code, conflictType: typeof details.conflictType === 'string' ? details.conflictType : null, factId: typeof details.factId === 'string' ? details.factId : null };
}

const modeTitles = { ordinary: 'Ripasso', quick: 'Sessione lampo', voluntary: 'Ripasso in più' } as const;

const refusalMessages: Record<string, string> = {
  exercise_difficulty_required: 'Chiudi la domanda sulla difficoltà prima di passare al prossimo ripasso.',
  review_completed: 'Il ripasso di oggi di questo progetto è già fatto.',
  review_budget_exceeded: 'Il tempo per il ripasso di oggi è esaurito.',
  review_not_planned: 'Il piano di oggi non propone un ripasso per questo progetto.',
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
 * «Ripasso · 2 di 4 · circa 4 min», the reduced map with the current node, the current exercise and «Prossimo ripasso»; at the end
 * «Ripasso di oggi fatto», in words. Every command carries its commandId and the state shown is the confirmed one, never assumed.
 */
export function ReviewSession({ snapshot, client, onReload, focusPlan, onChoose, notNow }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void; focusPlan?: ReviewPlanView | undefined; onChoose?: ReviewNodeChoice | undefined; notNow?: ReadonlySet<string> | undefined }) {
  const projectId = snapshot.projectId;
  const [plan, setPlan] = useState<ReviewPlanView | null>(null);
  const [busy, setBusy] = useState(false);
  // The kind of command in flight («start», «next», «more», «resume», «ask»): only its button shows the work.
  const [working, setWorking] = useState('');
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
  // TZ: at the account's first access the plan waits for the browser's zone, so it is dated in the learner's zone.
  const zoneSaved = useContext(BrowserTimeZoneSaved);
  const loadPlan = useCallback(() => {
    const reading = ++planReading.current;
    void zoneSaved.then(() => client.getReviewPlan())
      .then((loaded) => { if (reading === planReading.current) setPlan(loaded); })
      .catch(() => { if (reading === planReading.current) setPlan(null); });
  }, [client, zoneSaved]);
  useEffect(loadPlan, [loadPlan, snapshot.asOfSeq]);
  useEffect(() => { if (focusPlan) setPlan(focusPlan); }, [focusPlan]);
  useEffect(() => { if (focusPlan && plan === focusPlan) panel.current?.focus(); }, [focusPlan, plan]);

  const run = async (key: string, send: (commandId: string) => Promise<unknown>, refused: (conflictType: string | null, factId: string | null, code: string) => string) => {
    const commandId = pending.current?.key === key ? pending.current.commandId : newCommandId();
    pending.current = { key, commandId };
    setBusy(true);
    setWorking(key.slice(0, key.indexOf(':')));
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
      return (conflictType && refusalMessages[conflictType]) ?? 'Il ripasso non è partito: riprova.';
    });
  };

  const next = (current: ReviewSessionView) => void run(`next:${current.reviewId}:${current.version}`,
    (commandId) => client.nextReview(projectId, { commandId, reviewId: current.reviewId, expectedVersion: current.version }),
    (conflictType, _factId, code) => {
      if (conflictType === 'exercise_answer_required') return 'Rispondi al ripasso corrente, oppure scegli «Non lo so», prima di passare al prossimo.';
      if (code === 'stale') return 'Il ripasso è già andato avanti in un’altra scheda.';
      return (conflictType && refusalMessages[conflictType]) ?? 'Il prossimo ripasso non è partito: riprova.';
    });

  // «Ripassa ancora»: more review than the plan holds, started only by this choice.
  const reviewMore = (current: ReviewSessionView) => void run(`more:${current.sessionId}`,
    (commandId) => client.continueReview(projectId, { commandId, reviewSessionId: current.sessionId }),
    (conflictType, _factId, code) => {
      if (conflictType === 'exercise_answer_required') return 'Rispondi all’esercizio aperto, oppure scegli «Non lo so», prima di ripassare ancora.';
      if (conflictType === 'continuation_completed') return 'Hai già ripassato ancora da questa sessione: continua dall’ultima.';
      if (code === 'not_found') return 'Questa sessione di ripasso non c’è più.';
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
    : shown?.kind === 'summary' ? 'Ripasso di oggi fatto.' : '';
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
      {/* The running review is a focused sheet: one sticky row with its position, progress and the way back to the study session. */}
      <div className="review-head">
        <div className="review-head-bar">
          <h3><DotSeparated text={`${modeTitles[inProgress.mode]} · ${inProgress.position} di ${inProgress.items.length} · circa ${remainingMinutes(inProgress)} min`} /></h3>
          {activeReview?.resumeSession && <button type="button" className="ghost small" data-testid={`review-resume-session-${projectId}`} disabled={busy} aria-busy={busy && working === 'resume'} onClick={() => resume(activeReview)}>Riprendi la sessione su {title(activeReview.resumeSession.nodeId)}</button>}
          <progress className="review-progress" max={Math.max(1, inProgress.items.length)} value={inProgress.position} aria-hidden="true" />
        </div>
        <ol className="review-steps" aria-label="Mappa ridotta del ripasso">
          {[...new Set(inProgress.items.map((item) => item.conceptId))].map((conceptId) => (
            <li key={conceptId} aria-current={conceptId === highlighted?.conceptId ? 'step' : undefined}>
              {conceptId === highlighted?.conceptId ? <strong>{title(conceptId)} (nodo in ripasso)</strong> : title(conceptId)}
            </li>
          ))}
        </ol>
        {notice && <p className="review-notice"><Icon name="clock" />{notice}</p>}
      </div>
      {exercise && <ExercisePanel key={exercise.exerciseId} exercise={exercise} client={client} />}
      {!trialOpen && <section className="review-between" aria-label="Conversazione fra le prove">
        {inProgress.explainAgain && <ExplainAgain offer={inProgress.explainAgain} snapshot={snapshot} client={client} onReload={onReload} showReply={false} ignore="passare al prossimo ripasso" />}
        {conversation && conversation.entries.length > 0 && <ol className="review-chat" aria-label="Conversazione del ripasso">
          {conversation.entries.map((entry) => <li key={entry.entryId} data-author={entry.author}>
            <strong>{entry.author === 'tutor' ? 'Tutor' : 'Tu'}:</strong> {entry.text}
            {entry.artifacts && <EntryArtifacts artifacts={entry.artifacts} projectId={projectId} />}
          </li>)}
        </ol>}
        {conversation?.status === 'responding' && <p role="status" className="tutor-typing"><span className="tutor-typing-dots" aria-hidden="true"><i /><i /><i /></span>Il Tutor sta rispondendo…</p>}
        {onChoose && <ReviewNextStep snapshot={snapshot} review={inProgress} client={client} title={title} onChoose={onChoose} />}
        <form className="review-ask" onSubmit={(event) => { event.preventDefault(); ask(inProgress); }}>
          <label>Chiedi al Tutor <textarea data-testid={`review-question-${projectId}`} rows={2} value={question} onChange={(event) => setQuestion(event.target.value)} /></label>
          <button type="submit" data-testid={`review-question-send-${projectId}`} disabled={busy || !question.trim()} aria-busy={busy && working === 'ask'}>Invia</button>
        </form>
      </section>}
      <div className="review-bar">
        <button type="button" className="primary large" data-testid={`review-next-${projectId}`} disabled={busy || current?.state === 'current'} aria-busy={busy && working === 'next'} onClick={() => next(inProgress)}>Prossimo ripasso<Icon name="arrowRight" /></button>
      </div>
    </>;
  } else {
    // The plan's own review of the project can start whenever none of its reviews is going: also after a quick session or a
    // continuation, which hold no share of the plan.
    // V11: «Non ora» in «Oggi» hides the proposal here too, for this visit: the project is reached without passing through the review.
    const planStart = (proposal?.status === 'proposed' && !notNow?.has(notNowKey(plan!.planDay, projectId))) || proposal?.status === 'started' ? <div className="review-start">
      <span className="review-start-icon" aria-hidden="true"><Icon name="repeat" size={20} /></span>
      <div className="actions">
        <button type="button" className="primary large" data-testid={`review-start-${projectId}`} disabled={busy} aria-busy={busy && working === 'start'} onClick={() => start()}>
          {proposal.status === 'started' ? 'Riprendi il ripasso di oggi' : `Inizia il ripasso · circa ${Math.max(1, Math.ceil(proposal.estimatedSeconds / 60))} min`}
        </button>
        {openExerciseId && <button type="button" className="large" data-testid={`review-start-dont-know-${projectId}`} disabled={busy} onClick={() => start(openExerciseId)}>Rispondo «Non lo so» e inizio il ripasso</button>}
      </div>
    </div> : null;
    // V11: the other reviews of a return's concepts, spread by the graded samples (V09), said in words.
    const distributed = plan?.distributedReviews.find((entry) => entry.projectId === projectId);
    const distribution = distributed ? distributionSentences(distributed.conceptIds.map(title), distributed.deferredConceptIds.map(title)) : [];
    if (shown?.kind === 'summary') {
      const summary = shown.review;
      const outcomes = new Map<string, 'pass' | 'partial' | 'fail'>();
      for (const exercise of snapshot.exercises ?? []) {
        if (exercise.phase === 'evaluated' && exercise.sessionId === summary.sessionId) outcomes.set(exercise.exerciseId, exercise.evidence.outcome);
      }
      const verified: string[] = [];
      const revisit: string[] = [];
      const unmeasured: string[] = [];
      const skipped: string[] = [];
      for (const item of summary.items) {
        const outcome = item.exerciseId && outcomes.get(item.exerciseId);
        if (item.state === 'not_done') skipped.push(item.targetId);
        else if (item.state !== 'verified' || !outcome) unmeasured.push(item.targetId);
        else if (outcome === 'pass') verified.push(item.targetId);
        else revisit.push(item.targetId);
      }
      const groups = [['Verificati', verified, 'success'], ['Da riprendere', revisit, 'warning'], ['Non misurati', unmeasured, 'neutral'], ['Non fatti', skipped, 'neutral']] as const;
      body = <>
        <section className="review-summary" aria-label="Ripasso di oggi fatto">
          <h3><Icon name="success" />Ripasso di oggi fatto</h3>
          <div className="review-groups">
            {groups.map(([label, items, tone]) => items.length > 0 && <div key={label} className="review-group">
              <h4><span className="status-dot" data-tone={tone} aria-hidden="true" />{label}</h4>
              <ul className="list-rows" aria-label={label}>{items.map((targetId) => <li key={targetId}>{statement(targetId)}</li>)}</ul>
            </div>)}
          </div>
          {revisit.length > 0 && <p className="muted">Per gli obiettivi da riprendere, prova a spiegare la risposta a parole tue prima di rileggerla.</p>}
          {verified.length + revisit.length === 0 && <p className="muted">Nessun obiettivo misurato in questo ripasso.</p>}
          {summary.mode === 'ordinary' && distribution.map((sentence) => <p key={sentence} className="review-distribution">{sentence}</p>)}
          <div className="actions">
            {activeReview?.resumeSession && (
              <button type="button" className="primary" data-testid={`review-summary-resume-session-${projectId}`} disabled={busy} aria-busy={busy && working === 'resume'} onClick={() => resume(activeReview)}>Riprendi la sessione su {title(activeReview.resumeSession.nodeId)}</button>
            )}
            <button type="button" data-testid={`review-more-${projectId}`} disabled={busy} aria-busy={busy && working === 'more'} aria-describedby={`review-more-note-${projectId}`} onClick={() => reviewMore(summary)}><Icon name="repeat" />Ripassa ancora</button>
          </div>
          <p className="review-more-note" id={`review-more-note-${projectId}`}>Ripassare ancora supera il tempo per il ripasso di oggi: lo scegli tu, nulla parte da solo.</p>
        </section>
        {summary.mode !== 'ordinary' && planStart}
      </>;
    } else if (planStart) {
      body = planStart;
    } else if (proposal?.status === 'completed') {
      body = <p className="review-done"><Icon name="success" />Ripasso di oggi fatto.</p>;
    }
    // A sample graded late, on a day after the return's (after a Reviewer failure): the words come on the day of the distribution.
    if (shown?.kind !== 'summary' && !plan?.reentry && distribution.length > 0) {
      body = <>{body}{distribution.map((sentence) => <p key={sentence} className="review-distribution">{sentence}</p>)}</>;
    }
  }
  // Nothing due: a plain note (no region, id or test id), so the review section itself stays absent.
  if (!body && !message) return plan ? <div className="review-empty"><EmptyState icon="repeat" title="Niente da ripassare per questo progetto">
    <p>I ripassi compaiono qui dopo che hai studiato dei nodi, quando arriva il momento di ripassarli.</p>
  </EmptyState></div> : null;
  return (
    <section ref={panel} className="review-session" id={`review-${projectId}`} tabIndex={-1} aria-label={`Ripasso di ${snapshot.topic}`} data-testid={`review-${projectId}`} data-review-running={shown?.kind === 'in_progress' || undefined}>
      {body}
      {shown?.kind !== 'summary' && shown?.kind !== 'in_progress' && activeReview?.resumeSession && (
        <div className="actions"><button type="button" data-testid={`review-resume-session-${projectId}`} disabled={busy} aria-busy={busy && working === 'resume'} onClick={() => resume(activeReview)}>Riprendi la sessione su {title(activeReview.resumeSession.nodeId)}</button></div>
      )}
      {/* The position or the end of the review is already on screen (heading, summary): the announcement is for assistive tech only; a message stays visible. */}
      <p role="status" aria-live="polite" className={message ? undefined : 'visually-hidden'} data-testid={`review-status-${projectId}`}>{message || announcement}</p>
    </section>
  );
}
