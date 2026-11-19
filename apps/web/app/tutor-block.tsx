'use client';

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { TutorBlock } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { StaticArtifactDisplay } from './static-artifact';
import { CodeCitations } from './code-citations';

const BLOCK_LABELS = { steps: 'Spiegazione a passi', compare: 'Confronto', predict: 'Previsione' } as const;

/** Mentat components filled with Tutor contents: navigable steps, a complete comparison table, a locked prediction. */
export function TutorBlockDisplay({ block, projectId }: { block: TutorBlock; projectId: string }) {
  return <figure className="tutor-block" style={{ marginInline: 0, maxWidth: '100%' }} aria-label={BLOCK_LABELS[block.type]}>
    {block.type === 'steps' ? <StepsBlock block={block} projectId={projectId} /> : block.type === 'compare' ? <CompareBlock block={block} /> : <PredictBlock block={block} projectId={projectId} />}
    <figcaption><details><summary>Descrizione testuale</summary><p>{block.semanticSummary}</p></details></figcaption>
  </figure>;
}

/**
 * The learner chooses once. The choice counts only when the server has stored it: the block never shows an
 * unconfirmed choice as final, and what it shows afterwards always comes from the stored choice.
 */
function PredictBlock({ block, projectId }: { block: Extract<TutorBlock, { type: 'predict' }>; projectId: string }) {
  const client = useMemo(() => new MentatClient(), []);
  const group = useId();
  const [selected, setSelected] = useState<number | null>(null);
  const [state, setState] = useState<{ kind: 'idle' } | { kind: 'saving' } | { kind: 'saved'; choice: number } | { kind: 'error'; message: string }>({ kind: 'idle' });
  // A repeated attempt for the same option is the same command, so it can never record two choices.
  const command = useRef<{ choice: number; commandId: string } | null>(null);
  const choice = block.choice ?? (state.kind === 'saved' ? state.choice : undefined);
  const locked = choice !== undefined;
  const confirm = () => {
    if (selected === null || locked) return;
    if (command.current?.choice !== selected) command.current = { choice: selected, commandId: newCommandId() };
    setState({ kind: 'saving' });
    client.recordArtifactInteraction(projectId, { commandId: command.current.commandId, artifactId: block.artifactId, choice: selected }).then(
      () => setState({ kind: 'saved', choice: selected }),
      (error: unknown) => setState({ kind: 'error', message: error instanceof MentatApiError && error.status === 409 ? 'La previsione era già stata scelta e non si cambia.' : 'La previsione non è stata salvata: riprova.' }),
    );
  };
  return <div role="group" aria-labelledby={`${group}-question`}>
    <p id={`${group}-question`}><strong>{block.question}</strong></p>
    <fieldset disabled={locked || state.kind === 'saving'} style={{ minWidth: 0 }}>
      <legend>Scegli la tua previsione</legend>
      {block.options.map((option, index) => <label key={`${index}:${option}`} style={{ display: 'block', overflowWrap: 'anywhere' }}>
        <input type="radio" name={group} value={index + 1} checked={locked ? choice === index + 1 : selected === index + 1} onChange={() => setSelected(index + 1)} /> {option}
      </label>)}
    </fieldset>
    {locked
      ? <p role="status">Previsione bloccata: hai scelto «{block.options[choice - 1]}».</p>
      : <button type="button" onClick={confirm} disabled={selected === null || state.kind === 'saving'}>Conferma la previsione</button>}
    {state.kind === 'saving' && <p role="status">Sto salvando la previsione…</p>}
    {state.kind === 'error' && <p role="alert">{state.message}</p>}
    {block.reveal && <section aria-label="Risultato" style={{ maxWidth: '100%' }}>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{block.reveal.text}</p>
      {block.reveal.artifacts?.map((artifact) => <StaticArtifactDisplay key={artifact.artifactId} artifact={artifact} projectId={projectId} />)}
    </section>}
  </div>;
}

function StepsBlock({ block, projectId }: { block: Extract<TutorBlock, { type: 'steps' }>; projectId: string }) {
  const client = useMemo(() => new MentatClient(), []);
  const [step, setStep] = useState(block.step ?? 1);
  const [unsaved, setUnsaved] = useState(false);
  // Recordings go out in order, so the latest ArtifactEvent is the last step the learner reached.
  const recording = useRef(Promise.resolve());
  // The reached step comes back from the latest ArtifactEvent, also from other tabs.
  useEffect(() => { if (block.step !== undefined) setStep(block.step); }, [block.step, block.version]);
  const total = block.steps.length;
  const current = block.steps[step - 1]!;
  const go = (next: number) => {
    if (next < 1 || next > total || next === step) return;
    setStep(next);
    recording.current = recording.current.then(() => client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: block.artifactId, step: next }))
      .then(() => setUnsaved(false), () => setUnsaved(true));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowRight') { event.preventDefault(); go(step + 1); }
    if (event.key === 'ArrowLeft') { event.preventDefault(); go(step - 1); }
  };
  return <div role="group" aria-roledescription="passi" aria-label={`Passo ${step} di ${total}`} tabIndex={0} onKeyDown={onKeyDown}>
    <p aria-live="polite"><strong>Passo {step} di {total}</strong></p>
    <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{current.text}</p>
    {current.citations && <CodeCitations citations={current.citations} projectId={projectId} />}
    {current.artifacts?.map((artifact) => <StaticArtifactDisplay key={artifact.artifactId} artifact={artifact} />)}
    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
      <button type="button" onClick={() => go(step - 1)} disabled={step === 1}>Indietro</button>
      <button type="button" onClick={() => go(step + 1)} disabled={step === total}>Avanti</button>
    </div>
    {unsaved && <p role="status">Il passo raggiunto non è stato salvato: lo ritroverai dall’ultimo salvato.</p>}
  </div>;
}

function CompareBlock({ block }: { block: Extract<TutorBlock, { type: 'compare' }> }) {
  return <div style={{ maxWidth: '100%', overflowX: 'auto' }} tabIndex={0} role="region" aria-label="Tabella di confronto">
    <table>
      <caption>Confronto fra {block.alternatives.join(', ')}</caption>
      <thead><tr><th scope="col">Criterio</th>{block.alternatives.map((alternative) => <th key={alternative} scope="col">{alternative}</th>)}</tr></thead>
      <tbody>{block.criteria.map((criterion, row) => <tr key={criterion}><th scope="row">{criterion}</th>{block.alternatives.map((alternative, column) => <td key={alternative}>{block.cells[row]?.[column]}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}
