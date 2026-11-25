'use client';

import { useEffect, useRef } from 'react';

/**
 * Shown when a node change meets an exercise without an answer. Opening it records nothing: «Torna all’esercizio» is the default
 * (it holds the focus) and also the outcome of Esc; only «Rispondo “Non lo so” e cambio nodo» changes anything.
 */
export function LeaveExerciseDialog({ busy, onBack, onDontKnow, choosingNode = false }: { busy: boolean; onBack: () => void; onDontKnow: () => void; choosingNode?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby="leave-exercise-title"
      onCancel={(event) => { event.preventDefault(); onBack(); }}
    >
      <h2 id="leave-exercise-title">Hai un esercizio senza risposta</h2>
      <p>Per cambiare nodo rispondi all’esercizio oppure scegli «Non lo so»: così il Tutor sa a che punto sei.</p>
      <div className="actions">
        <button type="button" data-testid="leave-exercise-back" autoFocus onClick={onBack}>Torna all’esercizio</button>
        <button type="button" data-testid="leave-exercise-dont-know" disabled={busy} onClick={onDontKnow}>{choosingNode ? 'Scegli un nodo e rispondi “Non lo so” al cambio' : 'Rispondo “Non lo so” e cambio nodo'}</button>
      </div>
    </dialog>
  );
}
