"use client";

import { useEffect, useRef, useState } from 'react';
import type { WaitingPractice, WaitingPracticeRequest } from '@mentat/contract';
import { MentatApiError, type MentatClient, newCommandId } from '@mentat/sdk';
import { InlineMarkdown, TutorMarkdown } from './tutor-markdown';
import { ExerciseMaterial } from './exercise-panel';
import type { StudyPracticeActions } from './study-practice';

type Props = {
  projectId: string; sessionId: string; turnId?: string; waiting: boolean; client: MentatClient;
  requested: StudyPracticeActions['refresh']; onQuestion(open: boolean): void;
};
type Question = Extract<WaitingPractice, { state: 'question' }>;
const readError = 'Non riesco ad aggiornare l’allenamento.';

function Exercise({ question, busy, onAnswer, skip }: {
  question: Question; busy: boolean; onAnswer(response: Record<string, unknown>): void; skip(): void;
}) {
  const { item } = question;
  const [values, setValues] = useState<Record<string, string>>({});
  const [choices, setChoices] = useState<string[]>([]);
  const ids = item.leftItems ?? item.spaces;
  const single = item.type === 'true_false' || !item.multiple;
  const complete = ids ? ids.every(({ id }) => values[id]?.trim()) : choices.length > 0;
  const select = (id: string, value: string) => setValues((prev) => ({ ...prev, [id]: value }));
  function answer() {
    const { type } = item;
    if (type === 'completion') onAnswer({ type, answers: item.spaces!.map(({ id }) => ({ spaceId: id, value: values[id] })) });
    if (type === 'matching') onAnswer({ type, pairs: item.leftItems!.map(({ id }) => ({ leftId: id, rightId: values[id] })) });
    if (type === 'multiple_choice') onAnswer({ type, selectedOptionIds: choices });
    if (type === 'true_false') onAnswer({ type, selectedOptionId: choices[0] });
  }
  return <fieldset disabled={busy}>
    <legend className="visually-hidden">Rispondi per allenarti</legend>
    <TutorMarkdown text={item.prompt} />
    <ExerciseMaterial item={item} />
    {item.options?.map((option) => <label key={option.id} className="study-toggle">
      <input data-testid={`practice-option-${option.id}`} type={single ? 'radio' : 'checkbox'} name={`wait-${question.practiceId}`} checked={choices.includes(option.id)}
        onChange={(e) => setChoices(single ? [option.id] : e.target.checked ? [...choices, option.id] : choices.filter((id) => id !== option.id))} />
      <InlineMarkdown text={option.text} /></label>)}
    {item.leftItems?.map(({ id, text }) => <label key={id}><InlineMarkdown text={text} />
      <select data-testid={`practice-match-${id}`} value={values[id] ?? ''} onChange={(e) => select(id, e.target.value)}><option value="">Abbina…</option>
        {item.rightOptions?.map((one) => <option key={one.id} value={one.id}>{one.text}</option>)}</select></label>)}
    {item.spaces?.map(({ id, options }) => <label key={id}>Spazio {id}
      {options ? <select data-testid={`practice-space-${id}`} value={values[id] ?? ''} onChange={(e) => select(id, e.target.value)}><option value="">Completa…</option>
        {options.map((one) => <option key={one.id} value={one.id}>{one.text}</option>)}</select>
        : <input data-testid={`practice-space-${id}`} value={values[id] ?? ''} maxLength={1000} onChange={(e) => select(id, e.target.value)} />}</label>)}
    <div><button data-testid="practice-check" type="button" className="primary small" onClick={answer} disabled={!complete}>Controlla</button>
      <button data-testid="practice-skip" type="button" className="ghost small" onClick={skip}>Salta</button></div>
  </fieldset>;
}

/** A message arriving never unmounts the question, moves keyboard focus to the Tutor or clears a partially selected answer. */
export function WaitingPracticePanel({ projectId, sessionId, turnId, waiting, client, requested, onQuestion }: Props) {
  const [current, setCurrent] = useState<WaitingPractice>();
  const [dismissed, setDismissed] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [answeredTurn, setAnsweredTurn] = useState<string>();
  const sequence = useRef(0);
  const heading = useRef<HTMLParagraphElement>(null);
  const focused = useRef(requested);
  const submitted = useRef<string>(undefined);
  const correction = useRef<HTMLParagraphElement>(null);
  const goal = current?.state === 'question' ? current.practiceTarget : undefined;
  const requestedHere = requested?.focus && current?.state === 'question' && current.turnId === requested.focus.turnId
    && goal?.targetId === requested.focus.targetId;
  useEffect(() => {
    if (!requestedHere || requested === focused.current || !heading.current) return;
    focused.current = requested;
    heading.current.focus({ preventScroll: true });
    heading.current.scrollIntoView({ block: 'start' });
  }, [requestedHere, requested]);
  useEffect(() => {
    if (current?.state !== 'checked' || current.practiceId !== submitted.current) return;
    submitted.current = undefined;
    correction.current?.focus();
  }, [current]);
  useEffect(() => () => onQuestion(false), [onQuestion]);
  useEffect(() => {
    const refreshPreferences = (event: Event) => {
      if ((event as CustomEvent).detail === projectId) setRefresh((n) => n + 1);
    };
    window.addEventListener('mentat:study-preferences', refreshPreferences);
    return () => window.removeEventListener('mentat:study-preferences', refreshPreferences);
  }, [projectId]);
  useEffect(() => {
    if (busy) return;
    const id = ++sequence.current;
    const queryTurn = waiting && turnId ? turnId : answeredTurn ?? turnId;
    client.getWaitingPractice(projectId, { sessionId, turnId: queryTurn }).then((view) => {
      if (id !== sequence.current) return;
      setError((message) => message === readError ? '' : message);
      setCurrent(view);
      onQuestion(view.state === 'question');
    }, () => {
      if (id === sequence.current && (refresh > 0 || requested)) setError(readError);
    });
    return () => { sequence.current++; };
  }, [client, projectId, sessionId, turnId, answeredTurn, waiting, busy, refresh, requested, onQuestion]);
  async function perform(command: WaitingPracticeRequest) {
    ++sequence.current;
    setBusy(true); setError('');
    try {
      await client.waitingPractice(projectId, command);
      if (command.action === 'answer') submitted.current = command.practiceId;
      setAnsweredTurn(command.turnId);
      setRefresh((n) => n + 1);
    } catch (problem) {
      if (problem instanceof MentatApiError && problem.status === 409) {
        setError(command.action === 'open' ? '' : 'La domanda è già cambiata.');
      } else setError('Non riesco a confermare l’operazione. Aggiorna l’allenamento.');
    } finally { setBusy(false); }
  }
  const open = (title: string) => waiting && turnId && <button data-testid="practice-open" className="secondary small" type="button" disabled={busy}
    onClick={() => perform({ action: 'open', commandId: newCommandId(), sessionId, turnId })}>{title}</button>;
  if (!error && (!current || (current.state === 'idle' && (!current.available || !waiting || !turnId)) || (current.state === 'checked' && current.practiceId === dismissed && !(waiting && turnId && current.available)))) return null;
  return <section className="waiting-practice" aria-label="Allenamento facoltativo">
    {error && <p role="alert">{error} <button data-testid="practice-refresh" type="button" onClick={() => { setError(''); setRefresh((n) => n + 1); }}>Aggiorna</button></p>}
    {current?.state === 'idle' && current.available && <>{open('Allenati mentre aspetti')} <small>Nessun voto. Non cambia i progressi o la memoria.</small></>}
    {current?.state === 'question' && <>
      {goal ? <p ref={heading} tabIndex={-1}><strong>Allenamento senza voto</strong> · {goal.statement}
        <small>Non cambia i progressi o la memoria. Quale indizio ti fa scegliere la risposta?</small></p>
        : <small role="status">{waiting ? 'Allenamento senza voto' : 'Il Tutor ha risposto. Puoi finire o saltare.'}</small>}
      <Exercise key={current.practiceId} question={current} busy={busy}
        onAnswer={(response) => perform({ commandId: newCommandId(), sessionId, turnId: current.turnId, practiceId: current.practiceId, action: 'answer', answer: { kind: 'answer', response } })}
        skip={() => perform({ commandId: newCommandId(), sessionId, turnId: current.turnId, practiceId: current.practiceId, action: 'skip' })} />
    </>}
    {current?.state === 'checked' && <>
      {current.practiceTarget && current.practiceId !== dismissed && <>
        <p><strong>Allenamento senza voto</strong> · {current.practiceTarget.statement}</p>
        <TutorMarkdown text={current.item.prompt} />
        <ExerciseMaterial item={current.item} />
      </>}
      {current.practiceId !== dismissed && <><p role="status" ref={current.practiceTarget ? correction : undefined} tabIndex={current.practiceTarget ? -1 : undefined}>
        <span><InlineMarkdown text={current.explanation} />
          {current.practiceTarget && current.outcome !== 'pass' && <small>Quale indizio nella domanda ti aiuta a capire la correzione?</small>}
        </span>
      </p>
        <button data-testid="practice-close" type="button" className="ghost small" onClick={() => setDismissed(current.practiceId)}>Chiudi allenamento</button></>}
      {current.available && open('Un’altra domanda')}
    </>}
  </section>;
}
