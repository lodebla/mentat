'use client';

import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { SessionClosure } from '@mentat/contract';
import { InlineMarkdown } from './tutor-markdown';

/**
 * ⋯ in the header of the study session: the actions that leave it on purpose. Only «Metti in pausa» lives here (T19); closing the tab
 * or the app never ends a session.
 */
export function SessionMenu({ projectId, disabled, onEnd }: { projectId: string; disabled: boolean; onEnd: () => void }) {
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape' || !open) return;
    // The study screen is a modal dialog that closes on Escape: here Escape only closes the menu.
    event.preventDefault();
    event.stopPropagation();
    setOpen(false);
    toggle.current?.focus();
  }
  return <div className="session-menu" onKeyDown={keyDown}>
    <button ref={toggle} type="button" data-testid={`session-menu-${projectId}`} aria-label="Altre azioni della sessione" aria-haspopup="true" aria-expanded={open} onClick={() => setOpen((value) => !value)}><span aria-hidden="true">⋯</span></button>
    {open && <div role="group" aria-label="Altre azioni della sessione">
      <button type="button" data-testid={`session-end-${projectId}`} disabled={disabled} onClick={() => { setOpen(false); toggle.current?.focus(); onEnd(); }}>Metti in pausa</button>
    </div>}
  </div>;
}

function nextReviewWords(closure: SessionClosure): string {
  const next = closure.nextReview;
  if (!next) return 'Nessun ripasso pianificato per ora.';
  if (next.kind === 'today') return 'C’è un ripasso di questo progetto nel piano di oggi.';
  if (Date.parse(next.dueAt) <= Date.parse(closure.endedAt)) return 'Un ripasso è già da fare: lo trovi in «Oggi» appena c’è posto nel piano.';
  return `Prossimo ripasso pianificato per ${new Date(next.dueAt).toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long' })}.`;
}

/**
 * The closure card of a session put in pause with «Metti in pausa», in words and without scores: what it addressed and learned, the questions
 * left open (found again next time) and the next planned review, with «Torna al progetto» and «Oggi». It takes the focus when shown.
 */
export function SessionClosureCard({ closure, nodeTitle, onProject, onToday }: { closure: SessionClosure; nodeTitle: string; onProject: () => void; onToday: () => void }) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  return <section aria-labelledby="session-closure-title" data-testid="session-closure">
    <h2 id="session-closure-title" ref={heading} tabIndex={-1}>Sessione su {nodeTitle} in pausa</h2>
    <h3>Cosa hai affrontato</h3>
    {closure.targets.length > 0 ? <ul>{closure.targets.map((target) => <li key={target.targetId}>
      {/* A statement that ends with its own full stop does not get «.:» before its state. */}
      {target.statement.replace(/[.:\s]+$/, '')}: {target.evaluationPending ? 'valutazione in corso, l’esito arriva anche a sessione in pausa.' : target.learned ? 'appreso in questa sessione.' : 'affrontato in questa sessione.'}
    </li>)}</ul> : <p>In questa sessione non hai ancora affrontato obiettivi con un esercizio.</p>}
    <h3>Domande aperte</h3>
    {closure.openQuestions.length > 0 ? <>
      <p>Da «Sessioni» riapri questa chat. Se non vedi la domanda, scegli «Mostra messaggi precedenti», poi «Rispondi».</p>
      <ul>{closure.openQuestions.map((question) => <li key={question.entryId}><InlineMarkdown text={question.text} /></li>)}</ul>
    </> : <p>Nessuna domanda è rimasta aperta.</p>}
    <h3>Prossimo ripasso</h3>
    <p>{nextReviewWords(closure)}</p>
    <div className="actions">
      <button type="button" data-testid={`session-closure-project-${closure.sessionId}`} onClick={onProject}>Torna al progetto</button>
      <button type="button" data-testid={`session-closure-today-${closure.sessionId}`} onClick={onToday}>Oggi</button>
    </div>
  </section>;
}
