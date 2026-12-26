'use client';

import { useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { isTutorTopic, type ProjectSnapshot } from '@mentat/contract';
import { TOPIC_MAX_LENGTH } from './tutor-commands';
import { currentVerification, matches, openVerification, transition, verificationEntry, verificationLabels, type VerifyAnchor, type VerifyEvent, type VerifySource, type VerifyState } from './verify-concept';

const explanation = {
  none: 'Non ho un esercizio adatto per orientarti. Prova a memoria.',
  recall: 'In base all’ultimo esercizio pertinente ti propongo di partire dalla memoria.',
  apply: 'In base all’ultimo esercizio pertinente ti propongo un caso nuovo.',
};

function Choose({ state, source, dispatch, labels }: {
  state: Extract<VerifyState, { phase: 'search' }>; source: VerifySource; dispatch(event: VerifyEvent): void; labels: Map<string, string>;
}) {
  const id = useId();
  const [context, setContext] = useState('');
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

export type VerificationRequest = { anchor: VerifyAnchor; topic?: string; composer: RefObject<HTMLTextAreaElement | null> };

export function useVerification(snapshot: ProjectSnapshot) {
  const [opened, open] = useState<VerificationRequest>();
  const current = opened ? verificationEntry(snapshot) : null;
  function close() {
    open(undefined);
    requestAnimationFrame(() => opened?.composer.current?.focus());
  }
  return {
    open,
    dialog: opened && <VerifyConceptDialog source={snapshot} opened={opened} current={current === 'assessment' ? null : current} close={close} />,
  };
}

function VerifyConceptDialog({ source, opened, current, close }: {
  source: VerifySource; opened: VerificationRequest; current: VerifyAnchor | null; close(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  const [state, setState] = useState(() => openVerification(source, opened.topic));
  const [stale, setStale] = useState(false);
  const [practice, setPractice] = useState('');
  if (!stale && !currentVerification(opened.anchor, current, state, source)) setStale(true);
  const labels = useMemo(() => verificationLabels(source.roadmap), [source.roadmap]);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.scrollTop = 0;
    element.querySelector<HTMLElement>('[data-first]')?.focus({ preventScroll: true });
  }, [state.phase, stale]);
  function dispatch(event: VerifyEvent) {
    setState((previous) => transition(previous, event, source));
  }
  const subject = state.phase === 'search' ? null : state.subject;
  const targets = subject?.kind === 'node' && (state.phase === 'compare' || state.phase === 'help')
    ? source.roadmap?.proposal?.targets.filter((target) => target.conceptId === subject.id) : undefined;
  const answer = state.phase === 'help' ? practice : 'answer' in state ? state.answer : '';
  return createPortal(<dialog ref={dialog} aria-label="Verifica privata" className="study-coach teach-back verify-concept" data-compact
    onCancel={close} onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <header><h2>Verifica privata</h2><button className="ghost small" type="button" onClick={close}>Chiudi</button></header>
    {stale ? <>
      <p role="alert" tabIndex={-1} data-first>La sessione o i dati sono cambiati. Chiudi e riapri la verifica prima di continuare.</p>
      {answer && <><label htmlFor={id}>Copia il tuo testo prima di chiudere</label><textarea id={id} rows={4} readOnly value={answer} /></>}
    </> : state.phase === 'search' ? <Choose state={state} source={source} dispatch={dispatch} labels={labels} /> : <>
      <h3 id={`${id}-subject`} data-first={state.phase !== 'question' || undefined} tabIndex={-1}>{state.subject.title}</h3>
      <small>{state.subject.kind === 'own' ? state.subject.context : labels.get(state.subject.id)}</small>
      {state.phase === 'plan' && <>
        <p>Solo questo concetto. Nessun voto né cambio di nodo.</p>
        <p className="study-advice">{explanation[state.advice]}</p>
        <fieldset>
          <legend>Che cosa vuoi riuscire a fare?</legend>
          <div className="teach-roles">
            <label><input type="radio" name={id} checked={state.start === 'recall'} onChange={() => dispatch({ type: 'start', start: 'recall' })} />Spiegarlo a memoria</label>
            <label><input type="radio" name={id} checked={state.start === 'apply'} onChange={() => dispatch({ type: 'start', start: 'apply' })} />Usarlo in un caso</label>
          </div>
          <p>{state.start === 'recall' ? 'Distinguilo da un’idea simile. Non serve risolvere un caso.' : 'Scegli come agire in una situazione nuova. Non serve una definizione completa.'}</p>
        </fieldset>
        <div className="teach-actions">
          <button type="button" onClick={() => dispatch({ type: 'change' })}>Cambia concetto</button>
          <button type="button" className="primary" onClick={() => dispatch({ type: 'confirm' })}>Conferma e inizia</button>
        </div>
      </>}
      {state.phase === 'question' && <>
        <p id={`${id}-question`}>{state.start === 'recall'
          ? 'Quale dettaglio distingue questo concetto da uno simile? Spiegalo con parole tue, senza appunti.'
          : 'In quale situazione nuova useresti questo concetto? Descrivi una decisione che cambierebbe e perché.'}</p>
        <label htmlFor={id}>Il tuo primo tentativo</label>
        <textarea data-first id={id} rows={4} autoComplete="off" aria-describedby={`${id}-subject ${id}-question ${id}-privacy`} value={state.answer}
          onChange={(event) => dispatch({ type: 'write', answer: event.target.value })} />
        <p><small id={`${id}-privacy`}>Il testo non viene inviato né valutato. Se chiudi o ricarichi la pagina, lo perdi.</small></p>
        <div className="teach-actions">{state.answer.trim()
          ? <button type="button" className="primary" onClick={() => dispatch({ type: 'compare' })}>Rivedi il tentativo</button>
          : <button type="button" onClick={() => dispatch({ type: 'help' })}>Non lo so, passa alla pratica</button>}</div>
      </>}
      {state.phase === 'compare' && <>
        <p>Il tuo primo tentativo</p><p className="study-advice verify-answer">{state.answer}</p>
        <h3>Mettilo alla prova</h3>
        <p>{state.start === 'recall' ? 'Trova un esempio che sembra adatto ma non lo è. Il dettaglio che hai scelto basta a escluderlo?'
          : 'Cambia un solo dato del caso. Quando smetteresti di prendere la stessa decisione?'}</p>
        <p>Quale parte sapresti difendere con un esempio e quale dovresti controllare?</p>
      </>}
      {state.phase === 'help' && <>
        <h3>Pratica guidata</h3>
        <p>Puoi consultare gli appunti. Questo esercizio ti aiuta a partire, non misura che cosa ricordi da solo.</p>
        <p id={`${id}-guide`}>{state.start === 'recall' ? 'Parti da un esempio noto. Completa «Sembra … ma si distingue perché …».'
          : 'Pensa a una decisione concreta. Completa «Se osservo … scelgo … perché …».'}</p>
        <label htmlFor={id}>Appunti di pratica</label>
        <textarea id={id} rows={3} value={practice} aria-describedby={`${id}-guide`} autoComplete="off" onChange={(event) => setPractice(event.target.value)} />
      </>}
      {!!targets?.length && <details><summary>Confronta con gli obiettivi della mappa</summary>
        <ul>{targets.map((target) => <li key={target.id}>{target.statement}</li>)}</ul>
        <p>Sono gli obiettivi del nodo, non una correzione del tuo testo.</p>
      </details>}
      {(state.phase === 'compare' || state.phase === 'help') && <>
        <p><small>Il testo resta qui fino alla chiusura o alla ricarica. Nessun voto.</small></p>
        <div className="teach-actions"><button type="button" onClick={close}>Torna alla chat</button></div>
      </>}
    </>}
  </dialog>, document.body);
}
