'use client';

import { useRef, useState, type KeyboardEvent } from 'react';
import type { RephraseChoice } from '@mentat/contract';
import { InlineMarkdown } from './tutor-markdown';

const CHOICES: readonly { choice: RephraseChoice; label: string }[] = [
  { choice: 'shorter', label: 'più breve' },
  { choice: 'example', label: 'con un esempio' },
  { choice: 'diagram', label: 'con un diagramma' },
  { choice: 'detailed', label: 'più dettagliata' },
  { choice: 'code', label: 'mostrami il codice' },
];

/**
 * ↻ under a Tutor message: the only control, named «Riformula», opens the available forms. It is always shown under the latest Tutor
 * message and appears on the earlier ones with the mouse or the keyboard focus (styles.css); the parent does not render it
 * during an exercise. The choice is sent as a command; the explanation arrives at the end of the conversation.
 */
export function RephraseControl({ entryId, latest, hasRepository, onChoose }: { entryId: string; latest: boolean; hasRepository: boolean; onChoose: (choice: RephraseChoice) => void }) {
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
  return <div className={latest ? 'tutor-rephrase tutor-rephrase-latest' : 'tutor-rephrase'} onKeyDown={keyDown}>
    <button ref={toggle} type="button" data-testid={`tutor-rephrase-${entryId}`} aria-label="Riformula" aria-expanded={open} aria-controls={open ? `tutor-forms-${entryId}` : undefined} onClick={() => setOpen((value) => !value)}><span aria-hidden="true">↻</span></button>
    {open && <div id={`tutor-forms-${entryId}`} role="group" aria-label="Forma della riformulazione">
      {CHOICES.map(({ choice, label }) => choice === 'code' && !hasRepository ? null : <button key={choice} type="button" data-testid={`tutor-rephrase-${entryId}-${choice}`} onClick={() => { setOpen(false); toggle.current?.focus(); onChoose(choice); }}>{label}</button>)}
    </div>}
  </div>;
}

/** «Riformulazione di: …» above the new explanation, with the start of the original text it points to. */
export function RephrasedFrom({ original, loading, onOriginal }: { original: string | undefined; loading: boolean; onOriginal: () => void }) {
  const excerpt = original && original.length > 80 ? `${original.slice(0, 80).trimEnd()}…` : original;
  return <div className="tutor-original">
    <small>{excerpt ? <>Riformulazione di: «<InlineMarkdown text={excerpt} />»</> : 'Riformulazione di un messaggio precedente'}</small>
    <button type="button" className="ghost small" disabled={loading} onClick={onOriginal}>Vai all’originale</button>
  </div>;
}
