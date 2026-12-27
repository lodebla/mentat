'use client';

import { useId, useState } from 'react';
import type { Work, WorkEvent } from './capstone-work';

type Field = Extract<WorkEvent, { type: 'write' }>['field'];
type Advance = Exclude<WorkEvent, { type: 'write' }>;
type Fixed = readonly (readonly [label: string, text: string])[];

function fixed(work: Exclude<Work, { phase: 'compose' }>): Fixed {
  const first = [['Elaborato', work.product], ['Previsione', work.prediction]] as const;
  if (work.phase === 'adapt') return first;
  const adapted = [...first, ['Adattamento', work.adaptation], ['Motivo della scelta', work.reason]] as const;
  return work.phase === 'check' ? adapted : [...adapted, ['Riscontro', work.observation]];
}

function Quoted({ texts }: { texts: Fixed }) {
  return texts.map(([label, text]) => <div key={label}>
    <p><strong>{label}</strong></p>
    <blockquote dir="auto">{text}</blockquote>
  </div>);
}

function showWarning(notice: HTMLParagraphElement | null) {
  notice?.scrollIntoView({ block: 'nearest' });
}

export function CapstoneEditor({ work, dispatch }: { work: Work; dispatch: (event: WorkEvent) => boolean }) {
  const id = useId();
  const [rejected, setRejected] = useState(false);

  function field(name: Field, label: string, hint: string, value: string) {
    return <>
      <label htmlFor={`${id}-${name}`}>{label}</label>
      <textarea id={`${id}-${name}`} rows={5} dir="auto" autoComplete="off" autoCorrect="off" spellCheck={false}
        aria-describedby={`${id}-${name}-hint`} value={value}
        onChange={(event) => { setRejected(false); dispatch({ type: 'write', field: name, text: event.target.value }); }} />
      <small id={`${id}-${name}-hint`}>{hint}</small>
    </>;
  }

  function advance(label: string, event: Advance, warning: string) {
    return <>
      <div className="teach-actions">
        <button type="button" className="primary" aria-describedby={rejected ? `${id}-warning` : undefined}
          onClick={() => setRejected(!dispatch(event))}>{label}</button>
      </div>
      {rejected && <p ref={showWarning} role="alert" id={`${id}-warning`}>{warning}</p>}
    </>;
  }

  if (work.phase === 'compose') return <>
    <h3 data-first tabIndex={-1}>Prepara un elaborato per un destinatario</h3>
    <p>Collega i nodi in un piano, un calcolo o un testo che una persona possa usare per decidere.</p>
    {field('product', 'Elaborato', 'Indica a chi è rivolto e che cosa deve fare.', work.product)}
    {field('prediction', 'Previsione', 'Il risultato che ti aspetti e un controllo che potrebbe smentirlo.', work.prediction)}
    <p><small>Fissa i due testi prima del nuovo caso. Dopo potrai consultarli, non modificarli.</small></p>
    {advance('Fissa la prima versione', { type: 'submit' }, 'Scrivi elaborato e previsione con testi diversi tra loro.')}
  </>;

  if (work.phase === 'adapt') return <>
    <h3 data-first tabIndex={-1}>Adatta a una condizione diversa</h3>
    <p className="study-advice">Chi deve decidere non ha la risorsa principale che hai previsto.
      Se il vincolo non si applica al tuo caso, dimezza il tempo disponibile. Che cosa proponi ora?</p>
    <details><summary>Prima versione fissata</summary><Quoted texts={fixed(work)} /></details>
    {field('adaptation', 'Adattamento', 'La versione modificata. Indica quale vincolo cambia.', work.adaptation)}
    {field('reason', 'Motivo della scelta', 'Perché mantieni o cambi la decisione della prima versione.', work.reason)}
    {advance('Fissa l’adattamento', { type: 'apply' }, 'Scrivi adattamento e motivo con testi diversi tra loro e dalla prima versione.')}
  </>;

  if (work.phase === 'check') {
    const texts = fixed(work);
    return <>
      <h3 data-first tabIndex={-1}>Confronta la previsione con il risultato reale</h3>
      <Quoted texts={[['La tua previsione', work.prediction]]} />
      <p>Quando hai un riscontro reale, scrivi con che cosa hai controllato e l’eventuale scarto dalla previsione.</p>
      {field('observation', 'Riscontro', 'Manca una prova? Lascia vuoto il campo. Se il risultato coincide, indica come lo hai verificato.', work.observation)}
      <details><summary>Versioni fissate</summary><Quoted texts={texts.filter(([label]) => label !== 'Previsione')} /></details>
      {advance('Registra il riscontro', { type: 'record' }, 'Indica la fonte o il controllo, senza copiare un testo già fissato.')}
    </>;
  }

  const texts = fixed(work);
  return <>
    <h3 data-first tabIndex={-1}>Riscontro annotato</h3>
    <p>I testi restano come li hai scritti. Mentat non assegna un esito al riscontro.</p>
    <Quoted texts={texts} />
  </>;
}
