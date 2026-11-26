'use client';

import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import type { ContestEvaluationRequest, ExerciseAnswer, ExerciseView, LearnerExerciseItem, PerceivedDifficultyChoice } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import type { ExerciseItem } from '@mentat/engine';
import { NumberedCode } from './code-citations';

function answerText(item: LearnerExerciseItem, response: Record<string, unknown>): string {
  if (response.type === 'open_short') return String(response.text ?? '');
  if (response.type === 'multiple_choice') return (response.selectedOptionIds as string[]).map((id) => item.options?.find((option) => option.id === id)?.text ?? id).join(', ');
  if (response.type === 'true_false') return item.options?.find((option) => option.id === response.selectedOptionId)?.text ?? '';
  if (response.type === 'completion') return (response.answers as { spaceId: string; value: string }[]).map(({ spaceId, value }) => item.spaces?.find((space) => space.id === spaceId)?.options?.find((option) => option.id === value)?.text ?? value).join('; ');
  return (response.pairs as { leftId: string; rightId: string }[]).map(({ leftId, rightId }) => `${item.leftItems?.find((option) => option.id === leftId)?.text}: ${item.rightOptions?.find((option) => option.id === rightId)?.text}`).join('; ');
}

function solutionLines(item: ExerciseItem): string[] {
  if (item.type === 'open_short') return [];
  if (item.type === 'multiple_choice' && item.options.filter((option) => option.correct).length > 1) {
    return item.options.map((option) => `${option.text} — ${option.correct ? 'corretta' : 'errata'}`);
  }
  if (item.type === 'multiple_choice' || item.type === 'true_false') return item.options.filter((option) => option.correct).map((option) => option.text);
  return [];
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
const draftDiscarded = 'La tua bozza è stata scartata: un’altra scheda ha già confermato una risposta diversa, che resta quella valida.';

export function ExercisePanel({ exercise, client, providerBusy }: { exercise: ExerciseView; client: MentatClient; providerBusy?: string | undefined }) {
  const item = exercise.item;
  const [initial] = useState(() => restoredDraft(exercise));
  const [selected, setSelected] = useState<string[]>(initial.selected);
  const [values, setValues] = useState<Record<string, string>>(initial.values);
  const [text, setText] = useState(initial.text);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [prepared, setPrepared] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [asking, setAsking] = useState(false);
  const [question, setQuestion] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const difficultyGroup = useRef<HTMLDivElement>(null);
  const headingId = useId();
  const answerCommand = useRef<{ commandId: string; exerciseId: string; answer: ExerciseAnswer } | null>(null);
  const submittedHere = useRef(false);
  const contestCommand = useRef<ContestEvaluationRequest | null>(null);
  const [contesting, setContesting] = useState(false);
  const [reason, setReason] = useState('');
  const difficultyCommand = useRef<{ commandId: string; exerciseId: string; choice: PerceivedDifficultyChoice } | null>(null);
  const clarificationCommand = useRef<{ commandId: string; exerciseId: string; question: string; draft: string } | null>(null);
  useEffect(() => { (exercise.phase === 'difficulty_pending' ? difficultyGroup : heading).current?.focus(); }, [exercise.phase]);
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
  async function submit(answer: ExerciseAnswer) {
    if (busy) return;
    setBusy(true); setMessage('');
    const command = answerCommand.current ?? { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer };
    answerCommand.current = command;
    submittedHere.current = true;
    try { await client.submitExerciseAnswer(exercise.projectId, command); answerCommand.current = null; }
    catch (error) {
      submittedHere.current = false;
      if (error instanceof MentatApiError && error.status < 500) answerCommand.current = null;
      setMessage(error instanceof MentatApiError && error.status === 409 ? draftDiscarded : 'Risposta non inviata. Riprova.');
    } finally { setBusy(false); }
  }
  async function contest() {
    if (busy) return;
    setBusy(true); setMessage('');
    // A retry after an uncertain outcome reuses the same command, so the contestation is applied once.
    const command = contestCommand.current ?? { commandId: newCommandId(), exerciseId: exercise.exerciseId, ...(reason.trim() ? { reason: reason.trim() } : {}) };
    contestCommand.current = command;
    try { await client.contestEvaluation(exercise.projectId, command); contestCommand.current = null; setContesting(false); }
    catch (error) {
      if (error instanceof MentatApiError && error.status < 500) contestCommand.current = null;
      setMessage('Contestazione non inviata. Riprova.');
    } finally { setBusy(false); }
  }
  async function difficulty(choice: PerceivedDifficultyChoice) {
    if (busy) return;
    setBusy(true); setMessage('');
    const command = difficultyCommand.current ?? { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice };
    difficultyCommand.current = command;
    try { await client.closeExerciseDifficulty(exercise.projectId, command); difficultyCommand.current = null; }
    catch { setMessage('Difficoltà non salvata. Riprova la stessa scelta.'); }
    finally { setBusy(false); }
  }
  async function askClarification() {
    if (busy || !question.trim()) return;
    setBusy(true); setMessage('');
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
      setAsking(false); setQuestion('');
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
    // A plain Enter on a button keeps its native meaning (click); only Ctrl/⌘+Enter is a shortcut from anywhere in the form.
    if (!command && event.target instanceof HTMLButtonElement) return;
    event.preventDefault();
    if (!hasAnswer) return;
    if (command || prepared) void submit({ kind: 'answer', response });
    else setPrepared(true);
  }
  // Another tab confirmed a different answer while this one still held a draft: the draft cannot replace it and is dropped, with a notice.
  const discarded = exercise.phase !== 'awaiting_answer' && !submittedHere.current && hasAnswer
    && stable(exercise.answer) !== stable({ kind: 'answer', response });
  const resultTitle = exercise.phase === 'evaluated' ? exercise.evidence.label ?? (exercise.answer.kind === 'dont_know' ? 'Non risposta: hai scelto «Non lo so»' : { pass: 'Corretta', partial: 'In parte', fail: 'Errata' }[exercise.evidence.outcome]) : '';
  const solution = exercise.phase === 'evaluated' && exercise.solution ? exercise.solution as unknown as ExerciseItem : null;
  const elements = exercise.phase === 'evaluated' && solution ? elementResults(solution, exercise.answer) : [];
  const clarifying = exercise.phase === 'awaiting_answer' && exercise.subphase === 'clarification';
  return <section className="exercise-panel" aria-label="Esercizio" data-testid="exercise-panel" data-exercise-id={exercise.exerciseId}>
    <h3 id={headingId} ref={heading} tabIndex={-1}>{exercise.phase === 'difficulty_pending' ? 'Quanto ti è sembrato difficile?' : exercise.phase === 'evaluated' ? resultTitle : item.prompt}</h3>
    {exercise.phase === 'evaluated' && exercise.arrivedWhileAway && <p>Esito arrivato mentre eri altrove.</p>}
    <p role="status" className="visually-hidden" data-testid="exercise-announcement">{exercise.phase === 'evaluating' ? 'Valutazione in corso.' : exercise.phase === 'evaluated' ? 'Esito pronto.' : ''}</p>
    {exercise.difficultyNotice === 'band_unavailable' && <p>Fascia richiesta non disponibile: viene usata quella idonea più vicina.</p>}
    {exercise.phase === 'awaiting_answer' && <>
      <p>Circa {item.estimatedDurationSeconds} secondi. Durante la prova il Tutor non fornisce aiuti.</p>
      {item.instruction && <p>{item.instruction}</p>}
      {item.codeExcerpts && <section aria-label="Codice citato" data-testid="exercise-code-excerpts">
        {item.codeExcerpts.map((excerpt) => <figure key={`${excerpt.path}:${excerpt.startLine}`} style={{ marginInline: 0, minWidth: 0 }}>
          <figcaption>{excerpt.path}:{excerpt.startLine}–{excerpt.endLine}</figcaption>
          <NumberedCode content={excerpt.content} startLine={excerpt.startLine} />
        </figure>)}
      </section>}
      {item.artifacts && <section aria-label="Materiale dell'esercizio" data-testid="exercise-artifacts">
        {item.artifacts.map((artifact, index) => artifact.svg && !/<(?:a|image|script|foreignObject)\b|\bon\w+\s*=/i.test(artifact.svg)
          ? <figure key={index} className="static-artifact" style={{ marginInline: 0, maxWidth: '100%' }}>
            <div role="img" aria-label={artifact.semanticSummary ?? artifact.goal} style={{ maxWidth: '100%', overflowX: 'auto' }} dangerouslySetInnerHTML={{ __html: artifact.svg }} />
            <figcaption>{artifact.semanticSummary ?? artifact.goal}</figcaption>
          </figure>
          : <p key={index}>{artifact.semanticSummary ?? artifact.goal}</p>)}
      </section>}
      {exercise.clarifications && <ol className="exercise-clarifications" aria-label="Chiarimenti sulla domanda" data-testid="exercise-clarifications">
        {exercise.clarifications.map((round) => <li key={round.clarificationId} data-testid={`exercise-clarification-${round.round}`}>
          <p>La tua domanda: {round.question}</p>
          {round.status === 'explained' && <p>Chiarimento del Tutor: {round.explanation}</p>}
          {round.status === 'pending' && <p role="status">Il Tutor sta chiarendo la domanda…</p>}
          {round.status === 'failed' && <p>Chiarimento non disponibile: puoi chiederlo di nuovo.</p>}
        </li>)}
      </ol>}
      <form onKeyDown={keyDown} onSubmit={(event) => { event.preventDefault(); if (hasAnswer) void submit({ kind: 'answer', response }); }}>
        <fieldset disabled={busy || clarifying} onClick={() => setPrepared(false)}>
          <legend>La tua risposta</legend>
          {(item.type === 'multiple_choice' || item.type === 'true_false') && item.options?.map((option) => <label key={option.id}>
            <input data-testid={`exercise-option-${option.id}`} type={item.type === 'true_false' || !item.multiple ? 'radio' : 'checkbox'} name={`exercise-${exercise.exerciseId}`} checked={selected.includes(option.id)} onChange={(event) => { setPrepared(false); setSelected(item.type === 'true_false' || !item.multiple ? [option.id] : event.target.checked ? [...selected, option.id] : selected.filter((id) => id !== option.id)); }} /> {option.text}
            {typeof option.codeRef?.path === 'string' && option.codeRef.path !== option.text && <> <code>{option.codeRef.path}{typeof option.codeRef.startLine === 'number' ? `:${option.codeRef.startLine}–${String(option.codeRef.endLine ?? option.codeRef.startLine)}` : ''}</code></>}
          </label>)}
          {item.type === 'matching' && item.leftItems?.map((left) => <label key={left.id}>{left.text}<select aria-label={left.text} data-testid={`exercise-match-${left.id}`} value={values[left.id] ?? ''} onChange={(event) => { setPrepared(false); setValues({ ...values, [left.id]: event.target.value }); }}><option value="">Scegli una corrispondenza</option>{item.rightOptions?.map((right) => <option key={right.id} value={right.id} disabled={Object.entries(values).some(([id, value]) => id !== left.id && value === right.id)}>{right.text}</option>)}</select></label>)}
          {item.type === 'completion' && item.spaces?.map((space) => <label key={space.id}>Spazio {space.id}{space.options ? <select aria-label={`Spazio ${space.id}`} data-testid={`exercise-space-${space.id}`} value={values[space.id] ?? ''} onChange={(event) => { setPrepared(false); setValues({ ...values, [space.id]: event.target.value }); }}><option value="">Scegli una risposta</option>{space.options.map((option) => <option key={option.id} value={option.id}>{option.text}</option>)}</select> : <input data-testid={`exercise-space-${space.id}`} value={values[space.id] ?? ''} onChange={(event) => { setPrepared(false); setValues({ ...values, [space.id]: event.target.value }); }} />}</label>)}
          {item.type === 'open_short' && <label>Risposta<textarea data-testid="exercise-open-answer" maxLength={10000} value={text} onChange={(event) => { setPrepared(false); setText(event.target.value); }} /></label>}
        </fieldset>
        <p role="status" data-testid="exercise-prepared">{prepared ? 'Pronta: premi Invio per inviare · Esc per modificare' : ''}</p>
        <p>{item.type === 'open_short' ? 'Invio prepara la risposta, un secondo Invio la invia; Maiusc+Invio va a capo; Ctrl/⌘+Invio invia subito.' : 'Invio prepara la risposta, un secondo Invio la invia; Ctrl/⌘+Invio invia subito.'}</p>
        <button data-testid="exercise-submit" type="submit" disabled={busy || clarifying || !hasAnswer}>Invia</button>
        <button data-testid="exercise-dont-know" type="button" disabled={busy || clarifying} onClick={() => void submit({ kind: 'dont_know' })}>Non lo so</button>
        <button data-testid="exercise-unclear" type="button" disabled={busy || clarifying} aria-expanded={asking} onClick={() => setAsking(!asking)}>La domanda non è chiara</button>
      </form>
      {asking && !clarifying && <form className="exercise-clarification-request" onSubmit={(event) => { event.preventDefault(); void askClarification(); }}>
        <label>Cosa non hai capito?<textarea data-testid="exercise-clarification-question" required maxLength={2000} value={question} onChange={(event) => setQuestion(event.target.value)} /></label>
        <button data-testid="exercise-clarification-send" type="submit" disabled={busy || !question.trim()}>Chiedi un chiarimento</button>
        <button data-testid="exercise-clarification-cancel" type="button" onClick={() => { clarificationCommand.current = null; setAsking(false); setQuestion(''); }}>Annulla</button>
      </form>}
    </>}
    {exercise.phase === 'difficulty_pending' && <div ref={difficultyGroup} tabIndex={-1} className="exercise-difficulty" role="group" aria-labelledby={headingId} data-testid="exercise-difficulty">{([['easy', 'Facile'], ['effortful', 'Impegnativo'], ['very_hard', 'Molto difficile'], ['cannot_say', 'Non so dirlo']] as const).map(([choice, label]) => <button data-testid={`exercise-difficulty-${choice}`} type="button" key={choice} disabled={busy} onClick={() => void difficulty(choice)}>{label}</button>)}</div>}
    {exercise.phase === 'evaluating' && <p data-testid="exercise-evaluating">Valutazione in corso… <span aria-hidden="true">{elapsed} s</span></p>}
    {exercise.phase === 'evaluating' && providerBusy && <p role="status" data-testid="exercise-provider-busy">{providerBusy}</p>}
    {exercise.phase === 'evaluated' && <div data-testid="exercise-result">
      {exercise.evidence.note && <p data-testid="exercise-result-note">{exercise.evidence.note}</p>}
      <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="12" cy="12" r="10" />{exercise.evidence.outcome === 'pass' ? <path d="m7 12 3 3 7-7" /> : exercise.evidence.outcome === 'partial' ? <path d="M6 12h12" /> : <path d="m8 8 8 8m0-8-8 8" />}</svg>
      {elements.length > 0 ? <table className="exercise-element-results" aria-label="Risposte e soluzioni per elemento">
        <thead><tr><th scope="col">Elemento</th><th scope="col">La tua risposta</th><th scope="col">Soluzione</th></tr></thead>
        <tbody>{elements.map((element) => <tr key={element.id} data-testid={`exercise-result-${element.id}`}>
          <th scope="row">{element.label}</th><td>{element.answer}</td><td>{element.solution}</td>
        </tr>)}</tbody>
      </table> : <>
        <p>La tua risposta: {exercise.answer.kind === 'dont_know' ? 'Non lo so' : answerText(item, exercise.answer.response)}</p>
        {solution && solutionLines(solution).map((line, index) => <p key={index}>Soluzione: {line}</p>)}
      </>}
      {exercise.contestation
        ? <p data-testid="exercise-contested">{exercise.contestation.message}{exercise.contestation.referenceStatusReason === 'copy_expired'
          ? ' La revisione umana non è più possibile: la copia inviata per la revisione è scaduta dopo 90 giorni.' : ''}</p>
        : contesting
          ? <form data-testid="exercise-contest-form" onSubmit={(event) => { event.preventDefault(); void contest(); }}>
            <label>Perché? (facoltativo)<textarea data-testid="exercise-contest-reason" value={reason} maxLength={2000} onChange={(event) => setReason(event.target.value)} /></label>
            <button data-testid="exercise-contest-submit" type="submit" disabled={busy}>Invia contestazione</button>
            <button data-testid="exercise-contest-cancel" type="button" disabled={busy} onClick={() => setContesting(false)}>Annulla</button>
          </form>
          : <button data-testid="exercise-contest" type="button" onClick={() => setContesting(true)}>Contesta il voto</button>}
    </div>}
    {exercise.phase === 'error' && <div role="alert"><p>{exercise.failure.message}</p><button data-testid="exercise-retry" type="button" disabled={busy} onClick={() => { setBusy(true); void client.retryExerciseEvaluation(exercise.projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId }).catch(() => setMessage('Valutazione non riavviata. Riprova.')).finally(() => setBusy(false)); }}>{exercise.failure.retryLabel}</button></div>}
    {message ? <p role="alert">{message}</p> : discarded && <p role="alert">{draftDiscarded}</p>}
  </section>;
}
