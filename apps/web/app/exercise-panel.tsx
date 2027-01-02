'use client';

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { ContestEvaluationRequest, ExerciseAnswer, ExerciseView, LearnerExerciseItem, PerceivedDifficultyChoice, SubmitExerciseAnswerRequest } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { criterionQuote, type ExerciseItem } from '@mentat/engine';
import { exerciseFocus, offCriterionQuotes } from '../src/lib/exercise-focus';
import { NumberedCode } from './code-citations';
import { Disclosure, Spinner } from './ui';
import { Icon } from './icons';
import { InlineMarkdown, TutorMarkdown, leadParagraph } from './tutor-markdown';

export function ExerciseMaterial({ item }: { item: LearnerExerciseItem }) {
  return <>
      {item.instruction && <p className="exercise-instruction">{item.instruction}</p>}
      {item.codeExcerpts && <section className="exercise-material" aria-label="Codice citato" data-testid="exercise-code-excerpts">
        {item.codeExcerpts.map((excerpt) => <figure key={`${excerpt.path}:${excerpt.startLine}`} style={{ marginInline: 0, minWidth: 0 }}>
          <figcaption>{excerpt.path}:{excerpt.startLine}–{excerpt.endLine}</figcaption>
          <NumberedCode content={excerpt.content} startLine={excerpt.startLine} />
        </figure>)}
      </section>}
      {item.artifacts && <section className="exercise-material" aria-label="Materiale dell'esercizio" data-testid="exercise-artifacts">
        {item.artifacts.map((artifact, index) => artifact.svg && !/<(?:a|image|script|foreignObject)\b|\bon\w+\s*=/i.test(artifact.svg)
          ? <figure key={index} className="static-artifact" style={{ marginInline: 0, maxWidth: '100%' }}>
            <div role="img" aria-label={artifact.semanticSummary ?? artifact.goal} style={{ maxWidth: '100%', overflowX: 'auto' }} dangerouslySetInnerHTML={{ __html: artifact.svg }} />
            <figcaption>{artifact.semanticSummary ?? artifact.goal}</figcaption>
          </figure>
          : <p key={index}>{artifact.semanticSummary ?? artifact.goal}</p>)}
      </section>}
  </>;
}

function answerText(item: LearnerExerciseItem, response: Record<string, unknown>): string {
  if (response.type === 'open_short') return String(response.text ?? '');
  if (response.type === 'multiple_choice') return (response.selectedOptionIds as string[]).map((id) => item.options?.find((option) => option.id === id)?.text ?? id).join(', ');
  if (response.type === 'true_false') return item.options?.find((option) => option.id === response.selectedOptionId)?.text ?? '';
  if (response.type === 'completion') return (response.answers as { spaceId: string; value: string }[]).map(({ spaceId, value }) => item.spaces?.find((space) => space.id === spaceId)?.options?.find((option) => option.id === value)?.text ?? value).join('; ');
  return (response.pairs as { leftId: string; rightId: string }[]).map(({ leftId, rightId }) => `${item.leftItems?.find((option) => option.id === leftId)?.text}: ${item.rightOptions?.find((option) => option.id === rightId)?.text}`).join('; ');
}

function solutionLines(item: ExerciseItem) {
  if (item.type !== 'multiple_choice' && item.type !== 'true_false') return [];
  if (item.type === 'multiple_choice' && item.options.filter((option) => option.correct).length > 1) {
    return item.options.map(({ id, text, correct }) => ({ id, text: `${text} — ${correct ? 'corretta' : 'errata'}` }));
  }
  return item.options.filter((option) => option.correct);
}

function elementResults(item: ExerciseItem, answer: ExerciseAnswer) {
  const response = answer.kind === 'answer' ? answer.response : {};
  const omitted = answer.kind === 'dont_know' ? 'Non lo so' : 'Non risposta';
  if (item.type === 'matching') {
    const pairs = (response.pairs ?? []) as { leftId: string; rightId: string }[];
    return item.leftItems.map((left) => {
      const selectedId = pairs.find(({ leftId }) => leftId === left.id)?.rightId;
      return { id: left.id, label: left.text,
        answer: item.rightOptions.find(({ id }) => id === selectedId)?.text ?? omitted,
        solution: item.rightOptions.find(({ id }) => id === left.correctOptionId)!.text };
    });
  }
  if (item.type === 'completion') {
    const answers = (response.answers ?? []) as { spaceId: string; value: string }[];
    return item.spaces.map((space) => {
      const value = answers.find(({ spaceId }) => spaceId === space.id)?.value;
      return { id: space.id, label: `Spazio ${space.id}`,
        answer: value?.trim() ? space.options?.find(({ id }) => id === value)?.text ?? value : omitted,
        solution: space.acceptedAnswers.join(' / ') };
    });
  }
  return [];
}

/** An open answer's criteria with the reviewer's verdict: met or not, with the words of the answer that meet it; met by an earlier answer; or never asked by the question. */
function openCriteria(item: ExerciseItem, evidence: { criteria: readonly { id: string; met: boolean }[]; detail?: Record<string, unknown> | undefined }, kept: readonly string[]) {
  if (item.type !== 'open_short') return [];
  return item.evaluation.criteria.map(({ id, text }) => {
    const graded = evidence.criteria.find((entry) => entry.id === id);
    const state = kept.includes(id) ? 'kept' as const : !graded ? 'not_asked' as const : graded.met ? 'met' as const : 'unmet' as const;
    return { id, text, state, met: graded?.met === true, quote: criterionQuote(evidence.detail, id) };
  });
}

/** The draft kept by «La domanda non è chiara»: open text as is, closed selections as JSON. */
function restoredDraft(exercise: ExerciseView): { selected: string[]; values: Record<string, string>; text: string } {
  const draft = exercise.phase === 'awaiting_answer' ? exercise.draft : undefined;
  if (draft === undefined || !exercise.item) return { selected: [], values: {}, text: '' };
  if (exercise.item.type === 'open_short') return { selected: [], values: {}, text: draft };
  try {
    const parsed = JSON.parse(draft) as { selected?: string[]; values?: Record<string, string> };
    return { selected: parsed.selected ?? [], values: parsed.values ?? {}, text: '' };
  } catch { return { selected: [], values: {}, text: '' }; }
}

/** Same content whatever the order of the keys: the server keeps one answer per administration and compares them this way. */
const stable = (value: unknown): string => JSON.stringify(value, (_key, entry: unknown) =>
  entry && typeof entry === 'object' && !Array.isArray(entry) ? Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b))) : entry);
const draftDiscarded = 'La tua bozza è stata scartata. Resta valida la prima consegna, compresa l’eventuale stima.';

/**
 * `showQuestion`: the item's prompt is repeated above a verdict or the difficulty question (the resumed outcome, opened on its own).
 * `focusOnOpen`: false for a past outcome listed in a page (the node's detail): it is a record, so it does not take the focus, and the
 * page does not open scrolled to it. A change of phase still moves the focus.
 * `onAnswered`: called once the answer is accepted, with the answer sent.
 */
export function ExercisePanel({ exercise, client, providerBusy, showQuestion = false, focusOnOpen = true, onAnswered, requiredLevel }: {
  exercise: ExerciseView; client: MentatClient; providerBusy?: string | undefined; showQuestion?: boolean; focusOnOpen?: boolean;
  onAnswered?: (answer: ExerciseAnswer) => void; requiredLevel?: number | undefined;
}) {
  const item = exercise.item;
  const [initial] = useState(() => restoredDraft(exercise));
  const [selected, setSelected] = useState<string[]>(initial.selected);
  const [values, setValues] = useState<Record<string, string>>(initial.values);
  const [text, setText] = useState(initial.text);
  const [busy, setBusy] = useState(false);
  // Which control started the work in flight, so that control alone shows the spinner.
  const [working, setWorking] = useState('');
  const [message, setMessage] = useState('');
  const [prepared, setPrepared] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const difficultyGroup = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const confidenceHint = useId();
  const [confidence, setConfidence] = useState<NonNullable<SubmitExerciseAnswerRequest['confidence']>>('skip');
  const answerCommand = useRef<SubmitExerciseAnswerRequest | null>(null);
  const submittedHere = useRef(false);
  const contestCommand = useRef<ContestEvaluationRequest | null>(null);
  const [contesting, setContesting] = useState(false);
  const [reason, setReason] = useState('');
  const difficultyCommand = useRef<{ commandId: string; exerciseId: string; choice: PerceivedDifficultyChoice } | null>(null);
  const clarificationCommand = useRef<{ commandId: string; exerciseId: string; question: string; draft: string } | null>(null);
  // Read when the panel opens only: what it is told later does not change whether its opening took the focus.
  const [quietOpen] = useState(!focusOnOpen);
  const opened = useRef(false);
  useEffect(() => {
    const first = !opened.current;
    opened.current = true;
    if (first && quietOpen) return;
    (exercise.phase === 'difficulty_pending' ? difficultyGroup : heading).current?.focus();
  }, [exercise.phase, quietOpen]);
  useEffect(() => {
    if (exercise.phase !== 'evaluating') return;
    const start = Date.now();
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [exercise.phase]);
  if (!item) return null;
  const hasAnswer = item.type === 'multiple_choice' || item.type === 'true_false' ? selected.length > 0
    : item.type === 'open_short' ? text.trim().length > 0 : Object.values(values).some((value) => value.trim().length > 0);
  const response: Record<string, unknown> = item.type === 'multiple_choice' ? { type: item.type, selectedOptionIds: selected }
    : item.type === 'true_false' ? { type: item.type, selectedOptionId: selected[0] }
    : item.type === 'completion' ? { type: item.type, answers: Object.entries(values).filter(([, value]) => value.trim()).map(([spaceId, value]) => ({ spaceId, value })) }
    : item.type === 'matching' ? { type: item.type, pairs: Object.entries(values).filter(([, value]) => value).map(([leftId, rightId]) => ({ leftId, rightId })) }
    : { type: item.type, text };
  const asksConfidence = exercise.phase === 'awaiting_answer' && exercise.selfAssessment === 'confidence';
  async function submit(answer: ExerciseAnswer) {
    if (busy) return;
    setBusy(true); setWorking(answer.kind); setMessage('');
    const estimate = answer.kind === 'answer' && asksConfidence ? confidence : undefined;
    const prior = answerCommand.current;
    const command = prior && prior.exerciseId === exercise.exerciseId && prior.confidence === estimate && stable(prior.answer) === stable(answer)
      ? prior : { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer, ...(estimate === undefined ? {} : { confidence: estimate }) };
    answerCommand.current = command;
    submittedHere.current = true;
    try { await client.submitExerciseAnswer(exercise.projectId, command); answerCommand.current = null; onAnswered?.(answer); }
    catch (error) {
      submittedHere.current = false;
      if (error instanceof MentatApiError && error.status < 500) answerCommand.current = null;
      setMessage(error instanceof MentatApiError && error.status === 409 ? draftDiscarded : 'Risposta non inviata. Riprova.');
    } finally { setBusy(false); }
  }
  async function contest(form: HTMLFormElement) {
    if (busy) return;
    setBusy(true); setWorking('contest'); setMessage('');
    // A retry after an uncertain outcome reuses the same command, so the contestation is applied once.
    const ids = new FormData(form).getAll('unrequestedCriterionIds').map(String);
    const command = contestCommand.current ?? { commandId: newCommandId(), exerciseId: exercise.exerciseId,
      ...(reason.trim() ? { reason: reason.trim() } : {}), ...(ids.length ? { unrequestedCriterionIds: ids } : {}) };
    contestCommand.current = command;
    try { await client.contestEvaluation(exercise.projectId, command); contestCommand.current = null; setContesting(false); }
    catch (error) {
      if (error instanceof MentatApiError && error.status < 500) contestCommand.current = null;
      setMessage('Contestazione non inviata. Riprova.');
    } finally { setBusy(false); }
  }
  async function retryReply(replyId: string) {
    if (busy) return;
    setBusy(true); setWorking('reply'); setMessage('');
    try { await client.retryContestationReply(exercise.projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, replyId }); }
    catch (error) {
      setMessage(error instanceof MentatApiError && error.status === 409
        ? 'Questa richiesta non è più disponibile. Riapri la prova per vedere lo stato attuale.' : 'Richiesta non inviata. La contestazione resta valida.');
    } finally { setBusy(false); }
  }
  async function difficulty(choice: PerceivedDifficultyChoice) {
    if (busy) return;
    setBusy(true); setWorking(choice); setMessage('');
    const prior = difficultyCommand.current;
    const command = prior && prior.exerciseId === exercise.exerciseId && prior.choice === choice
      ? prior : { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice };
    difficultyCommand.current = command;
    try { await client.closeExerciseDifficulty(exercise.projectId, command); difficultyCommand.current = null; }
    catch (error) { setMessage(error instanceof MentatApiError && error.status === 409 ? 'Resta valida la prima scelta confermata.' : 'Difficoltà non salvata. Riprova.'); }
    finally { setBusy(false); }
  }
  async function askClarification() {
    if (busy || !question.trim()) return;
    setBusy(true); setWorking('clarify'); setMessage('');
    // An uncertain outcome (the server may have stored the round) is retried with the same command and payload;
    // a different question is a new request.
    const prior = clarificationCommand.current;
    const command = prior && prior.exerciseId === exercise.exerciseId && prior.question === question
      ? prior
      : { commandId: newCommandId(), exerciseId: exercise.exerciseId, question, draft: item?.type === 'open_short' ? text : JSON.stringify({ selected, values }) };
    clarificationCommand.current = command;
    try {
      await client.askExerciseClarification(exercise.projectId, command);
      clarificationCommand.current = null;
      setAsking(false); setQuestion(''); setConfidence('skip');
    } catch (error) {
      if (error instanceof MentatApiError && error.status < 500) clarificationCommand.current = null;
      setMessage('Richiesta di chiarimento non inviata. Riprova.');
    }
    finally { setBusy(false); }
  }
  function keyDown(event: KeyboardEvent<HTMLFormElement>) {
    // Esc only leaves the prepared state while one exists: otherwise it keeps closing the enclosing study screen.
    if (event.key === 'Escape') { if (prepared) { event.preventDefault(); setPrepared(false); } return; }
    if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.shiftKey) return;
    const command = event.ctrlKey || event.metaKey;
    if (!command && (event.target instanceof HTMLButtonElement || event.target instanceof HTMLSelectElement)) return;
    event.preventDefault();
    if (!hasAnswer) return;
    if (command || prepared) void submit({ kind: 'answer', response });
    else setPrepared(true);
  }
  const discarded = exercise.phase !== 'awaiting_answer' && !submittedHere.current && hasAnswer
    && (stable(exercise.answer) !== stable({ kind: 'answer', response })
      || (exercise.selfAssessment === 'confidence'
        && (exercise.confidence === 'not_asked' ? confidence !== 'skip' : exercise.confidence !== confidence)));
  const resultTitle = exercise.phase === 'evaluated' ? exercise.evidence.label ?? (exercise.answer.kind === 'dont_know' ? 'Non risposta: hai scelto «Non lo so»' : { pass: 'Corretta', partial: 'In parte', fail: 'Errata' }[exercise.evidence.outcome]) : '';
  const reply = exercise.phase === 'evaluated' ? exercise.contestation?.reply : undefined;
  const solution = exercise.phase === 'evaluated' && exercise.solution ? exercise.solution as unknown as ExerciseItem : null;
  const elements = exercise.phase === 'evaluated' && solution ? elementResults(solution, exercise.answer) : [];
  // «Non lo so» was never sent to the reviewer: no verdicts to show, only the reference answer.
  const criteria = exercise.phase === 'evaluated' && solution && exercise.answer.kind === 'answer' ? openCriteria(solution, exercise.evidence, exercise.completes?.keptCriterionIds ?? []) : [];
  const unmet = contesting ? criteria.filter((criterion) => criterion.state === 'unmet') : [];
  const reported = exercise.phase === 'evaluated' ? exercise.contestation?.unrequestedCriterionIds : undefined;
  const focus = exerciseFocus(exercise);
  const focusId = focus?.kind === 'criterion' ? focus.criterionId : focus?.kind === 'extra' ? focus.optionId : undefined;
  const clarifying = exercise.phase === 'awaiting_answer' && exercise.subphase === 'clarification';
  const outcome = exercise.phase === 'evaluated' ? exercise.answer.kind === 'dont_know' ? 'none' : exercise.evidence.outcome : undefined;
  const prompt = leadParagraph(item.prompt);
  const questionForReview = (unmet.length > 0 || (showQuestion && (exercise.phase === 'evaluated' || exercise.phase === 'difficulty_pending')))
    && <div className="exercise-question"><TutorMarkdown text={item.prompt} /></div>;
  const materials = (exercise.phase === 'awaiting_answer' || unmet.length > 0) && <ExerciseMaterial item={item} />;
  const marker = focusId && <> · <strong>Da rivedere</strong></>;
  return <section className="exercise-panel" aria-label="Esercizio" data-testid="exercise-panel" data-exercise-id={exercise.exerciseId} data-phase={exercise.phase} data-outcome={outcome}>
    {unmet.length === 0 && questionForReview}
    <h3 id={headingId} ref={heading} tabIndex={-1}>{exercise.phase === 'difficulty_pending' ? 'Quanto ti è sembrato difficile?' : exercise.phase === 'evaluated' ? resultTitle : prompt.lead ? <InlineMarkdown text={prompt.lead} /> : 'Domanda'}</h3>
    {/* The question is the heading; the schema, the code or the list it comes with are blocks under it, not one bold paragraph. */}
    {exercise.phase === 'awaiting_answer' && prompt.rest && <div className="exercise-prompt"><TutorMarkdown text={prompt.rest} /></div>}
    {exercise.phase === 'evaluated' && exercise.arrivedWhileAway && <p className="exercise-meta"><Icon name="clock" />Esito arrivato mentre eri altrove.</p>}
    <p role="status" className="visually-hidden" data-testid="exercise-announcement">{exercise.phase === 'evaluating' ? 'Valutazione in corso.' : exercise.phase === 'evaluated' ? 'Esito pronto.' : ''}</p>
    {exercise.phase === 'awaiting_answer' && <>
      <p className="exercise-meta"><span className="badge"><Icon name="clock" />Circa {item.estimatedDurationSeconds} secondi</span> <span>Durante la prova il Tutor non fornisce aiuti.</span></p>
      {exercise.completes && <div className="exercise-completes" data-testid="exercise-completes">
        <p><strong>{exercise.completes.requests.length === 1 ? 'Ti manca solo questo punto:' : 'Ti mancano solo questi punti:'}</strong></p>
        <ul>{exercise.completes.requests.map((request, index) => <li key={index}>«<InlineMarkdown text={request} />»</li>)}</ul>
        <p className="muted">{exercise.completes.keptCriterionIds.length === 1 ? 'L’altro punto resta valido: non ripeterlo.' : 'Gli altri punti restano validi: non ripeterli.'}</p>
      </div>}
      {materials}
      {exercise.clarifications && <ol className="exercise-clarifications" aria-label="Chiarimenti sulla domanda" data-testid="exercise-clarifications">
        {exercise.clarifications.map((round) => <li key={round.clarificationId} data-testid={`exercise-clarification-${round.round}`}>
          <p className="exercise-clarification-question">La tua domanda: {round.question}</p>
          {round.status === 'explained' && <p className="exercise-clarification-answer">Chiarimento del Tutor: {round.explanation}</p>}
          {round.status === 'pending' && <p role="status">Il Tutor sta chiarendo la domanda…</p>}
          {round.status === 'failed' && <p className="exercise-clarification-failed">Chiarimento non disponibile: puoi chiederlo di nuovo.</p>}
        </li>)}
      </ol>}
      <form className="exercise-form" onKeyDown={keyDown} onSubmit={(event) => { event.preventDefault(); if (hasAnswer) void submit({ kind: 'answer', response }); }}>
        <fieldset className="exercise-answer" data-type={item.type} disabled={busy || clarifying} onChangeCapture={() => setConfidence('skip')} onClick={() => setPrepared(false)}>
          <legend>La tua risposta</legend>
          {(item.type === 'multiple_choice' || item.type === 'true_false') && item.options?.map((option) => <label key={option.id} className="exercise-option">
            <input data-testid={`exercise-option-${option.id}`} type={item.type === 'true_false' || !item.multiple ? 'radio' : 'checkbox'} name={`exercise-${exercise.exerciseId}`} checked={selected.includes(option.id)} onChange={(event) => { setPrepared(false); setSelected(item.type === 'true_false' || !item.multiple ? [option.id] : event.target.checked ? [...selected, option.id] : selected.filter((id) => id !== option.id)); }} /> <span><InlineMarkdown text={option.text} /></span>
            {typeof option.codeRef?.path === 'string' && option.codeRef.path !== option.text && <> <code>{option.codeRef.path}{typeof option.codeRef.startLine === 'number' ? `:${option.codeRef.startLine}–${String(option.codeRef.endLine ?? option.codeRef.startLine)}` : ''}</code></>}
          </label>)}
          {item.type === 'matching' && item.leftItems?.map((left) => <label key={left.id} className="exercise-pair"><span><InlineMarkdown text={left.text} /></span><select aria-label={left.text} data-testid={`exercise-match-${left.id}`} value={values[left.id] ?? ''} onChange={(event) => { setPrepared(false); setValues({ ...values, [left.id]: event.target.value }); }}><option value="">Scegli una corrispondenza</option>{item.rightOptions?.map((right) => <option key={right.id} value={right.id} disabled={Object.entries(values).some(([id, value]) => id !== left.id && value === right.id)}>{right.text}</option>)}</select></label>)}
          {item.type === 'completion' && item.spaces?.map((space) => <label key={space.id} className="exercise-pair">Spazio {space.id}{space.options ? <select aria-label={`Spazio ${space.id}`} data-testid={`exercise-space-${space.id}`} value={values[space.id] ?? ''} onChange={(event) => { setPrepared(false); setValues({ ...values, [space.id]: event.target.value }); }}><option value="">Scegli una risposta</option>{space.options.map((option) => <option key={option.id} value={option.id}>{option.text}</option>)}</select> : <input data-testid={`exercise-space-${space.id}`} value={values[space.id] ?? ''} onChange={(event) => { setPrepared(false); setValues({ ...values, [space.id]: event.target.value }); }} />}</label>)}
          {item.type === 'open_short' && <label className="exercise-open">Risposta<textarea data-testid="exercise-open-answer" maxLength={10000} value={text} onChange={(event) => { setPrepared(false); setText(event.target.value); }} /></label>}
        </fieldset>
        {asksConfidence && hasAnswer && <div className="study-confidence">
          <label htmlFor={`${headingId}-confidence`}>Che punteggio prevedi? (facoltativo)</label>
          <select id={`${headingId}-confidence`} data-testid="exercise-confidence" aria-describedby={confidenceHint}
            value={confidence} disabled={busy || clarifying} onChange={(event) => {
              const value = event.target.value;
              setConfidence(value === 'skip' || value === 'cannot_say' ? value : Number(value));
            }}>
            <option value="skip">Salta la stima</option>
            <option value="cannot_say">Non so stimarlo</option>
            {[0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100].map((value) => <option key={value} value={value}>{value}%</option>)}
          </select>
          <small id={confidenceHint}>Errata 0%, in parte 50%, corretta 100%. La stima non cambia il voto. Se modifichi la risposta, la stima torna su «Salta».</small>
        </div>}
        <div className="exercise-submit-bar">
          <button className="large" data-testid="exercise-submit" type="submit" disabled={busy || clarifying || !hasAnswer} aria-busy={busy && working === 'answer'}>Invia</button>
          <button className="large" data-testid="exercise-dont-know" type="button" disabled={busy || clarifying} aria-busy={busy && working === 'dont_know'} onClick={() => void submit({ kind: 'dont_know' })}>Non lo so</button>
          <button className="ghost exercise-unclear" data-testid="exercise-unclear" type="button" disabled={busy || clarifying} aria-expanded={asking} onClick={() => setAsking(!asking)}><Icon name="info" />La domanda non è chiara</button>
        </div>
        <p role="status" data-testid="exercise-prepared">{prepared ? 'Pronta: premi Invio per inviare · Esc per modificare' : ''}</p>
        <p className="exercise-hint">{item.type === 'open_short' ? 'Invio prepara la risposta, un secondo Invio la invia; Maiusc+Invio va a capo; Ctrl/⌘+Invio invia subito.' : 'Invio prepara la risposta, un secondo Invio la invia; Ctrl/⌘+Invio invia subito.'}</p>
      </form>
      {asking && !clarifying && <form className="exercise-clarification-request" onSubmit={(event) => { event.preventDefault(); void askClarification(); }}>
        <label>Cosa non hai capito?<textarea data-testid="exercise-clarification-question" required maxLength={2000} value={question} onChange={(event) => setQuestion(event.target.value)} /></label>
        <div className="actions">
          <button data-testid="exercise-clarification-send" type="submit" disabled={busy || !question.trim()} aria-busy={busy && working === 'clarify'}>Chiedi un chiarimento</button>
          <button className="ghost" data-testid="exercise-clarification-cancel" type="button" onClick={() => { clarificationCommand.current = null; setAsking(false); setQuestion(''); }}>Annulla</button>
        </div>
      </form>}
    </>}
    {exercise.phase === 'difficulty_pending' && <div ref={difficultyGroup} tabIndex={-1} className="exercise-difficulty" role="group" aria-labelledby={headingId} data-testid="exercise-difficulty">{([['easy', 'Facile'], ['effortful', 'Impegnativo'], ['very_hard', 'Molto difficile'], ['cannot_say', 'Non so dirlo'], ['skip', 'Salta']] as const).map(([choice, label]) => <button data-testid={`exercise-difficulty-${choice}`} type="button" key={choice} data-choice={choice} disabled={busy} aria-busy={busy && working === choice} onClick={() => void difficulty(choice)}>{label}</button>)}</div>}
    {exercise.phase === 'evaluating' && <p className="exercise-evaluating" data-testid="exercise-evaluating"><Spinner />Valutazione in corso… <span aria-hidden="true">{elapsed} s</span></p>}
    {exercise.phase === 'evaluating' && providerBusy && <p role="status" data-testid="exercise-provider-busy">{providerBusy}</p>}
    {exercise.phase === 'evaluated' && <div className="exercise-result" data-testid="exercise-result">
      <svg className="exercise-result-icon" aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
        <circle cx="12" cy="12" r="10" />
        {outcome === 'pass' && <path d="m7 12 3 3 7-7" />}
        {outcome === 'partial' && <path d="M6 12h12" />}
        {outcome === 'fail' && <path d="m8 8 8 8m0-8-8 8" />}
        {outcome === 'none' && <path d="M9 9a3 3 0 1 1 4.5 2.6Q12 12.5 12 14m0 2v2" />}
      </svg>
      <div className="exercise-result-body">
        {typeof exercise.confidence === 'number' && <p data-testid="exercise-estimate">{exercise.selfAssessment === 'confidence'
          ? `La tua stima prima della correzione era ${exercise.confidence}%.`
          : `Avevi indicato una probabilità del ${exercise.confidence}% di rispondere correttamente.`}</p>}
        {exercise.evidence.note && <p data-testid="exercise-result-note">{exercise.evidence.note}</p>}
        {requiredLevel && !exercise.contestation && (exercise.evidence.afterClarification
          ? <p>Per verificare questo obiettivo, prova un altro esercizio senza aiuti.</p>
          : outcome === 'pass' && item.level < requiredLevel && <p>Hai superato il livello {item.level}. Per completare questo obiettivo serve il livello {requiredLevel}.</p>)}
        {elements.length > 0 ? <table className="exercise-element-results" aria-label="Risposte e soluzioni per elemento">
          <thead><tr><th scope="col">Elemento</th><th scope="col">La tua risposta</th><th scope="col">Soluzione</th></tr></thead>
          <tbody>{elements.map((element) => <tr key={element.id} data-testid={`exercise-result-${element.id}`}>
            <th scope="row"><InlineMarkdown text={element.label} />{element.id === focusId && marker}</th><td>{element.answer}</td><td><InlineMarkdown text={element.solution} /></td>
          </tr>)}</tbody>
        </table> : <div className="exercise-answers">
          <p className="exercise-answer-line">La tua risposta: {exercise.answer.kind === 'dont_know' ? 'Non lo so' : answerText(item, exercise.answer.response)}</p>
          {solution && solutionLines(solution).map((line) => <p key={line.id} className="exercise-answer-line" data-solution="">Soluzione: <InlineMarkdown text={line.text} />{line.id === focusId && marker}</p>)}
          {criteria.length > 0 && <ul className="exercise-criteria" aria-label="Criteri di valutazione">{criteria.map((criterion) => {
            const disputed = reported?.includes(criterion.id);
            const neutral = disputed || criterion.state === 'not_asked';
            return <li key={criterion.id} data-met={neutral ? undefined : criterion.met} data-testid={`exercise-criterion-${criterion.id}`}>
              <Icon name={neutral ? 'info' : criterion.met ? 'check' : 'x'} />
              <span>{disputed ? <strong>Segnalato come non richiesto: </strong> : criterion.state === 'not_asked' ? <strong>Non richiesto dalla domanda, non conta: </strong>
                : criterion.state === 'kept' ? <strong>Già superato: </strong> : <span className="visually-hidden">{criterion.met ? 'Soddisfatto: ' : 'Non soddisfatto: '}</span>}<InlineMarkdown text={criterion.text} />{criterion.id === focusId && marker}
                {criterion.quote && <span className="exercise-criterion-quote">Nella tua risposta: «{criterion.quote}»</span>}</span>
            </li>;
          })}</ul>}
          {offCriterionQuotes(exercise).map((quote, index) => <p key={index} className="exercise-answer-line">
            <strong>Da correggere, senza effetto sul voto</strong> · «<bdi>{quote}</bdi>»
          </p>)}
          {solution?.type === 'open_short' && <Disclosure summary="Risposta di riferimento" testId="exercise-reference-answer"><TutorMarkdown text={solution.referenceAnswer} /></Disclosure>}
        </div>}
        {exercise.contestation
          ? <>
            <p className="exercise-contested" data-testid="exercise-contested">{exercise.contestation.message}{exercise.contestation.referenceStatusReason === 'copy_expired'
              ? ' La revisione umana non è più possibile: la copia inviata per la revisione è scaduta dopo 90 giorni.' : ''}</p>
            {reply && <div className="exercise-contest-reply" data-testid="exercise-contest-reply">
              <div><strong>Il tuo dubbio</strong><p><bdi>{exercise.contestation.reason}</bdi></p></div>
              <div role="status" aria-atomic="true">
                {reply.status === 'pending' && <p>Il Tutor sta preparando la spiegazione. Puoi proseguire.</p>}
                {reply.status === 'answered' && <><strong>Risposta del Tutor</strong><p><bdi>{reply.message}</bdi></p></>}
                {reply.status === 'failed' && <p>Il Tutor non ha risposto. La contestazione resta valida.</p>}
                {reply.status === 'unavailable' && <p>Il Tutor non è disponibile. La contestazione resta valida. Puoi riprovare quando il servizio torna attivo.</p>}
              </div>
              {'replyId' in reply && <button className="ghost small" type="button" disabled={busy} aria-busy={busy && working === 'reply'}
                onClick={() => void retryReply(reply.replyId)}>Richiedi di nuovo la spiegazione</button>}
            </div>}
          </>
          : contesting
            ? <form className="exercise-contest-form" data-testid="exercise-contest-form" onSubmit={(event) => { event.preventDefault(); void contest(event.currentTarget); }}>
              {unmet.length > 0 && <fieldset disabled={busy} aria-describedby={`${headingId}-scope`}>
                <legend>Che cosa non chiedeva la domanda? (facoltativo)</legend>
                {questionForReview}
                {materials}
                {unmet.map((criterion) => <label key={criterion.id} className="exercise-option">
                  <input type="checkbox" name="unrequestedCriterionIds" value={criterion.id} onChange={() => { contestCommand.current = null; }} />
                  <span><InlineMarkdown text={criterion.text} /></span>
                </label>)}
                <p id={`${headingId}-scope`} className="muted">Se prepariamo una nuova prova, indichiamo al generatore quali criteri hai segnalato. Non gli inviamo il tuo commento.</p>
              </fieldset>}
              <label>Perché? (facoltativo)<textarea data-testid="exercise-contest-reason" value={reason} maxLength={2000} disabled={busy}
                aria-describedby={`${headingId}-reason`} onChange={(event) => { contestCommand.current = null; setReason(event.target.value); }} /></label>
              <p id={`${headingId}-reason`} className="muted">Se scrivi un motivo, lo inviamo al servizio del Tutor con la domanda, la tua risposta, la valutazione e la soluzione. Se il Tutor risponde, leggi qui la spiegazione. Il voto non cambia.</p>
              <div className="actions">
                <button data-testid="exercise-contest-submit" type="submit" disabled={busy} aria-busy={busy && working === 'contest'}>Invia contestazione</button>
                <button className="ghost" data-testid="exercise-contest-cancel" type="button" disabled={busy} onClick={() => { contestCommand.current = null; setReason(''); setContesting(false); }}>Annulla</button>
              </div>
            </form>
            : <button className="ghost small exercise-contest" data-testid="exercise-contest" type="button" onClick={() => setContesting(true)}>Contesta il voto</button>}
      </div>
    </div>}
    {exercise.phase === 'error' && <div className="exercise-error" role="alert"><Icon name="error" /><p>{exercise.failure.message}</p><button data-testid="exercise-retry" type="button" disabled={busy} aria-busy={busy && working === 'retry'} onClick={() => { setBusy(true); setWorking('retry'); void client.retryExerciseEvaluation(exercise.projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId }).catch(() => setMessage('Valutazione non riavviata. Riprova.')).finally(() => setBusy(false)); }}><Icon name="repeat" />{exercise.failure.retryLabel}</button></div>}
    {message ? <p role="alert">{message}</p> : discarded && <p role="alert">{draftDiscarded}</p>}
  </section>;
}
