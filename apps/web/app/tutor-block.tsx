'use client';

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { TutorBlock } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';
import { StaticArtifactDisplay } from './static-artifact';
import { CodeCitations } from './code-citations';

/** Mentat components filled with Tutor contents: navigable steps and a complete comparison table. */
export function TutorBlockDisplay({ block, projectId }: { block: TutorBlock; projectId: string }) {
  return <figure className="tutor-block" style={{ marginInline: 0, maxWidth: '100%' }} aria-label={block.type === 'steps' ? 'Spiegazione a passi' : 'Confronto'}>
    {block.type === 'steps' ? <StepsBlock block={block} projectId={projectId} /> : <CompareBlock block={block} />}
    <figcaption><details><summary>Descrizione testuale</summary><p>{block.semanticSummary}</p></details></figcaption>
  </figure>;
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
