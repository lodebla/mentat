'use client';

import { useRef, useState, type KeyboardEvent } from 'react';
import { InlineMarkdown } from './tutor-markdown';
import { ISOLATED, isIsolated, TOPIC_MAX_LENGTH, REPHRASE_COMMANDS, type CommandTarget, type Isolated, type ParsedDraft, type RephraseCommand, type TutorCommand } from './tutor-commands';

export function RephraseControl({ entryId, latest, hasRepository, simplifyBlock, onChoose }: {
  entryId: string; latest: boolean; hasRepository: boolean; simplifyBlock: string | undefined; onChoose: (command: RephraseCommand) => void;
}) {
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
      {REPHRASE_COMMANDS.map((command) => command.choice === 'code' && !hasRepository ? null : <button key={command.choice} type="button" data-testid={`tutor-rephrase-${entryId}-${command.choice}`}
        disabled={command.choice === 'simplify' && !!simplifyBlock}
        aria-describedby={command.choice === 'simplify' && simplifyBlock ? `simplify-block-${entryId}` : undefined}
        onClick={() => { setOpen(false); toggle.current?.focus(); onChoose(command); }}>{command.label}</button>)}
      {simplifyBlock && <small id={`simplify-block-${entryId}`} role="status">{simplifyBlock}</small>}
    </div>}
  </div>;
}

export function RephrasedFrom({ original, isolated, sourceSeq, loading, onOriginal }: {
  original: string | undefined; isolated: Isolated | null; sourceSeq?: number; loading: boolean; onOriginal: (seq: number) => void;
}) {
  const label = isolated ? ISOLATED[isolated].from : 'Riformulazione di';
  return <p><small>{label}{original === undefined ? ' un messaggio precedente'
    : <>{isolated ? ' ' : ': '}«<InlineMarkdown text={excerptOf(original)} />»</>}</small>
    {sourceSeq !== undefined && <> <button type="button" className="ghost small" disabled={loading} onClick={() => onOriginal(sourceSeq)}>Vai all’originale</button></>}
  </p>;
}

function excerptOf(text: string): string {
  return text.length > 80 ? `${text.slice(0, 80).trimEnd()}…` : text;
}

export function commandOptionId(panelId: string, command: TutorCommand): string {
  return `${panelId}-${command.token}`;
}

function commandHint(parsed: Exclude<ParsedDraft, { kind: 'text' }>, target: CommandTarget): string {
  if (parsed.kind === 'unknown') return 'Comando sconosciuto. Per inviarlo come testo, mettilo tra virgolette.';
  if (parsed.kind === 'invalid_choice') return parsed.length > TOPIC_MAX_LENGTH
    ? `Accorcia la scelta (${parsed.length}/${TOPIC_MAX_LENGTH}). Alcuni simboli contano doppio.`
    : 'Scrivi solo la scelta su una riga, dopo /feynman e uno spazio.';
  if (parsed.kind === 'invalid_topic') return parsed.length > TOPIC_MAX_LENGTH
    ? `Accorcia l’argomento (${parsed.length}/${TOPIC_MAX_LENGTH}). Alcuni simboli contano doppio.`
    : 'Scrivi l’argomento su una riga, dopo uno spazio, senza caratteri di controllo.';
  if (target.kind === 'unavailable') return target.reason;
  if (parsed.kind === 'menu') return 'Tocca un comando o usa le frecce e Invio.';
  if (target.kind === 'verify') return 'Apri una verifica privata, senza voto né invio.';
  if (target.kind === 'recall') return 'Scrivi senza vedere la chat. Non invii nulla e il ripasso non cambia.';
  if (target.kind === 'project') return 'Scegli una competenza e prepara un elaborato. Non invii nulla e il ripasso non cambia.';
  if (target.kind === 'practice') return 'Cerca un obiettivo del nodo, poi scegli se allenarti o fare una prova valutata.';
  if (target.kind === 'socratic') return 'Una domanda alla volta. Solo “Dimmelo” chiede la spiegazione al Tutor.';
  if (parsed.command.choice === 'simplify') return 'Il Tutor usa parole più semplici. Controlla in quali casi vale la spiegazione. Nessun voto.';
  if (parsed.command.choice === 'example') return 'Vedi un esempio svolto, poi prova con dati diversi. Nessun voto.';
  if (isIsolated(parsed.command.choice)) return ISOLATED[parsed.command.choice].hint;
  if (parsed.command.token === 'feynman') return 'Apri il Critico e controlla la scelta prima di inviarla.';
  if (target.kind === 'teachback') return 'Apri Teach Back per scrivere la tua spiegazione. Non invii ancora nulla.';
  return parsed.topic ? 'Invia per chiedere la riformulazione.' : 'Puoi aggiungere il punto da chiarire prima di inviare.';
}

export function CommandPanel({ id, parsed, target, active, replying, withFiles, onComplete, onCancel }: {
  id: string; parsed: Exclude<ParsedDraft, { kind: 'text' }>; target: CommandTarget; active: TutorCommand | undefined; replying: boolean; withFiles: boolean;
  onComplete: (command: TutorCommand) => void; onCancel: () => void;
}) {
  const note = [replying && 'non vale come risposta alla domanda', withFiles && 'non invia i file, che restano per il prossimo messaggio'].filter(Boolean).join(' e ');
  return <div id={id} className="tutor-command" data-testid="tutor-command" role="group" aria-label="Comando del Tutor"
    onKeyDown={(event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }}>
    {parsed.kind === 'menu' && target.kind === 'ready' && <ul id={`${id}-list`} role="listbox" aria-label="Comandi del Tutor">
      {parsed.commands.map((command) => <li key={command.token} id={commandOptionId(id, command)} role="option" aria-selected={command === active} data-testid={`tutor-command-${command.token}`}
        onMouseDown={(event) => event.preventDefault()} onClick={() => onComplete(command)}><code>/{command.token}</code> {command.label}</li>)}
    </ul>}
    {parsed.kind === 'command' && target.kind === 'ready' && <p className="tutor-command-summary">{isIsolated(parsed.command.choice)
      ? <><strong>{ISOLATED[parsed.command.choice].title}</strong>{parsed.topic && <> su «{parsed.topic}»</>} · Da </>
      : <><strong>Versione {parsed.command.label}</strong> di </>}«<InlineMarkdown text={excerptOf(target.entry.text)} />»{note && <small> · {note}</small>}</p>}
    {parsed.kind === 'command' && target.kind === 'teachback' && <p className="tutor-command-summary">
      {parsed.command.token === 'feynman' ? <><strong>Critico</strong>{parsed.topic && <> · {parsed.topic}</>}</>
        : <><strong>Teach Back</strong> · {parsed.topic ?? 'Concetto attuale'}</>}{note && <small> · {note}</small>}</p>}
    {parsed.kind === 'command' && target.kind === 'verify' && <p className="tutor-command-summary">
      <strong>Verifica privata</strong> · {parsed.topic ?? 'Scegli il concetto'}{note && <small> · {note}</small>}</p>}
    {parsed.kind === 'command' && target.kind === 'recall' && <p className="tutor-command-summary">
      <strong>Richiamo a memoria</strong>{parsed.topic && <> · {parsed.topic}</>}{note && <small> · {note}</small>}</p>}
    {parsed.kind === 'command' && target.kind === 'project' && <p className="tutor-command-summary">
      <strong>Compito finale</strong>{parsed.topic && <> · {parsed.topic}</>}{note && <small> · {note}</small>}</p>}
    {parsed.kind === 'command' && target.kind === 'practice' && <p className="tutor-command-summary">
      <strong>Esercizi</strong> · {parsed.topic ?? 'Scegli un obiettivo'}{note && <small> · {note}</small>}</p>}
    {parsed.kind === 'command' && target.kind === 'socratic' && <p className="tutor-command-summary">
      <strong>Guida passo passo</strong> · {parsed.topic ?? 'Punto attuale'}{note && <small> · {note}</small>}</p>}
    <div className="tutor-command-foot">
      <span role="status" id={`${id}-status`} className="tutor-command-status">{commandHint(parsed, target)}</span>
      <button type="button" className="ghost small" data-testid="tutor-command-cancel" onClick={onCancel}>Annulla</button>
    </div>
  </div>;
}

export function FailedCommand({ command, topic, original, status, disabled, blockedReason, onRetry, onDiscard }: {
  command: RephraseCommand; topic: string | undefined; original: string | undefined; status: 'uncertain' | 'refused' | 'retrying'; disabled: boolean; blockedReason: string | undefined; onRetry: () => void; onDiscard: () => void;
}) {
  const retrying = status === 'retrying';
  const [label, request] = isIsolated(command.choice) ? [ISOLATED[command.choice].title, ISOLATED[command.choice].request] : [command.label, `la riformulazione ${command.label}`];
  return <p className="tutor-command-failed" data-testid="tutor-command-failed" aria-busy={retrying}>
    <span role={retrying ? 'status' : 'alert'}>↻ {label}{topic !== undefined && <> · su «{topic}»</>} di {original === undefined ? 'un messaggio precedente' : <>«<InlineMarkdown text={excerptOf(original)} />»</>}. {retrying ? 'Attendo la conferma.' : status === 'uncertain' ? 'Conferma non ricevuta. Puoi riprovare senza duplicare la richiesta.' : 'Richiesta rifiutata.'} {blockedReason}</span>
    <button type="button" className="small" data-testid="tutor-command-retry" aria-label={`Riprova ${request}`} disabled={disabled || !!blockedReason} onClick={onRetry}>Riprova</button>
    <button type="button" className="ghost small" data-testid="tutor-command-discard" aria-label={`Annulla ${request}`} disabled={retrying} onClick={onDiscard}>Annulla</button>
  </p>;
}
