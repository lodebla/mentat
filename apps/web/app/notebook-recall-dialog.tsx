'use client';

import { useId, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { NOTEBOOK_LIMITS, type NotebookPassage } from '@mentat/contract';
import { MentatApiError } from '@mentat/sdk';
import { gapPrefix, noteText, recall, startRecall, teachText } from './notebook-recall';
import { Field, fieldHintIds } from './ui';

export function NotebookRecallDialog({ passage, quote, stale, onSave, onTeach, onClose }: {
  passage: NotebookPassage; quote: string; stale: boolean;
  onSave(note: string, message: string): Promise<void>;
  onTeach?: (text: string) => boolean;
  onClose(): void;
}) {
  const [state, dispatch] = useReducer(recall, undefined, startRecall);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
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
  const tooLong = passage.end - passage.start > NOTEBOOK_LIMITS.passage;
  const blocked = stale || saving || tooLong;
  const hint = covered ? 'Il brano è coperto. Spiega come funziona o perché. Non ricevi un voto.'
    : gap ? 'Quale dato ti servirebbe per decidere? Salvi solo il dubbio.'
    : state.first === null ? 'Hai riletto il brano. Puoi prendere una nota senza voto.'
    : 'Quale punto del brano conferma o cambia la tua idea? Puoi correggere il testo.';
  const title = covered ? 'A parole tue' : gap ? 'Il brano non basta' : 'Confronta con il testo';
  const field = <Field id={id} label={gap ? 'Quale informazione manca?' : 'La tua spiegazione'} hint={hint} count={value.length} max={limit}>
    <textarea id={id} ref={input} value={value} rows={4} maxLength={limit} readOnly={saving} aria-describedby={fieldHintIds(id, { hint })}
      data-testid={gap ? 'notebook-reader-question' : 'notebook-reader-explanation-field'}
      onChange={(event) => dispatch({ type: gap ? 'ask' : 'write', text: event.target.value })} />
  </Field>;
  async function save() {
    if (blocked || !note) return;
    setSaving(true);
    setError('');
    try {
      await onSave(note, gap ? 'Dubbio salvato come nota.' : 'Spiegazione salvata come nota.');
    } catch (reason) {
      setSaving(false);
      setError(reason instanceof MentatApiError && reason.status === 409
        ? 'Il brano è cambiato. Copia il testo e riapri la fonte.' : 'Nota non salvata. Riprova.');
    }
  }
  return <dialog ref={dialog} aria-labelledby={`${id}-title`} className="notebook-modal nr-recall" data-testid="notebook-reader-panel"
    data-kind={covered ? 'cover' : state.phase} onCancel={(event) => { event.preventDefault(); event.stopPropagation(); if (!saving) onClose(); }}>
    <div className="nr-form">
      <h3 id={`${id}-title`} tabIndex={-1} ref={heading}>{title}</h3>
      {covered ? field : <div className="nr-compare">
        <section aria-label="Il testo"><h4>Il testo</h4><blockquote className="nr-source" tabIndex={0}>{quote}</blockquote></section>
        <div>{field}
          {state.first !== null && (gap || state.first !== state.draft) && <details>
            <summary>Primo tentativo</summary><p className="nr-source">{state.first}</p>
          </details>}
        </div>
      </div>}
      {stale ? <p role="alert">La fonte è cambiata. Copia il testo e riapri il brano.</p>
        : tooLong ? <p role="alert">Per salvare o inviare, seleziona un brano più breve.</p>
        : error && <p role="alert">{error}</p>}
      <div className="nr-row">
        {covered ? <>
          <button type="button" className="primary" disabled={!value.trim()} data-testid="notebook-reader-compare" onClick={() => dispatch({ type: 'compare' })}>Confronta con il testo</button>
          {!value.trim() && <button type="button" onClick={() => dispatch({ type: 'read' })}>Rileggi il brano</button>}
        </> : <>
          <button type="button" disabled={blocked || !note} data-testid="notebook-reader-note" onClick={() => void save()}>{gap ? 'Salva il dubbio' : 'Salva come nota'}</button>
          {explanation && onTeach && <button type="button" className="primary" aria-haspopup="dialog" disabled={blocked}
            onClick={() => { if (!onTeach(explanation)) setError('Teach Back non è disponibile. Puoi salvare una nota o riprovare dalla chat di studio.'); }}>Apri Teach Back</button>}
          <button type="button" className="ghost" disabled={saving} onClick={() => { setError(''); dispatch({ type: gap ? 'back' : 'gap' }); }}>
            {gap ? 'Torna al confronto' : 'Il brano non basta'}
          </button>
        </>}
        <button type="button" className="ghost" disabled={saving} data-testid="notebook-reader-cancel" onClick={onClose}>Chiudi senza salvare</button>
      </div>
    </div>
  </dialog>;
}
