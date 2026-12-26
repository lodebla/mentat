'use client';

import { Fragment, useContext, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { StaticArtifact, TutorBlock } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { StaticArtifactDisplay } from './static-artifact';
import { CodingExercise } from './coding-block';
import { SaveArtifactButton } from './artifact-library';
import { useArtifactState } from './artifact-state';
import { CodeCitations } from './code-citations';
import { ArtifactsReadOnly } from './artifact-read-only';
import { ArtifactReport, useArtifactDisplayOutcome } from './artifact-outcome';
import { TutorMarkdown } from './tutor-markdown';

const BLOCK_LABELS = { steps: 'Spiegazione a passi', compare: 'Confronto', predict: 'Previsione', coding: 'Esercizio JavaScript' } as const;

/** Mentat components filled with Tutor contents: navigable steps, a complete comparison table, a locked prediction. */
export function TutorBlockDisplay({ block, projectId }: { block: TutorBlock; projectId: string }) {
  useArtifactDisplayOutcome(projectId, block.artifactId, block.artifactVersion, block.status === 'ready' ? 'displayed' : undefined);
  if (block.status === 'reported') return <figure><p role="status">Grazie, non lo userò più</p><figcaption>{block.semanticSummary}</figcaption></figure>;
  return <figure className="tutor-block" style={{ marginInline: 0, maxWidth: '100%' }} aria-label={BLOCK_LABELS[block.type]}>
    {block.type === 'coding' && <CodingExercise block={block} projectId={projectId} />}
    {block.type === 'steps' && <StepsBlock block={block} projectId={projectId} />}
    {block.type === 'compare' && <CompareBlock block={block} />}
    {block.type === 'predict' && <PredictBlock block={block} projectId={projectId} />}
    <figcaption>{block.type === 'coding'
      ? <small>Modifichi una copia privata. I test aiutano a fare pratica, non danno un voto.</small>
      : <><small>Controllato che funzioni, non che sia corretto</small><details><summary data-testid={`tutor-block-description-${block.artifactId}`}>Descrizione testuale</summary><p>{block.semanticSummary}</p></details></>}</figcaption>
    <ArtifactReport projectId={projectId} artifactId={block.artifactId} version={block.artifactVersion} />
  </figure>;
}

/** A diagram or chart with the lines of the copy it cites, which the worker verified and the server resolved. */
function VisualWithCitations({ artifact, projectId }: { artifact: StaticArtifact; projectId: string }) {
  const content = <>
    <StaticArtifactDisplay artifact={artifact} projectId={projectId} />
    {artifact.citations && <CodeCitations citations={artifact.citations} projectId={projectId} scope={artifact.artifactId} />}
  </>;
  return artifact.status === 'retired' ? <details><summary data-testid={`artifact-retired-${artifact.artifactId}`}>Artefatto ritirato · copia precedente</summary>{content}</details> : content;
}

function portable(artifact: TutorBlock | StaticArtifact): boolean {
  if (artifact.status !== 'ready' || artifact.libraryCopy) return false;
  switch (artifact.type) {
    case 'steps': return artifact.steps.every((step) => !step.citations?.length && (step.artifacts ?? []).every(portable));
    case 'predict': return Boolean(artifact.reveal && (artifact.reveal.artifacts ?? []).every(portable));
    case 'compare': case 'coding': return true;
    default: return !artifact.citations?.length && !artifact.dataSource;
  }
}

/** What a Tutor entry shows besides its text, wherever the entry is displayed: blocks and visuals with their citations. */
export function EntryArtifacts({ artifacts, projectId }: { artifacts: readonly (TutorBlock | StaticArtifact)[]; projectId: string }) {
  return artifacts.map((artifact) => <Fragment key={artifact.artifactId}>
    {artifact.type === 'steps' || artifact.type === 'compare' || artifact.type === 'predict' || artifact.type === 'coding'
      ? <TutorBlockDisplay block={artifact} projectId={projectId} />
      : <VisualWithCitations artifact={artifact} projectId={projectId} />}
    {artifact.libraryCopy && <small className="muted">Dalla tua libreria · copia indipendente</small>}
    {artifact.semanticSummary && portable(artifact) && <SaveArtifactButton projectId={projectId} artifactId={artifact.artifactId}
      artifactVersion={artifact.artifactVersion ?? 1} summary={artifact.semanticSummary} />}
  </Fragment>);
}

/**
 * The learner chooses once. The choice counts only when the server has stored it: the block never shows an
 * unconfirmed choice as final, and what it shows afterwards always comes from the stored choice.
 */
function PredictBlock({ block, projectId }: { block: Extract<TutorBlock, { type: 'predict' }>; projectId: string }) {
  const client = useMemo(() => new MentatClient(), []);
  const group = useId();
  const readOnly = useContext(ArtifactsReadOnly);
  const [selected, setSelected] = useState<number | null>(null);
  const [state, setState] = useState<{ kind: 'idle' } | { kind: 'saving' } | { kind: 'saved'; choice: number } | { kind: 'error'; message: string }>({ kind: 'idle' });
  // A repeated attempt for the same option is the same command, so it can never record two choices.
  const command = useRef<{ choice: number; commandId: string } | null>(null);
  const choice = block.choice ?? (state.kind === 'saved' ? state.choice : undefined);
  const locked = choice !== undefined;
  const confirm = () => {
    if (selected === null || locked || readOnly) return;
    if (command.current?.choice !== selected) command.current = { choice: selected, commandId: newCommandId() };
    setState({ kind: 'saving' });
    client.recordArtifactInteraction(projectId, { commandId: command.current.commandId, artifactId: block.artifactId, choice: selected }).then(
      () => setState({ kind: 'saved', choice: selected }),
      (error: unknown) => setState({ kind: 'error', message: error instanceof MentatApiError && error.status === 409 ? 'La previsione era già stata scelta e non si cambia.' : 'La previsione non è stata salvata: riprova.' }),
    );
  };
  return <div role="group" aria-labelledby={`${group}-question`}>
    <p id={`${group}-question`}><strong>{block.question}</strong></p>
    <fieldset disabled={locked || readOnly || state.kind === 'saving'} style={{ minWidth: 0 }}>
      <legend>Scegli la tua previsione</legend>
      {block.options.map((option, index) => <label key={`${index}:${option}`} style={{ display: 'block', overflowWrap: 'anywhere' }}>
        <input type="radio" data-testid={`tutor-predict-option-${block.artifactId}-${index + 1}`} name={group} value={index + 1} checked={locked ? choice === index + 1 : selected === index + 1} onChange={() => setSelected(index + 1)} /> {option}
      </label>)}
    </fieldset>
    {locked
      ? <p role="status">Previsione bloccata: hai scelto «{block.options[choice - 1]}».</p>
      : <button type="button" data-testid={`tutor-predict-confirm-${block.artifactId}`} onClick={confirm} disabled={selected === null || readOnly || state.kind === 'saving'}>Conferma la previsione</button>}
    {state.kind === 'saving' && <p role="status">Sto salvando la previsione…</p>}
    {state.kind === 'error' && <p role="alert">{state.message}</p>}
    {block.reveal && <section aria-label="Risultato" style={{ maxWidth: '100%' }}>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{block.reveal.text}</p>
      {block.reveal.artifacts?.map((artifact) => <VisualWithCitations key={artifact.artifactId} artifact={artifact} projectId={projectId} />)}
    </section>}
  </div>;
}

function StepsBlock({ block, projectId }: { block: Extract<TutorBlock, { type: 'steps' }>; projectId: string }) {
  const client = useMemo(() => new MentatClient(), []);
  const readOnly = useContext(ArtifactsReadOnly);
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
    if (readOnly || next < 1 || next > total || next === state.current()) return;
    state.change(() => next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowRight') { event.preventDefault(); go(state.current() + 1); }
    if (event.key === 'ArrowLeft') { event.preventDefault(); go(state.current() - 1); }
  };
  return <div role="group" data-testid={`tutor-steps-${block.artifactId}`} aria-roledescription="passi" aria-label={`Passo ${step} di ${total}`} tabIndex={0} onKeyDown={onKeyDown}>
    <p aria-live="polite"><strong>Passo {step} di {total}</strong></p>
    <TutorMarkdown text={current.text} />
    {current.citations && <CodeCitations citations={current.citations} projectId={projectId} scope={`${block.artifactId}-${step}`} />}
    <ArtifactsReadOnly.Provider value={readOnly || step !== (block.step ?? 1)}>
      {current.artifacts?.map((artifact) => <VisualWithCitations key={artifact.artifactId} artifact={artifact} projectId={projectId} />)}
    </ArtifactsReadOnly.Provider>
    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
      <button type="button" data-testid={`tutor-steps-back-${block.artifactId}`} onClick={() => go(state.current() - 1)} disabled={readOnly || step === 1}>Indietro</button>
      <button type="button" data-testid={`tutor-steps-next-${block.artifactId}`} onClick={() => go(state.current() + 1)} disabled={readOnly || step === total}>Avanti</button>
    </div>
    {state.unsaved && <p role="status">Il passo raggiunto non è stato salvato: lo ritroverai dall’ultimo salvato.</p>}
  </div>;
}

function CompareBlock({ block }: { block: Extract<TutorBlock, { type: 'compare' }> }) {
  return <div style={{ maxWidth: '100%', overflowX: 'auto' }} tabIndex={0} role="region" aria-label="Tabella di confronto" data-testid={`tutor-compare-${block.artifactId}`}>
    <table>
      <caption>Confronto fra {block.alternatives.join(', ')}</caption>
      <thead><tr><th scope="col">Criterio</th>{block.alternatives.map((alternative) => <th key={alternative} scope="col">{alternative}</th>)}</tr></thead>
      <tbody>{block.criteria.map((criterion, row) => <tr key={criterion}><th scope="row">{criterion}</th>{block.alternatives.map((alternative, column) => <td key={alternative}>{block.cells[row]?.[column]}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}
