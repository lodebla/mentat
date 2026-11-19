'use client';

import { useMemo, type KeyboardEvent } from 'react';
import type { TutorBlock } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';
import { StaticArtifactDisplay } from './static-artifact';
import { useArtifactState } from './artifact-state';
import { CodeCitations } from './code-citations';

/** Mentat components filled with Tutor contents: navigable steps and a complete comparison table. */
export function TutorBlockDisplay({ block, projectId }: { block: TutorBlock; projectId: string }) {
  return <figure className="tutor-block" style={{ marginInline: 0, maxWidth: '100%' }} aria-label={block.type === 'steps' ? 'Spiegazione a passi' : 'Confronto'}>
    {block.type === 'steps' ? <StepsBlock block={block} projectId={projectId} /> : <CompareBlock block={block} />}
    <figcaption><small>Controllato che funzioni, non che sia corretto</small><details><summary>Descrizione testuale</summary><p>{block.semanticSummary}</p></details></figcaption>
  </figure>;
}

function StepsBlock({ block, projectId }: { block: Extract<TutorBlock, { type: 'steps' }>; projectId: string }) {
  const client = useMemo(() => new MentatClient(), []);
  // The step the learner reached is the latest ArtifactEvent, also from other tabs: it is shown at once and an older confirmation never moves it back.
  const state = useArtifactState<number>({
    confirmed: block.step === undefined ? undefined : { value: block.step, version: block.version ?? 0 },
    initial: 1,
    same: (left, right) => left === right,
    delayMs: 0,
    save: async (reached) => (await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: block.artifactId, step: reached })).version,
  });
  const step = state.value;
  const total = block.steps.length;
  const current = block.steps[step - 1]!;
  const go = (next: number) => {
    if (next < 1 || next > total || next === state.current()) return;
    state.change(() => next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowRight') { event.preventDefault(); go(state.current() + 1); }
    if (event.key === 'ArrowLeft') { event.preventDefault(); go(state.current() - 1); }
  };
  return <div role="group" aria-roledescription="passi" aria-label={`Passo ${step} di ${total}`} tabIndex={0} onKeyDown={onKeyDown}>
    <p aria-live="polite"><strong>Passo {step} di {total}</strong></p>
    <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{current.text}</p>
    {current.citations && <CodeCitations citations={current.citations} projectId={projectId} />}
    {current.artifacts?.map((artifact) => <StaticArtifactDisplay key={artifact.artifactId} artifact={artifact} />)}
    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
      <button type="button" onClick={() => go(state.current() - 1)} disabled={step === 1}>Indietro</button>
      <button type="button" onClick={() => go(state.current() + 1)} disabled={step === total}>Avanti</button>
    </div>
    {state.unsaved && <p role="status">Il passo raggiunto non è stato salvato: lo ritroverai dall’ultimo salvato.</p>}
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
