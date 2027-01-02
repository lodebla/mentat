'use client';

import { useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ProjectSnapshot } from '@mentat/contract';
import { matchingGoals } from './practice-search';
import { PracticeNotice, practiceTargets, type PracticeTarget, type StudyPracticeActions } from './study-practice';
import { TOPIC_MAX_LENGTH } from './tutor-commands';

export function PracticePicker({ snapshot, practice, topic, question, close, onStart }: {
  snapshot: ProjectSnapshot; practice: StudyPracticeActions; topic: string; question: boolean; close(): void; onStart(): void;
}) {
  const { gate, locked, busy, reset } = practice;
  const [opened] = useState(gate);
  const [query, setQuery] = useState(topic);
  const [chosen, setChosen] = useState<PracticeTarget>();
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  const stale = opened.kind !== 'ready' || gate.kind !== 'ready' || opened.sessionId !== gate.sessionId
    || opened.expectedActivationVersion !== gate.expectedActivationVersion || opened.turnId !== gate.turnId || opened.conceptId !== gate.conceptId;
  const goals = practiceTargets(snapshot, opened.kind === 'ready' ? opened.conceptId : undefined)
    .map((goal, index) => ({ ...goal, number: index + 1 }));
  const matches = matchingGoals(goals, query);
  const selected = chosen && goals.find((g) => g.targetId === chosen.targetId && g.revision === chosen.revision && g.covered === chosen.covered);
  const changed = stale || (!!chosen && !selected);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useLayoutEffect(() => {
    (chosen ? heading : field).current?.focus();
  }, [chosen]);
  const notice = !busy && !changed && (practice.recovery?.action ?? practice.message);
  useLayoutEffect(() => {
    if (notice) dialog.current?.querySelector<HTMLElement>('[role="alert"] button, .study-checks-status')?.focus();
  }, [notice]);
  function begin(action: 'train' | 'trial' | 'known') {
    if (!changed && selected && !locked) {
      onStart();
      void practice.start(selected, action);
    }
  }
  return createPortal(<dialog ref={dialog} aria-label="Esercizi del nodo" className="study-coach teach-back practice-picker" data-compact=""
    onCancel={close} onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>Esercizi del nodo</h2><button className="ghost small" type="button" onClick={close}>Chiudi</button></header>
    {changed ? <p role="status">{gate.kind !== 'ready' ? gate.reason : 'Il nodo o la conversazione è cambiato. Riapri /practice per scegliere di nuovo.'}</p>
      : selected ? <>
        <button type="button" className="ghost small" disabled={locked} onClick={() => { reset(); setChosen(undefined); }}>Cambia obiettivo</button>
        <h3 ref={heading} tabIndex={-1}>{goals.some((g) => g.targetId !== selected.targetId && g.statement === selected.statement) && `Obiettivo ${selected.number} · `}{selected.statement}</h3>
        {question && <p>La scelta non risponde alla domanda del Tutor.</p>}
        {selected.latest?.exclusion === null && selected.latest.outcome === 'partial' &&
          <p>{selected.completes ? 'La risposta precedente era parziale. La prova chiede solo i punti che mancano.' : 'La risposta precedente era parziale. Quale passaggio mancava?'}</p>}
        {selected.latest?.exclusion === null && selected.latest.outcome === 'dont_know' &&
          <p>L’ultima volta hai risposto «Non lo so». Da quale indizio puoi partire?</p>}
        <div className="practice-path">
          <h3>Allenamento senza voto</h3>
          {selected.covered ? <>
            <p>Una domanda breve con correzione. Non cambia i progressi o la memoria.</p>
            <button type="button" className="primary" disabled={locked || practice.refusal?.exhaustedTargetId === selected.targetId} onClick={() => begin('train')}>Allenati senza voto</button>
          </> : <p>Chiedi prima al Tutor di spiegarti questo obiettivo.</p>}
        </div>
        <div className="practice-path">
          <h3>Prova valutata · Livello {selected.level}</h3>
          <p>La risposta può cambiare i progressi. Il Tutor commenterà l’esito.</p>
          {selected.covered && selected.state === 'unavailable'
            ? <p>La prova non è pronta. Puoi prepararla di nuovo in «Mappa ed esercizi».</p>
            : <button type="button" className="secondary" disabled={locked} onClick={() => begin(selected.covered ? 'trial' : 'known')}>
              {selected.completes ? 'Completa la risposta' : selected.covered ? 'Inizia la prova valutata' : 'Lo so già, inizia la prova valutata'}
            </button>}
        </div>
      </> : <>
        <label htmlFor={id}>Cerca tra gli obiettivi del nodo</label>
        <input ref={field} type="search" id={id} maxLength={TOPIC_MAX_LENGTH} value={query} onChange={(event) => setQuery(event.target.value)} />
        <p role="status">{matches.length ? 'Scegli un obiettivo. Poi decidi se allenarti o fare una prova.' : 'Nessun obiettivo trovato. Prova con una sola parola.'}</p>
        {!matches.length && <button className="ghost" type="button" onClick={() => { setQuery(''); field.current?.focus(); }}>Mostra tutti gli obiettivi</button>}
        <ul>{matches.map((goal) => <li key={goal.targetId}>
          <button type="button" className="secondary" onClick={() => setChosen(goal)}>
            <span>{goal.statement}</span>
            <small>Obiettivo {goal.number} · {goal.covered ? 'Già trattato' : 'Da spiegare'}</small>
          </button>
        </li>)}</ul>
      </>}
    {!changed && (busy || practice.message || practice.recovery) && <PracticeNotice practice={practice} />}
  </dialog>, document.body);
}
