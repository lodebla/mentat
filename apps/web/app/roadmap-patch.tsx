'use client';

import { useEffect, useState } from 'react';
import type { ConfirmRoadmapPatch, ProjectSnapshot, RequestRoadmapPatch } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { Icon } from './icons';
import { Badge, Callout, Field, fieldHintIds, Spinner } from './ui';

type Patch = NonNullable<ProjectSnapshot['roadmapPatch']>;

function describeOperation(operation: Patch['operations'][number], name: (id: string) => string): string {
  switch (operation.type) {
    case 'add_concept': return `Aggiungi il nodo ${operation.concept.title}, ${operation.concept.estimatedMinutes} minuti. Obiettivi: ${operation.targets.map((target) => `${target.statement} (livello ${target.requiredLevel})`).join('; ')}.`;
    case 'remove_concept': return `Archivia il nodo ${name(operation.conceptId)}.`;
    case 'add_prerequisite': return `Aggiungi ${name(operation.prerequisiteId)} come prerequisito di ${name(operation.conceptId)}.`;
    case 'remove_prerequisite': return `Rimuovi ${name(operation.prerequisiteId)} dai prerequisiti di ${name(operation.conceptId)}.`;
    case 'split_concept': return `Dividi ${name(operation.conceptId)} nei nodi ${operation.concepts.map((node) => node.title).join(', ')}. Distribuzione degli obiettivi: ${operation.targetAssignments.map((assignment) => `${name(assignment.targetId)} → ${name(assignment.conceptId)}`).join('; ')}.`;
    case 'merge_concepts': return `Unisci ${operation.conceptIds.map(name).join(', ')} nel nodo ${operation.concept.title}.`;
    case 'update_target': return operation.change.kind === 'same_objective' ? `Rivedi l’obiettivo ${name(operation.targetId)}: ${operation.change.statement}, livello ${operation.change.requiredLevel}.` : `Sostituisci l’obiettivo ${name(operation.targetId)} con ${operation.change.target.statement}, livello ${operation.change.target.requiredLevel}.`;
    case 'upsert_performance': return `Modifica la competenza: ${operation.performance.description}.`;
    case 'remove_performance': return `Rimuovi la competenza ${name(operation.performanceId)}.`;
  }
}

function describeEffect(effect: Patch['effects'][number]): string {
  switch (effect.type) {
    case 'concept_added': return `Nuovi obiettivi ${effect.targetIds.join(', ')} senza evidenze ereditate.`;
    case 'concept_archived': return `Il nodo ${effect.conceptId} e gli obiettivi ${effect.targetIds.join(', ')} saranno archiviati; evidenze, progresso storico e accessi restano conservati. Riferimenti rimossi: ${effect.removedReferences.map((ref) => `${ref.owner.kind} ${ref.owner.id} → ${ref.replacedConceptId}`).join(', ') || 'nessuno'}.`;
    case 'concepts_split': return `Gli obiettivi ${effect.targetIds.join(', ')} mantengono gli ID; il progresso deriva dagli obiettivi trasferiti. Riferimenti trasformati: ${effect.rewrittenReferences.map((ref) => `${ref.owner.id}: ${ref.replacedConceptId} → ${ref.replacementConceptIds.join(', ')}`).join('; ') || 'nessuno'}.`;
    case 'concepts_merged': return `Gli obiettivi ${effect.targetIds.join(', ')} mantengono gli ID; il progresso deriva dagli obiettivi trasferiti. Riferimenti trasformati: ${effect.rewrittenReferences.map((ref) => `${ref.owner.id}: ${ref.replacedConceptId} → ${ref.replacementConceptIds.join(', ')}`).join('; ') || 'nessuno'}.`;
    case 'prerequisite_changed': return `Dipendenza ${effect.action === 'added' ? 'aggiunta' : 'rimossa'}: ${effect.prerequisiteId} → ${effect.conceptId}; le evidenze restano invariate.`;
    case 'target_revision_created': return `L’obiettivo ${effect.targetId} passa dalla revisione ${effect.previousRevision} alla ${effect.currentRevision}; le evidenze storiche restano e l’obiettivo va riconfermato.`;
    case 'target_replaced': return `L’obiettivo ${effect.oldTargetId} viene archiviato; il nuovo obiettivo ${effect.newTargetId} è senza evidenze ereditate.`;
    case 'performance_changed': return `Competenza ${effect.action === 'added' ? 'aggiunta' : effect.action === 'removed' ? 'rimossa' : 'modificata'}: ${effect.current?.description ?? effect.previous?.description ?? effect.performanceId}.`;
  }
}

export function RoadmapPatchCard({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const patch = snapshot.roadmapPatch;
  const [text, setText] = useState('');
  // The command in flight: its button shows the spinner, and every command waits for it.
  const [busy, setBusy] = useState<'request' | 'confirm' | null>(null);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState<RequestRoadmapPatch | null>(null);
  const key = `mentat.patch-command.${snapshot.projectId}`;
  useEffect(() => {
    const saved = localStorage.getItem(key);
    if (saved) { try { setPending(JSON.parse(saved) as RequestRoadmapPatch); } catch { localStorage.removeItem(key); } }
  }, [key]);
  async function send(command: RequestRoadmapPatch) {
    setBusy('request');
    setPending(command);
    localStorage.setItem(key, JSON.stringify(command));
    try {
      await client.requestRoadmapPatch(snapshot.projectId, command);
      localStorage.removeItem(key);
      setPending(null);
      setText('');
      setMessage('Richiesta inviata; attendo il fatto confermato.');
      onReload(await client.getProject(snapshot.projectId));
    } catch (error) {
      if (error instanceof MentatApiError && (error.code === 'stale' || error.code === 'conflict')) {
        localStorage.removeItem(key);
        setPending(null);
        onReload(await client.getProject(snapshot.projectId));
      }
      setMessage(error instanceof Error ? error.message : 'Richiesta non confermata. Puoi riprovare.');
    } finally { setBusy(null); }
  }
  function requestPatch() {
    if (!snapshot.roadmap || !text.trim()) return;
    void send({ commandId: newCommandId(), expectedRoadmapVersion: snapshot.roadmap.version, ...(patch ? { expectedPatchVersion: patch.version } : {}), request: text.trim() });
  }
  // The only confirmation: one command for the whole proposal, kept locally until a confirmed answer so a retry reuses its commandId.
  const confirmKey = `mentat.patch-confirm.${snapshot.projectId}`;
  const [pendingConfirm, setPendingConfirm] = useState<ConfirmRoadmapPatch | null>(null);
  useEffect(() => {
    const saved = localStorage.getItem(confirmKey);
    if (saved) { try { setPendingConfirm(JSON.parse(saved) as ConfirmRoadmapPatch); } catch { localStorage.removeItem(confirmKey); } }
  }, [confirmKey]);
  async function confirm(command: ConfirmRoadmapPatch) {
    setBusy('confirm');
    setPendingConfirm(command);
    localStorage.setItem(confirmKey, JSON.stringify(command));
    try {
      await client.confirmRoadmapPatch(snapshot.projectId, command);
      localStorage.removeItem(confirmKey);
      setPendingConfirm(null);
      setMessage('Modifica della roadmap confermata: la roadmap è aggiornata.');
      onReload(await client.getProject(snapshot.projectId));
    } catch (error) {
      if (error instanceof MentatApiError && error.status === 409) {
        localStorage.removeItem(confirmKey);
        setPendingConfirm(null);
        onReload(await client.getProject(snapshot.projectId));
        setMessage('La proposta non può più essere confermata: la roadmap o la proposta sono cambiate, oppure la struttura ha un impedimento.');
      } else setMessage('Conferma non ricevuta. Puoi riprovare: la stessa conferma non viene applicata due volte.');
    } finally { setBusy(null); }
  }
  const blocking = patch?.issues.some(({ severity }) => severity === 'blocking') ?? true;
  const names = new Map<string, string>();
  for (const structure of [snapshot.roadmap?.proposal, patch?.preview]) {
    if (!structure) continue;
    for (const concept of structure.concepts) names.set(concept.id, concept.title);
    for (const target of structure.targets) names.set(target.id, target.statement);
    for (const performance of structure.performances) names.set(performance.id, performance.description);
  }
  const name = (id: string) => names.get(id) ?? id;
  const requestId = `patch-request-${snapshot.projectId}`;
  const requestHint = patch ? undefined : 'Descrivi che cosa cambiare: Mentat prepara un’anteprima, e nulla cambia finché non la confermi.';
  return <section id={`patch-card-${snapshot.projectId}`} className="patch-card" aria-label={patch ? 'Modifica della roadmap' : 'Richiesta di modifica'}>
    {patch && <>
      <header className="patch-head">
        <h3>Modifica della roadmap (proposta {patch.version})</h3>
        {patch.status === 'pending' ? <Badge tone="warning" dot>In preparazione</Badge>
          : patch.status === 'failed' ? <Badge tone="danger" dot>Non riuscita</Badge>
            : patch.status === 'proposed' ? <Badge tone="accent" dot>Da confermare</Badge>
              : patch.status === 'applied' ? <Badge tone="success" dot>Applicata</Badge> : null}
      </header>
      <dl className="kv patch-kv">
        <dt>Richiesta</dt><dd>{patch.request}</dd>
        <dt>Versione di base della roadmap</dt><dd>{patch.baseVersion}</dd>
      </dl>
      {patch.status === 'pending' && <p className="setup-progress"><Spinner />Proposta in preparazione. Puoi disconnetterti senza interrompere il lavoro.</p>}
      {patch.status === 'failed' && <p role="alert">Proposta non disponibile: {patch.failure}. Puoi chiedere una nuova modifica.</p>}
      {patch.status === 'proposed' && <>
        <Callout tone="neutral" icon="info">Questa è un'anteprima: nessuna modifica è stata applicata.</Callout>
        <h4>Operazioni</h4><ol className="patch-list">{patch.operations.map((operation, index) => <li key={index}>{describeOperation(operation, name)}</li>)}</ol>
        <h4>Effetti su obiettivi, progresso ed evidenze</h4><ul className="patch-list">{patch.effects.map((effect, index) => <li key={index}>{describeEffect(effect)}</li>)}</ul>
        {patch.issues.length > 0 && <><h4>Controlli della struttura</h4><ul className="patch-list">{patch.issues.map((issue, index) => <li key={index} data-severity={issue.severity}><strong>{issue.severity === 'blocking' ? 'Impedimento' : 'Avviso'}:</strong> {issue.message}</li>)}</ul></>}
        <div className="actions">
          {blocking
            ? <Callout tone="warning">La conferma sarà possibile quando la proposta non avrà impedimenti: chiedi una modifica.</Callout>
            : <button type="button" className="primary" data-testid={`roadmap-patch-confirm-${snapshot.projectId}`} disabled={busy !== null || !!pendingConfirm} aria-busy={busy === 'confirm' && !pendingConfirm}
              onClick={() => void confirm({ commandId: newCommandId(), workId: patch.workId, expectedRoadmapVersion: patch.baseVersion, expectedPatchVersion: patch.version })}><Icon name="check" />Conferma</button>}
          {pendingConfirm && <button type="button" data-testid={`roadmap-patch-confirm-retry-${snapshot.projectId}`} disabled={busy !== null} aria-busy={busy === 'confirm'} onClick={() => void confirm(pendingConfirm)}>Riprova la conferma</button>}
        </div>
      </>}
      {patch.status === 'applied' && <Callout tone="success">Modifica applicata: roadmap alla versione {patch.appliedRoadmapVersion}. Le milestone e gli accessi precedenti restano invariati.</Callout>}
    </>}
    <div className="patch-request">
      <Field id={requestId} label={patch ? 'Chiedi una modifica' : 'Modifica della roadmap'} count={text.length} max={5000} hint={requestHint}>
        <textarea id={requestId} data-testid={`roadmap-patch-request-${snapshot.projectId}`} className="patch-textarea" value={text} onChange={(event) => setText(event.target.value)} maxLength={5000}
          aria-describedby={fieldHintIds(requestId, { hint: requestHint })} />
      </Field>
      <div className="actions">
        <button type="button" data-testid={`roadmap-patch-request-send-${snapshot.projectId}`} disabled={busy !== null || !!pending || !text.trim()} aria-busy={busy === 'request' && !pending}
          onClick={requestPatch}>Richiedi modifica</button>
        {pending && <button type="button" data-testid={`roadmap-patch-request-retry-${snapshot.projectId}`} disabled={busy !== null} aria-busy={busy === 'request'} onClick={() => void send(pending)}>Riprova invio precedente</button>}
      </div>
    </div>
    <p className="setup-feedback" aria-live="polite">{message}</p>
  </section>;
}
