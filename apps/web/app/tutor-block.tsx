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
type BlockProps = { projectId: string; entry: Entry; onConfirmed: () => void; blocked: boolean; refreshing: boolean };

/** Mentat components filled with Tutor contents: navigable steps, a complete comparison table, a locked prediction. */
function TutorBlockDisplay({ block, projectId, entry, onConfirmed, blocked, refreshing }: BlockProps & { block: TutorBlock }) {
  useArtifactDisplayOutcome(projectId, block.artifactId, block.artifactVersion, block.status === 'ready' ? 'displayed' : undefined);
  if (block.status === 'reported') return <figure><p role="status">Grazie, non lo userò più</p><figcaption>{block.semanticSummary}</figcaption></figure>;
  return <figure className="tutor-block" style={{ marginInline: 0, maxWidth: '100%' }} aria-label={BLOCK_LABELS[block.type]}>
    {block.type === 'coding' && <CodingExercise block={block} projectId={projectId} />}
    {block.type === 'steps' && <StepsBlock block={block} projectId={projectId} sessionId={entry.sessionId} />}
    {block.type === 'compare' && <CompareBlock block={block} />}
    {block.type === 'predict' && <PredictBlock block={block} projectId={projectId} entry={entry} onConfirmed={onConfirmed} blocked={blocked} refreshing={refreshing} />}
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
export function EntryArtifacts({ entry, projectId, revisions }: { entry: Entry; projectId: string; revisions?: ReadonlyMap<string, number> | undefined }) {
  return entry.artifacts?.map((artifact) => <EntryArtifact key={`${entry.entryId}:${artifact.artifactId}`} stored={artifact} projectId={projectId}
    entry={entry} revision={revisions?.get(artifact.artifactId)} />);
}

function EntryArtifact({ stored, projectId, entry, revision }: { stored: TutorBlock | StaticArtifact; projectId: string; entry: Entry; revision: number | undefined }) {
  const { entryId, sessionId, seq } = entry;
  const { artifactId, type, status } = stored;
  const [response, setResponse] = useState<{ block: TutorBlock; revision: number | undefined }>();
  const [request, setRequest] = useState<{ confirmed: boolean }>();
  const [failure, setFailure] = useState<'unavailable' | 'unreadable'>();
  const locked = type === 'predict' && stored.choice !== undefined;
  const read = (confirmed: boolean) => { setFailure(undefined); setRequest({ confirmed }); };

  // A local receipt means the choice is final. A remote event can also mean just “displayed”.
  // Read only this entry. On a newer event or unmount discard even a late error from this read.
  useEffect(() => {
    if (status !== 'ready' || (type !== 'predict' && type !== 'steps') || locked || (!request && revision === undefined)) return;
    let current = true;
    void new MentatClient().getConversationPage(projectId, { sessionId, before: seq + 1, limit: 1 }).then((page) => {
      if (!current) return;
      const item = page.entries[0];
      const block = item?.entryId === entryId && item.sessionId === sessionId ? item.artifacts?.find((a) => a.artifactId === artifactId) : undefined;
      if (!block || block.type !== type || (block.type === 'predict' && request?.confirmed && block.choice === undefined)) {
        setFailure('unavailable');
        return;
      }
      setFailure(undefined);
      setResponse({ block, revision });
    }, () => { if (current) setFailure('unreadable'); });
    return () => { current = false; };
  }, [artifactId, entryId, locked, projectId, request, revision, seq, sessionId, status, type]);

  // Keep description, nested visuals and the library action on the same version as the controls.
  const artifact = response && status === 'ready' && !locked && (revision !== undefined || type === 'predict') ? response.block : stored;
  const refreshing = revision !== undefined && revision !== response?.revision;
  const choicePending = artifact.type === 'predict' && artifact.choice === undefined && request?.confirmed === true;
  return <>
    {artifact.type === 'steps' || artifact.type === 'compare' || artifact.type === 'predict' || artifact.type === 'coding'
      ? <TutorBlockDisplay block={artifact} projectId={projectId} entry={entry} onConfirmed={() => read(true)} blocked={choicePending || failure !== undefined} refreshing={refreshing} />
      : <VisualWithCitations artifact={artifact} projectId={projectId} />}
    {choicePending && !failure && <p role="status">Sto recuperando la previsione salvata…</p>}
    {failure && !locked && <>
      <p role="alert">{failure === 'unavailable' ? 'Il blocco non è disponibile. Riapri la conversazione.'
        : request?.confirmed ? 'La previsione è salvata. Non riesco a leggere il risultato.' : 'Non riesco ad aggiornare questo blocco.'}</p>
      <button type="button" onClick={() => read(request?.confirmed ?? false)}>{type === 'predict' ? 'Rileggi il risultato' : 'Rileggi il passo'}</button>
    </>}
    {artifact.libraryCopy && <small className="muted">Dalla tua libreria · copia indipendente</small>}
    {artifact.semanticSummary && portable(artifact) && <SaveArtifactButton projectId={projectId} artifactId={artifact.artifactId}
      artifactVersion={artifact.artifactVersion ?? 1} summary={artifact.semanticSummary} />}
  </>;
}

/**
 * The learner chooses once. The choice counts only when the server has stored it: the block never shows an
 * unconfirmed choice as final, and what it shows afterwards always comes from the stored choice.
 */
function PredictBlock({ block, projectId, entry: { sessionId }, onConfirmed, blocked, refreshing }: BlockProps & { block: Prediction }) {
  const client = useMemo(() => new MentatClient(), []);
  const group = useId();
  const readOnly = useContext(ArtifactsReadOnly);
  const [selected, setSelected] = useState<number | null>(null);
  const [state, setState] = useState<'idle' | 'saving' | 'unconfirmed' | 'unavailable'>('idle');
  // A repeated attempt for the same option is the same command, so it can never record two choices.
  const command = useRef<{ choice: number; commandId: string } | null>(null);
  const { choice, artifactId } = block;
  const locked = choice !== undefined;
  const canChoose = !readOnly && !blocked && !locked && (state === 'idle' || state === 'unconfirmed');
  // A refresh holds the confirmation only: an option picked meanwhile is not lost.
  const canConfirm = canChoose && !refreshing && selected !== null;
  const confirm = async () => {
    if (selected === null || !canConfirm) return;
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
    setState('idle');
    onConfirmed();
  };

  return <div role="group" aria-labelledby={`${group}-question`}>
    <p id={`${group}-question`}><strong>{block.question}</strong></p>
    {block.previouslyRevealed && <p className="muted">Ripasso: il risultato era già disponibile in un’altra chat.</p>}
    <fieldset disabled={!canChoose} className="prediction-options">
      <legend>Scegli la tua previsione</legend>
      {block.options.map((option, index) => <label key={`${index}:${option}`}>
        <input type="radio" data-testid={`tutor-predict-option-${block.artifactId}-${index + 1}`} name={group} value={index + 1} checked={locked ? choice === index + 1 : selected === index + 1} onChange={() => setSelected(index + 1)} /> {option}
      </label>)}
    </fieldset>
    {locked ? <p role="status">Previsione bloccata: hai scelto «{block.options[choice - 1]}».</p> : <>
      {!blocked && state !== 'unavailable' && <button type="button" data-testid={`tutor-predict-confirm-${artifactId}`} onClick={confirm} disabled={!canConfirm}>Conferma la previsione</button>}
      {state === 'saving' && <p role="status">Sto salvando la previsione…</p>}
      {state === 'unconfirmed' && <p role="alert">Non ho ricevuto conferma del salvataggio. Riprova.</p>}
      {state === 'unavailable' && <p role="alert">Questa previsione non è disponibile nella chat attiva. Riapri la conversazione.</p>}
    </>}
    {locked && block.reveal && <section aria-label="Risultato" style={{ maxWidth: '100%' }}>
      <strong>Risultato</strong>
      <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{block.reveal.text}</p>
      {block.reveal.artifacts?.map((artifact) => <VisualWithCitations key={artifact.artifactId} artifact={artifact} projectId={projectId} />)}
      <p className="muted">Confronta il risultato con la tua previsione. Quale passaggio spiega il risultato?</p>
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
  const [preview, setPreview] = useState<number>();
  const step = readOnly ? preview ?? state.value : state.value;
  const total = block.steps.length;
  const current = block.steps[step - 1]!;
  const move = (offset: number) => {
    const next = (readOnly ? step : state.current()) + offset;
    if (next < 1 || next > total) return;
    if (readOnly) setPreview(next);
    else state.change(() => next);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    if (event.key === 'ArrowRight') { event.preventDefault(); move(1); }
    if (event.key === 'ArrowLeft') { event.preventDefault(); move(-1); }
  };
  return <div role="group" data-testid={`tutor-steps-${block.artifactId}`} aria-roledescription="passi" aria-label={`Passo ${step} di ${total}`} tabIndex={0} onKeyDown={onKeyDown}>
    <p aria-live="polite"><strong>Passo {step} di {total}</strong></p>
    {readOnly && <small className="muted">Puoi sfogliare i passi senza cambiare quello salvato.</small>}
    <TutorMarkdown text={current.text} />
    {current.citations && <CodeCitations citations={current.citations} projectId={projectId} scope={`${block.artifactId}-${step}`} />}
    <ArtifactsReadOnly.Provider value={readOnly || step !== (block.step ?? 1)}>
      {current.artifacts?.map((artifact) => <VisualWithCitations key={artifact.artifactId} artifact={artifact} projectId={projectId} />)}
    </ArtifactsReadOnly.Provider>
    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
      <button type="button" data-testid={`tutor-steps-back-${block.artifactId}`} onClick={() => move(-1)} disabled={step === 1}>Indietro</button>
      <button type="button" data-testid={`tutor-steps-next-${block.artifactId}`} onClick={() => move(1)} disabled={step === total}>Avanti</button>
    </div>
    {state.unsaved && <p role="status">Il passo raggiunto non è stato salvato: lo ritroverai dall’ultimo salvato.</p>}
  </div>;
}

function CompareBlock({ block }: { block: Extract<TutorBlock, { type: 'compare' }> }) {
  return <div className="tutor-markdown-table tutor-comparison" tabIndex={0} role="region" aria-label="Tabella di confronto" data-testid={`tutor-compare-${block.artifactId}`}>
    <table>
      <caption>Confronto fra {block.alternatives.join(', ')}</caption>
      <thead><tr><th scope="col">Criterio</th>{block.alternatives.map((alternative) => <th key={alternative} scope="col">{alternative}</th>)}</tr></thead>
      <tbody>{block.criteria.map((criterion, row) => <tr key={criterion}><th scope="row">{criterion}</th>{block.alternatives.map((alternative, column) => <td key={alternative}>{block.cells[row]?.[column]}</td>)}</tr>)}</tbody>
    </table>
  </div>;
}
