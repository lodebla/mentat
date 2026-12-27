'use client';

import { useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { isTutorTopic, type ProjectSnapshot } from '@mentat/contract';
import { TOPIC_MAX_LENGTH, unrevealedStudy } from './tutor-commands';
import { currentVerification, exposed, markKey, matches, openVerification, startEntry, transition, verificationEntry, verificationLabels, type TabMark, type VerifyAnchor, type VerifyEvent, type VerifySource, type VerifyState } from './verify-concept';
import { nextCase, type Case } from './verify-path';
import { copyAnswers, VerificationTask } from './verify-questions';

const explanation = {
  none: 'Non ho un esercizio adatto per orientarti. Prova a memoria.',
  recognize: 'Dopo l’ultimo esercizio ti propongo di partire da un confronto.',
  recall: 'In base all’ultimo esercizio ti propongo di partire dalla memoria.',
  apply: 'In base all’ultimo esercizio ti propongo un caso. Puoi cambiarlo se lo conosci.',
};

function Choose({ state, source, dispatch, labels, context, setContext }: {
  state: Extract<VerifyState, { phase: 'search' }>; source: VerifySource; dispatch(event: VerifyEvent): void; labels: Map<string, string>;
  context: string; setContext(value: string): void;
}) {
  const id = useId();
  const title = state.query.trim();
  const results = matches(source, state.query);
  const distinct = results.filter((node) => labels.has(node.id));
  const ambiguous = new Set(results.filter((node) => !labels.has(node.id)).map((node) => node.title));
  const invalid = !!title && !isTutorTopic(title);
  const own = { type: 'own', context } as const;
  const usable = !!context.trim() && transition(state, own, source).phase === 'plan';
  return <>
    <label htmlFor={`${id}-query`}>Quale concetto vuoi verificare?</label>
    <input id={`${id}-query`} data-first autoComplete="off" value={state.query} aria-describedby={`${id}-results`} aria-invalid={invalid}
      onChange={(event) => { setContext(''); dispatch({ type: 'search', query: event.target.value }); }} />
    <p role="status" id={`${id}-results`}>{invalid ? `Usa una sola riga, fino a ${TOPIC_MAX_LENGTH} caratteri.`
      : !results.length ? 'Nessun nodo trovato. Cambia il nome o precisa il contesto.'
      : ambiguous.size ? `Più nodi hanno lo stesso nome e gli stessi prerequisiti (${[...ambiguous].join(', ')}). ${title ? 'Precisa il contesto' : 'Scrivi il nome e precisa il contesto'} per provare senza usare lo storico.`
      : title && results.length > 1 ? 'Ci sono più possibilità. Quale intendi?' : 'Scegli un nodo della mappa.'}</p>
    {!!distinct.length && <ul className="verify-options">{distinct.map((node) => <li key={node.id}>
      <button type="button" onClick={() => dispatch({ type: 'choose', id: node.id })}>{node.title}<small>{labels.get(node.id)}</small></button>
    </li>)}</ul>}
    {title && !invalid && <>
      <label htmlFor={`${id}-context`}>{distinct.length || !ambiguous.size ? 'Intendi altro? ' : ''}Precisa il contesto</label>
      <input id={`${id}-context`} placeholder="Per esempio, nelle reti di trasporto" value={context} onChange={(event) => setContext(event.target.value)}
        autoComplete="off" aria-describedby={`${id}-scope`} aria-invalid={!!context.trim() && !usable} />
      <p id={`${id}-scope`} role="status">{context.trim() && !usable ? `Aggiungi un dettaglio diverso dal nome, in una riga di massimo ${TOPIC_MAX_LENGTH} caratteri.` : 'Fuori dalla mappa non uso lo storico.'}</p>
      <div className="teach-actions"><button type="button" disabled={!usable} onClick={() => dispatch(own)}>Usa questo contesto</button></div>
    </>}
  </>;
}

export function reserveMark(key: string, turn: string): TabMark {
  try {
    const previous = sessionStorage.getItem(key);
    if (previous !== turn) sessionStorage.setItem(key, turn);
    return { available: true, turn: previous };
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
    return { available: false };
  }
}

function releaseMark(key: string, turn: string) {
  try {
    if (sessionStorage.getItem(key) === turn) sessionStorage.removeItem(key);
  } catch (error) {
    if (!(error instanceof DOMException)) throw error;
  }
}

export type VerificationRequest = { anchor: VerifyAnchor; topic?: string; composer: RefObject<HTMLTextAreaElement | null> };

export function useVerification(snapshot: ProjectSnapshot) {
  const [opened, open] = useState<VerificationRequest>();
  const [firstCase, setFirstCase] = useState<Case>('apply');
  const current = opened ? verificationEntry(snapshot) : null;
  function close(next: Case | undefined) {
    if (next) setFirstCase(next);
    open(undefined);
    requestAnimationFrame(() => opened?.composer.current?.focus());
  }
  return {
    open,
    dialog: opened && <VerifyConceptDialog source={snapshot} opened={opened} current={current === 'assessment' ? null : current}
      firstCase={firstCase} finish={close} />,
  };
}

function VerifyConceptDialog({ source, opened, current, firstCase, finish }: {
  source: ProjectSnapshot; opened: VerificationRequest; current: VerifyAnchor | null; firstCase: Case; finish(next: Case | undefined): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [state, setState] = useState(() => openVerification(source, opened.topic));
  const [stale, setStale] = useState(false);
  const [context, setContext] = useState('');
  const [practice, setPractice] = useState('');
  const path = state.phase === 'run' ? state.path : undefined;
  const question = path?.phase === 'question' ? path.current.step : path?.phase === 'extend' ? 'extend' : undefined;
  const closed = path?.phase === 'compare' || path?.phase === 'help';
  function close() {
    if (state.phase === 'run' && !stale && state.path.entry === 'fresh' && !exposed(state.path)) {
      releaseMark(markKey(opened.anchor, state.subject), opened.anchor.afterTurnId);
    }
    finish(path && nextCase(path));
  }
  // Showing a solution in another tab updates the card without starting a new turn.
  const [hidden, setHidden] = useState<Set<string>>();
  const revealed = useMemo(() => hidden && source.conversation?.entries.some((entry) =>
    hidden.has(entry.entryId) && !unrevealedStudy(entry)), [hidden, source.conversation]);
  if (!stale && (revealed || !currentVerification(opened.anchor, current, state, source))) setStale(true);
  const labels = useMemo(() => verificationLabels(source.roadmap), [source.roadmap]);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.scrollTop = 0;
    const field = element.querySelector<HTMLElement>('[data-first]');
    field?.focus({ preventScroll: true });
    if (field && field.getBoundingClientRect().bottom > element.getBoundingClientRect().bottom) field.scrollIntoView({ block: 'nearest' });
  }, [state.phase, question, stale]);
  function dispatch(event: VerifyEvent) {
    if (event.type === 'change') setContext('');
    setState((previous) => transition(previous, event, source));
  }
  const subject = state.phase === 'search' ? null : state.subject;
  function confirm() {
    if (state.phase !== 'plan') return;
    const { anchor } = opened;
    const mark = reserveMark(markKey(anchor, state.subject), anchor.afterTurnId);
    const entry = startEntry(source.conversation!.entries, anchor, state.subject, mark);
    if (entry === 'fresh') {
      const { subject } = state;
      const cards = source.conversation!.entries.filter((card) => card.example && unrevealedStudy(card)
        && (subject.kind === 'own' || (card.nodeId ?? anchor.conceptId) === subject.id));
      if (cards.length) setHidden(new Set(cards.map((card) => card.entryId)));
    }
    dispatch({ type: 'confirm', firstCase, entry });
  }
  const targets = subject?.kind === 'node' && closed
    ? source.roadmap?.proposal?.targets.filter((target) => target.conceptId === subject.id) : undefined;
  let answer = '';
  if (stale) {
    const topic = state.phase === 'search' ? [state.query, context].filter(Boolean).join('\n')
      : state.subject.kind === 'own' ? `${state.subject.title}\n${state.subject.context}` : '';
    answer = [topic, path && copyAnswers(path, practice)].filter(Boolean).join('\n\n');
  }
  return createPortal(<dialog ref={dialog} aria-label="Verifica privata" className="study-coach teach-back verify-concept" data-compact
    onCancel={close} onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>Verifica privata</h2><button className="ghost small" type="button" onClick={close}>Chiudi</button></header>
    {stale ? <>
      <p role="alert" tabIndex={-1} data-first>La sessione o i dati sono cambiati. Chiudi e riapri la verifica prima di continuare.</p>
      {answer && <><label htmlFor={id}>Copia il tuo testo prima di chiudere</label><textarea id={id} rows={4} readOnly value={answer} /></>}
    </> : state.phase === 'search' ? <Choose state={state} source={source} dispatch={dispatch} labels={labels} context={context} setContext={setContext} /> : <>
      <h3 id={`${id}-subject`} data-first={!question || undefined} tabIndex={-1}>{state.subject.title}</h3>
      <small>{state.subject.kind === 'own' ? state.subject.context : labels.get(state.subject.id)}</small>
      {state.phase === 'plan' && <>
        <p>Nessun voto. Il nodo non cambia.</p>
        <p className="study-advice">{explanation[state.advice]}</p>
        <fieldset>
          <legend>Da dove vuoi iniziare?</legend>
          <div className="teach-roles">
            <label><input type="radio" name={id} checked={state.start === 'recognize'} onChange={() => dispatch({ type: 'start', start: 'recognize' })} />Riconoscerlo</label>
            <label><input type="radio" name={id} checked={state.start === 'recall'} onChange={() => dispatch({ type: 'start', start: 'recall' })} />Ricordarlo</label>
            <label><input type="radio" name={id} checked={state.start === 'apply'} onChange={() => dispatch({ type: 'start', start: 'apply' })} />Usarlo in un caso</label>
          </div>
          <p>{state.start === 'recognize' ? 'Scegli una coppia di esempi. Non devi scrivere una definizione.'
            : state.start === 'recall' ? 'Rispondi senza appunti. Per il controllo personale serve anche un caso nuovo.'
            : 'Prendi una decisione. Non serve una definizione completa.'}</p>
        </fieldset>
        <div className="teach-actions verify-plan-actions">
          <button type="button" onClick={() => dispatch({ type: 'change' })}>Cambia concetto</button>
          <button type="button" className="primary" onClick={confirm}>Conferma e inizia</button>
        </div>
      </>}
      {state.phase === 'run' && <VerificationTask path={state.path} firstCase={state.firstCase} id={id} subject={state.subject.title}
        send={(event) => dispatch({ type: 'respond', event })} practice={practice} onPractice={setPractice} />}
      {!!targets?.length && <details><summary>Confronta con gli obiettivi della mappa</summary>
        <ul>{targets.map((target) => <li key={target.id}>{target.statement}</li>)}</ul>
        <p>Sono gli obiettivi del nodo, non una correzione del tuo testo.</p>
      </details>}
      {closed && <>
        <p><small>Chiudendo o ricaricando perdi i testi.</small></p>
        <div className="teach-actions"><button type="button" onClick={close}>Torna alla chat</button></div>
      </>}
    </>}
  </dialog>, document.body);
}
