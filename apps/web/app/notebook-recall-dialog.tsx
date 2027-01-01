'use client';

import { useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { NOTEBOOK_LIMITS, type NotebookPassage } from '@mentat/contract';
import { MentatApiError } from '@mentat/sdk';
import { gapPrefix, noteText, recall, sameWords, startRecall, teachText } from './notebook-recall';
import { Field, fieldHintIds } from './ui';

type SaveState = 'editing' | 'saving' | 'unconfirmed' | 'stale' | 'rejected';

export function NotebookRecallDialog({ passage, quote, stale, onSave, onTeach, onClose }: {
  passage: NotebookPassage; quote: string; stale: boolean;
  onSave(note: string, message: string): Promise<void>;
  onTeach?: (text: string) => boolean;
  onClose(): void;
}) {
  const [state, dispatch] = useReducer(recall, undefined, startRecall);
  const [saveState, setSaveState] = useState<SaveState>('editing');
  const [teachFailed, setTeachFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  useLayoutEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    return () => modal.close();
  }, []);
  useLayoutEffect(() => {
    if (state.phase === 'compare') heading.current?.focus();
    else input.current?.focus();
  }, [state.phase]);

  const covered = state.phase === 'recall';
  const gap = state.phase === 'gap';
  const value = gap ? state.question : state.draft;
  const limit = NOTEBOOK_LIMITS.passage - (gap ? gapPrefix.length : 0);
  const note = noteText(state);
  const explanation = teachText(state);
  const first = covered ? null : state.first;
  const repeated = useMemo(() => first !== null && sameWords(first, quote), [first, quote]);
  const tooLong = passage.end - passage.start > NOTEBOOK_LIMITS.passage;
  const saving = saveState === 'saving';
  const retry = saveState === 'unconfirmed';
  const outdated = stale || saveState === 'stale';
  const blocked = saving || outdated || tooLong || !note;
  const hint = covered ? 'Il brano è coperto. Come funziona o perché succede? Non ricevi un voto.'
    : gap ? 'Quale dato ti manca per decidere? Salvi solo il dubbio.'
    : first === null ? 'Hai riletto il brano. Quale punto vuoi ricordare?'
    : repeated && state.draft === first ? 'Hai usato le stesse parole del brano. Come lo spiegheresti con un esempio?'
    : 'Quale dettaglio conferma o cambia la tua spiegazione? Puoi correggerla qui.';
  const title = covered ? 'A parole tue' : gap ? 'Il brano non basta' : first === null ? 'Rileggi il brano' : 'Confronta con il testo';
  const label = gap ? 'Quale informazione manca?' : !covered && first === null ? 'La tua nota' : 'La tua spiegazione';
  const field = <Field id={id} label={label} hint={hint} count={value.length} max={limit}>
    <textarea id={id} ref={input} value={value} rows={4} maxLength={limit} readOnly={saving || retry} aria-describedby={fieldHintIds(id, { hint })}
      data-testid={gap ? 'notebook-reader-question' : 'notebook-reader-explanation-field'}
      onChange={(event) => dispatch({ type: gap ? 'ask' : 'write', text: event.target.value })} />
  </Field>;

  async function save() {
    if (blocked) return;
    setSaveState('saving');
    try {
      await onSave(note, gap ? 'Dubbio salvato come nota.' : first === null ? 'Nota salvata.' : 'Spiegazione salvata come nota.');
    } catch (reason) {
      // ProjectNotebook retries the same command only for the same payload. Its receipt may be lost after commit.
      if (!(reason instanceof MentatApiError) || reason.status >= 500) setSaveState('unconfirmed');
      else if (reason.status === 404 || reason.status === 409) setSaveState('stale');
      else setSaveState('rejected');
    }
  }

  return <dialog ref={dialog} aria-labelledby={`${id}-title`} className="notebook-modal nr-recall" data-testid="notebook-reader-panel"
    data-kind={covered ? 'cover' : state.phase} onCancel={(event) => { event.preventDefault(); event.stopPropagation(); if (!saving) onClose(); }}>
    <div className="nr-form">
      <h3 id={`${id}-title`} tabIndex={-1} ref={heading}>{title}</h3>
      {covered ? field : <div className="nr-compare">
        <section aria-label="Il testo"><h4>Il testo</h4><blockquote className="nr-source" tabIndex={0}>{quote}</blockquote></section>
        <div>{field}
          {first !== null && (gap || first !== state.draft) && <details>
            <summary>Primo tentativo</summary><p className="nr-source" tabIndex={0}>{first}</p>
          </details>}
        </div>
      </div>}
      {outdated ? <p role="alert">La fonte è cambiata o non è più disponibile. Copia il testo prima di chiudere.</p>
        : tooLong ? <p role="alert">Per salvare una nota, seleziona un brano più breve.</p>
        : retry ? <p role="alert">Manca la conferma del salvataggio. Riprova con lo stesso testo o controlla le note.</p>
        : saveState === 'rejected' ? <p role="alert">Nota non salvata. Controlla il testo e riprova.</p>
        : teachFailed ? <p role="alert">Teach Back non è disponibile. Puoi salvare una nota o riprovare dalla chat di studio.</p>
        : !covered && <p className="nr-muted">Il Tutor può cercare la nota se la salvi.</p>}
      <div className="nr-row">
        {covered ? <>
          <button type="button" className="primary" disabled={!value.trim()} data-testid="notebook-reader-compare" onClick={() => dispatch({ type: 'compare' })}>Confronta con il testo</button>
          {!value.trim() && <button type="button" onClick={() => dispatch({ type: 'read' })}>Rileggi il brano</button>}
        </> : <>
          <button type="button" className={explanation && onTeach ? undefined : 'primary'} disabled={blocked} aria-busy={saving} data-testid="notebook-reader-note" onClick={() => void save()}>
            {saving ? 'Salvo…' : retry ? 'Riprova' : gap ? 'Salva il dubbio' : 'Salva come nota'}
          </button>
          {explanation && onTeach && <button type="button" className="primary" aria-haspopup="dialog" disabled={saving || retry || outdated || tooLong}
            onClick={() => setTeachFailed(!onTeach(explanation))}>Apri Teach Back</button>}
          <button type="button" disabled={saving || retry} onClick={() => { setTeachFailed(false); if (saveState === 'rejected') setSaveState('editing'); dispatch({ type: gap ? 'back' : 'gap' }); }}>
            {gap ? 'Torna al confronto' : 'Il brano non basta'}
          </button>
        </>}
        <button type="button" className="ghost" disabled={saving} data-testid="notebook-reader-cancel" onClick={onClose}>{retry ? 'Chiudi' : 'Chiudi senza salvare'}</button>
      </div>
    </div>
  </dialog>;
}
