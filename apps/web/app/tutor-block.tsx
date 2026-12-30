'use client';

import { useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { Conversation, StaticArtifact, TutorBlock } from '@mentat/contract';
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

type Entry = Pick<Conversation['entries'][number], 'entryId' | 'sessionId' | 'seq' | 'artifacts'>;
type Prediction = Extract<TutorBlock, { type: 'predict' }>;
type BlockProps = { projectId: string; entry: Entry; onRestore: (block: Prediction) => void };

/** Mentat components filled with Tutor contents: navigable steps, a complete comparison table, a locked prediction. */
function TutorBlockDisplay({ block, projectId, entry, onRestore }: BlockProps & { block: TutorBlock }) {
  useArtifactDisplayOutcome(projectId, block.artifactId, block.artifactVersion, block.status === 'ready' ? 'displayed' : undefined);
  if (block.status === 'reported') return <figure><p role="status">Grazie, non lo userò più</p><figcaption>{block.semanticSummary}</figcaption></figure>;
  return <figure className="tutor-block" style={{ marginInline: 0, maxWidth: '100%' }} aria-label={BLOCK_LABELS[block.type]}>
    {block.type === 'coding' && <CodingExercise block={block} projectId={projectId} />}
    {block.type === 'steps' && <StepsBlock block={block} projectId={projectId} sessionId={entry.sessionId} />}
    {block.type === 'compare' && <CompareBlock block={block} />}
    {block.type === 'predict' && <PredictBlock block={block} projectId={projectId} entry={entry} onRestore={onRestore} />}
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
export function EntryArtifacts({ entry, projectId }: { entry: Entry; projectId: string }) {
  return entry.artifacts?.map((artifact) => <EntryArtifact key={`${entry.entryId}:${artifact.artifactId}`} stored={artifact} projectId={projectId} entry={entry} />);
}

function EntryArtifact({ stored, projectId, entry }: { stored: TutorBlock | StaticArtifact; projectId: string; entry: Entry }) {
  // A single re-read updates the whole block, including its text description and the library action.
  const [restored, setRestored] = useState<Prediction>();
  const artifact = stored.type === 'predict' && stored.status === 'ready' && stored.choice === undefined && restored ? restored : stored;
  return <>
    {artifact.type === 'steps' || artifact.type === 'compare' || artifact.type === 'predict' || artifact.type === 'coding'
      ? <TutorBlockDisplay block={artifact} projectId={projectId} entry={entry} onRestore={setRestored} />
      : <VisualWithCitations artifact={artifact} projectId={projectId} />}
    {artifact.libraryCopy && <small className="muted">Dalla tua libreria · copia indipendente</small>}
    {artifact.semanticSummary && portable(artifact) && <SaveArtifactButton projectId={projectId} artifactId={artifact.artifactId}
      artifactVersion={artifact.artifactVersion ?? 1} summary={artifact.semanticSummary} />}
  </>;
}

/**
 * The learner chooses once. The choice counts only when the server has stored it: the block never shows an
 * unconfirmed choice as final, and what it shows afterwards always comes from the stored choice.
 */
function PredictBlock({ block, projectId, entry: { sessionId, seq, entryId }, onRestore }: BlockProps & { block: Prediction }) {
  const client = useMemo(() => new MentatClient(), []);
  const group = useId();
  const readOnly = useContext(ArtifactsReadOnly);
  const [selected, setSelected] = useState<number | null>(null);
  const [state, setState] = useState<'idle' | 'saving' | 'unconfirmed' | 'unavailable' | 'reading' | 'unreadable'>('idle');
  // A repeated attempt for the same option is the same command, so it can never record two choices.
  const command = useRef<{ choice: number; commandId: string } | null>(null);
  const { choice, artifactId } = block;
  const locked = choice !== undefined;
  const canChoose = !readOnly && !locked && (state === 'idle' || state === 'unconfirmed');
  const confirm = async () => {
    if (selected === null || !canChoose) return;
    if (command.current?.choice !== selected) command.current = { choice: selected, commandId: newCommandId() };
    setState('saving');
    try {
      await client.recordArtifactInteraction(projectId, { commandId: command.current.commandId, sessionId, artifactId, choice: selected });
    } catch (error) {
      const details = error instanceof MentatApiError ? error.details : null;
      if (!details || !('conflictType' in details) || details.conflictType !== 'prediction_locked') {
        setState(error instanceof MentatApiError && error.status === 404 ? 'unavailable' : 'unconfirmed');
        return;
      }
    }
    setSelected(null);
    setState('reading');
  };

  // Live updates cover only the latest page. A receipt or a concurrent choice can leave an older entry
  // outside it: fetch that entry alone, never infer the answer from this tab's selection or repeat the write.
  useEffect(() => {
    if (locked || state !== 'reading') return;
    let current = true;
    void client.getConversationPage(projectId, { sessionId, before: seq + 1, limit: 1 }).then((page) => {
      if (!current) return;
      const item = page.entries[0];
      const found = item?.entryId === entryId ? item.artifacts?.find((a) => a.artifactId === artifactId) : undefined;
      if (found?.type === 'predict' && found.choice !== undefined) onRestore(found);
      else setState('unavailable');
    }, () => { if (current) setState('unreadable'); });
    return () => { current = false; };
  }, [artifactId, client, entryId, locked, onRestore, projectId, seq, sessionId, state]);

  return <div role="group" aria-labelledby={`${group}-question`}>
    <p id={`${group}-question`}><strong>{block.question}</strong></p>
    <fieldset disabled={!canChoose} className="prediction-options">
      <legend>Scegli la tua previsione</legend>
      {block.options.map((option, index) => <label key={`${index}:${option}`}>
        <input type="radio" data-testid={`tutor-predict-option-${block.artifactId}-${index + 1}`} name={group} value={index + 1} checked={locked ? choice === index + 1 : selected === index + 1} onChange={() => setSelected(index + 1)} /> {option}
      </label>)}
    </fieldset>
    {locked ? <p role="status">Previsione bloccata: hai scelto «{block.options[choice - 1]}».</p> : <>
      {(state === 'idle' || state === 'unconfirmed' || state === 'saving') && <button type="button" data-testid={`tutor-predict-confirm-${artifactId}`} onClick={confirm} disabled={selected === null || !canChoose}>Conferma la previsione</button>}
      {state === 'saving' && <p role="status">Sto salvando la previsione…</p>}
      {state === 'unconfirmed' && <p role="alert">Non ho ricevuto conferma del salvataggio. Riprova.</p>}
      {state === 'unavailable' && <p role="alert">Questa previsione non è disponibile nella chat attiva. Riapri la conversazione.</p>}
      {state === 'reading' && <p role="status">Sto recuperando la previsione salvata…</p>}
      {state === 'unreadable' && <>
        <p role="alert">La previsione è salvata. Non riesco a leggere il risultato.</p>
        <button type="button" onClick={() => setState('reading')}>Rileggi il risultato</button>
      </>}
    </>}
    {locked && block.reveal && <section aria-label="Risultato" style={{ maxWidth: '100%' }}>
      <strong>Risultato</strong>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{block.reveal.text}</p>
      {block.reveal.artifacts?.map((artifact) => <VisualWithCitations key={artifact.artifactId} artifact={artifact} projectId={projectId} />)}
      <p className="muted">Quale passaggio conferma o smentisce la tua previsione?</p>
    </section>}
  </div>;
}

function StepsBlock({ block, projectId, sessionId }: { block: Extract<TutorBlock, { type: 'steps' }>; projectId: string; sessionId: string }) {
  const client = useMemo(() => new MentatClient(), []);
  const readOnly = useContext(ArtifactsReadOnly);
  // The step the learner reached is the latest ArtifactEvent, also from other tabs: it is shown at once and an older confirmation never moves it back.
  const state = useArtifactState<number>({
    confirmed: block.step === undefined ? undefined : { value: block.step, version: block.version ?? 0 },
    initial: 1,
    same: (left, right) => left === right,
    delayMs: 0,
    save: async (reached) => (await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), sessionId, artifactId: block.artifactId, step: reached })).version,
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
  return <div className="tutor-markdown-table" tabIndex={0} role="region" aria-label="Tabella di confronto" data-testid={`tutor-compare-${block.artifactId}`}>
    <table>
      <caption>Confronto fra {block.alternatives.join(', ')}</caption>
      <thead><tr><th scope="col">Criterio</th>{block.alternatives.map((alternative) => <th key={alternative} scope="col">{alternative}</th>)}</tr></thead>
      <tbody>{block.criteria.map((criterion, row) => <tr key={criterion}><th scope="row">{criterion}</th>{block.alternatives.map((alternative, column) => <td key={alternative}>{block.cells[row]?.[column]}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}
