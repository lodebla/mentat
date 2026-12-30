"use client";

import { useEffect, useRef, useState } from 'react';
import type { WaitingPractice, WaitingPracticeRequest } from '@mentat/contract';
import { MentatApiError, type MentatClient, newCommandId } from '@mentat/sdk';
import { InlineMarkdown, TutorMarkdown } from './tutor-markdown';
import { ExerciseMaterial } from './exercise-panel';
import type { StudyPracticeActions } from './study-practice';

type Props = {
  projectId: string; sessionId: string; turnId?: string; waiting: boolean; client: MentatClient;
  focusPractice(target: HTMLElement): void; focusComposer(): void; onReply?(): void;
  requested: StudyPracticeActions['refresh']; onQuestion(open: boolean): void;
};
type Question = Extract<WaitingPractice, { state: 'question' }>;
type Change = Exclude<WaitingPracticeRequest, { action: 'practice' }>;
const readError = 'Stato incerto. Aggiorna senza reinviare.';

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
    <div className="practice-actions"><button data-testid="practice-check" type="button" className="primary small" onClick={answer} disabled={!complete}>Controlla</button>
      <button data-testid="practice-skip" type="button" className="ghost small" onClick={skip}>Salta</button></div>
  </fieldset>;
}

/** A message arriving never unmounts the question, moves keyboard focus to the Tutor or clears a partially selected answer. */
export function WaitingPracticePanel({ projectId, sessionId, turnId, waiting, client, requested, onQuestion, focusPractice, focusComposer, onReply }: Props) {
  const [current, setCurrent] = useState<WaitingPractice>();
  const [dismissed, setDismissed] = useState<string>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'write' | 'read'>();
  const [refresh, setRefresh] = useState(0);
  // An older question may be finished during another turn. Request its feedback only until the conversation moves on again.
  const [feedback, setFeedback] = useState<{ turn: string; during?: string }>();
  const queryTurn = feedback && feedback.during === turnId ? feedback.turn : turnId;
  const writing = pending === 'write';
  const busy = pending !== undefined || error === readError;
  const sequence = useRef(0);
  const section = useRef<HTMLElement>(null);
  const heading = useRef<HTMLParagraphElement>(null);
  const focused = useRef(requested);
  const after = useRef<{ action: Change['action']; practiceId?: string; returnTurn?: string }>(undefined);
  const correction = useRef<HTMLParagraphElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const goal = current?.state === 'question' ? current.practiceTarget : undefined;
  const requestedHere = requested?.focus && current?.state === 'question' && current.turnId === requested.focus.turnId
    && goal?.targetId === requested.focus.targetId;
  useEffect(() => {
    if (!requestedHere || requested === focused.current || !heading.current) return;
    focused.current = requested;
    focusPractice(heading.current);
  }, [requestedHere, requested, focusPractice]);
  useEffect(() => {
    // Only the tab that acted moves focus, and not if the learner has already moved on to the editor.
    const step = after.current;
    if (!step || pending === 'write') return;
    const here = document.activeElement === document.body || section.current?.contains(document.activeElement);
    if (pending) {
      if (here && error && retry.current && document.activeElement !== retry.current) focusPractice(retry.current);
      return;
    }
    after.current = undefined;
    if (!here) return;
    if (step.action === 'open' && current?.state === 'question' && heading.current) focusPractice(heading.current);
    if (step.action === 'answer' && current?.state === 'checked' && current.practiceId === step.practiceId && correction.current) {
      focusPractice(correction.current);
    }
    if (step.action === 'skip' && current?.state === 'idle') {
      if (onReply && step.returnTurn === turnId) onReply();
      else focusComposer();
    }
  }, [pending, error, current, onReply, turnId, focusComposer, focusPractice]);
  useEffect(() => () => onQuestion(false), [onQuestion]);
  useEffect(() => {
    const refreshPreferences = (event: Event) => {
      if ((event as CustomEvent).detail === projectId) setRefresh((n) => n + 1);
    };
    window.addEventListener('mentat:study-preferences', refreshPreferences);
    return () => window.removeEventListener('mentat:study-preferences', refreshPreferences);
  }, [projectId]);
  useEffect(() => {
    if (writing) return;
    const id = ++sequence.current;
    client.getWaitingPractice(projectId, { sessionId, turnId: queryTurn }).then((view) => {
      if (id !== sequence.current) return;
      const step = after.current;
      const unchanged = step && (step.action === 'open' ? view.state === 'idle' && view.available
        : view.state === 'question' && view.practiceId === step.practiceId);
      setError(unchanged ? 'La modifica non risulta salvata. Puoi riprovare.' : '');
      setCurrent(view);
      setPending(undefined);
      onQuestion(view.state === 'question');
    }, () => {
      if (id === sequence.current && (refresh > 0 || requested || waiting)) setError(readError);
    });
    return () => { sequence.current++; };
  }, [client, projectId, sessionId, queryTurn, waiting, writing, refresh, requested, onQuestion]);
  async function perform(command: Change) {
    ++sequence.current;
    setPending('write'); setError('');
    after.current = { action: command.action, practiceId: command.action === 'open' ? undefined : command.practiceId,
      returnTurn: goal ? undefined : command.turnId };
    try {
      await client.waitingPractice(projectId, command);
    } catch (problem) {
      if (problem instanceof MentatApiError && problem.status === 409) after.current = undefined;
      else setError('Conferma non ricevuta. Verifico lo stato dell’allenamento.');
    } finally {
      // Even if the acknowledgement was lost, read before allowing another command. Never send the answer twice.
      setFeedback(command.action === 'answer' ? { turn: command.turnId, during: turnId } : undefined);
      setPending('read');
      setRefresh((n) => n + 1);
    }
  }
  const open = (title: string) => waiting && turnId && <button data-testid="practice-open" className="secondary small" type="button" disabled={busy}
    onClick={() => perform({ action: 'open', commandId: newCommandId(), sessionId, turnId })}>{title}</button>;
  const offer = current?.state === 'idle' && current.available && waiting && turnId;
  const checked = current?.state === 'checked' && current.turnId === queryTurn && current.practiceId !== dismissed && error !== readError;
  const returnToReply = checked && !current.practiceTarget && current.turnId === turnId ? onReply : undefined;
  if (!error && !offer && !checked && current?.state !== 'question') return null;
  return <section className="waiting-practice" aria-label="Allenamento facoltativo" ref={section}>
    {error && <p role="alert">{error} {error === readError && <button ref={retry} data-testid="practice-refresh" type="button" className="small" onClick={() => setRefresh((n) => n + 1)}>Aggiorna</button>}</p>}
    {offer && <>{open('Allenati mentre aspetti')} <small>Nessun voto. Non cambia i progressi o la memoria.</small></>}
    {current?.state === 'question' && <>
      <p ref={heading} tabIndex={-1}><strong>Allenamento senza voto</strong>{goal ? <> · {goal.statement}
        <small>Non cambia i progressi o la memoria. Quale indizio ti fa scegliere la risposta?</small></>
        : <small role="status">{!waiting && (onReply && current.turnId === turnId ? 'Il Tutor ha risposto. Puoi finire o saltare.' : 'Puoi finire o saltare.')}</small>}</p>
      <Exercise key={current.practiceId} question={current} busy={busy}
        onAnswer={(response) => perform({ commandId: newCommandId(), sessionId, turnId: current.turnId, practiceId: current.practiceId, action: 'answer', answer: { kind: 'answer', response } })}
        skip={() => perform({ commandId: newCommandId(), sessionId, turnId: current.turnId, practiceId: current.practiceId, action: 'skip' })} />
    </>}
    {checked && <>
      <p><strong>Allenamento senza voto</strong>{current.practiceTarget && ` · ${current.practiceTarget.statement}`}</p>
      <TutorMarkdown text={current.item.prompt} />
      <ExerciseMaterial item={current.item} />
      <p role="status" ref={correction} tabIndex={-1}>
        <span><InlineMarkdown text={current.explanation} />
          {current.practiceTarget && current.outcome !== 'pass' && <small>Quale indizio nella domanda ti aiuta a capire la correzione?</small>}
        </span>
      </p>
      <div className="practice-actions">
        <button data-testid="practice-close" type="button" className="ghost small" onClick={() => {
          setDismissed(current.practiceId);
          (returnToReply ?? focusComposer)();
        }}>{returnToReply ? 'Torna alla risposta del Tutor' : 'Chiudi allenamento'}</button>
        {current.available && open('Un’altra domanda')}
      </div>
    </>}
  </section>;
}
