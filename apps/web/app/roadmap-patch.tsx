'use client';

import { useEffect, useState } from 'react';
import type { ConfirmRoadmapPatch, ProjectSnapshot, RequestRoadmapPatch } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';

type Patch = NonNullable<ProjectSnapshot['roadmapPatch']>;

function describeOperation(operation: Patch['operations'][number], name: (id: string) => string): string {
  switch (operation.type) {
    case 'add_concept': return `Aggiungi il nodo ${operation.concept.title}, ${operation.concept.estimatedMinutes} minuti. Target: ${operation.targets.map((target) => `${target.statement} (livello ${target.requiredLevel})`).join('; ')}.`;
    case 'remove_concept': return `Archivia il nodo ${name(operation.conceptId)}.`;
    case 'add_prerequisite': return `Aggiungi ${name(operation.prerequisiteId)} come prerequisito di ${name(operation.conceptId)}.`;
    case 'remove_prerequisite': return `Rimuovi ${name(operation.prerequisiteId)} dai prerequisiti di ${name(operation.conceptId)}.`;
    case 'split_concept': return `Dividi ${name(operation.conceptId)} nei nodi ${operation.concepts.map((node) => node.title).join(', ')}. Distribuzione dei target: ${operation.targetAssignments.map((assignment) => `${name(assignment.targetId)} → ${name(assignment.conceptId)}`).join('; ')}.`;
    case 'merge_concepts': return `Unisci ${operation.conceptIds.map(name).join(', ')} nel nodo ${operation.concept.title}.`;
    case 'update_target': return operation.change.kind === 'same_objective' ? `Rivedi il target ${name(operation.targetId)}: ${operation.change.statement}, livello ${operation.change.requiredLevel}.` : `Sostituisci il target ${name(operation.targetId)} con ${operation.change.target.statement}, livello ${operation.change.target.requiredLevel}.`;
    case 'upsert_performance': return `Modifica la prestazione: ${operation.performance.description}.`;
    case 'remove_performance': return `Rimuovi la prestazione ${name(operation.performanceId)}.`;
  }
}

function describeEffect(effect: Patch['effects'][number]): string {
  switch (effect.type) {
    case 'concept_added': return `Nuovi target ${effect.targetIds.join(', ')} senza evidenze ereditate.`;
    case 'concept_archived': return `Il nodo ${effect.conceptId} e i target ${effect.targetIds.join(', ')} saranno archiviati; evidenze, progresso storico e accessi restano conservati. Riferimenti rimossi: ${effect.removedReferences.map((ref) => `${ref.owner.kind} ${ref.owner.id} → ${ref.replacedConceptId}`).join(', ') || 'nessuno'}.`;
    case 'concepts_split': return `I target ${effect.targetIds.join(', ')} mantengono gli ID; il progresso deriva dai target trasferiti. Riferimenti trasformati: ${effect.rewrittenReferences.map((ref) => `${ref.owner.id}: ${ref.replacedConceptId} → ${ref.replacementConceptIds.join(', ')}`).join('; ') || 'nessuno'}.`;
    case 'concepts_merged': return `I target ${effect.targetIds.join(', ')} mantengono gli ID; il progresso deriva dai target trasferiti. Riferimenti trasformati: ${effect.rewrittenReferences.map((ref) => `${ref.owner.id}: ${ref.replacedConceptId} → ${ref.replacementConceptIds.join(', ')}`).join('; ') || 'nessuno'}.`;
    case 'prerequisite_changed': return `Dipendenza ${effect.action === 'added' ? 'aggiunta' : 'rimossa'}: ${effect.prerequisiteId} → ${effect.conceptId}; le evidenze restano invariate.`;
    case 'target_revision_created': return `Il target ${effect.targetId} passa dalla revisione ${effect.previousRevision} alla ${effect.currentRevision}; le evidenze storiche restano e il target va riconfermato.`;
    case 'target_replaced': return `Il target ${effect.oldTargetId} viene archiviato; il nuovo target ${effect.newTargetId} è senza evidenze ereditate.`;
    case 'performance_changed': return `Prestazione ${effect.action === 'added' ? 'aggiunta' : effect.action === 'removed' ? 'rimossa' : 'modificata'}: ${effect.current?.description ?? effect.previous?.description ?? effect.performanceId}.`;
  }
}

export function RoadmapPatchCard({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const patch = snapshot.roadmapPatch;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [pending, setPending] = useState<RequestRoadmapPatch | null>(null);
  const key = `mentat.patch-command.${snapshot.projectId}`;
  useEffect(() => {
    const saved = localStorage.getItem(key);
    if (saved) { try { setPending(JSON.parse(saved) as RequestRoadmapPatch); } catch { localStorage.removeItem(key); } }
  }, [key]);
  async function send(command: RequestRoadmapPatch) {
    setBusy(true);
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
    } finally { setBusy(false); }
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
    setBusy(true);
    setPendingConfirm(command);
    localStorage.setItem(confirmKey, JSON.stringify(command));
    try {
      await client.confirmRoadmapPatch(snapshot.projectId, command);
      localStorage.removeItem(confirmKey);
      setPendingConfirm(null);
      setMessage('Patch confermata: la roadmap è aggiornata.');
      onReload(await client.getProject(snapshot.projectId));
    } catch (error) {
      if (error instanceof MentatApiError && error.status === 409) {
        localStorage.removeItem(confirmKey);
        setPendingConfirm(null);
        onReload(await client.getProject(snapshot.projectId));
        setMessage('La proposta non può più essere confermata: la roadmap o la proposta sono cambiate, oppure la struttura ha un impedimento.');
      } else setMessage('Conferma non ricevuta. Puoi riprovare: la stessa conferma non viene applicata due volte.');
    } finally { setBusy(false); }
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
  return <section id={`patch-card-${snapshot.projectId}`} aria-label={patch ? 'Proposta di patch' : 'Richiesta di patch'}>
    {patch && <>
      <h3>Proposta {patch.version} di patch</h3>
      <p>Versione di base della roadmap: {patch.baseVersion}. Richiesta: {patch.request}</p>
      {patch.status === 'pending' && <p>Proposta in preparazione. Puoi disconnetterti senza interrompere il lavoro.</p>}
      {patch.status === 'failed' && <p role="alert">Proposta non disponibile: {patch.failure}. Puoi chiedere una nuova modifica.</p>}
      {patch.status === 'proposed' && <>
        <p>Questa è un'anteprima: nessuna modifica è stata applicata.</p>
        <h4>Operazioni</h4><ol>{patch.operations.map((operation, index) => <li key={index}>{describeOperation(operation, name)}</li>)}</ol>
        <h4>Effetti su target, progresso ed evidenze</h4><ul>{patch.effects.map((effect, index) => <li key={index}>{describeEffect(effect)}</li>)}</ul>
        {patch.issues.length > 0 && <><h4>Controlli della struttura</h4><ul>{patch.issues.map((issue, index) => <li key={index}><strong>{issue.severity === 'blocking' ? 'Impedimento' : 'Avviso'}:</strong> {issue.message}</li>)}</ul></>}
        {blocking
          ? <p>La conferma sarà possibile quando la proposta non avrà impedimenti: chiedi una modifica.</p>
          : <button type="button" data-testid={`roadmap-patch-confirm-${snapshot.projectId}`} disabled={busy || !!pendingConfirm} onClick={() => void confirm({ commandId: newCommandId(), workId: patch.workId, expectedRoadmapVersion: patch.baseVersion, expectedPatchVersion: patch.version })}>Conferma</button>}
        {pendingConfirm && <button type="button" data-testid={`roadmap-patch-confirm-retry-${snapshot.projectId}`} disabled={busy} onClick={() => void confirm(pendingConfirm)}>Riprova la conferma</button>}
      </>}
      {patch.status === 'applied' && <p>Patch applicata: roadmap alla versione {patch.appliedRoadmapVersion}. Le milestone e gli accessi precedenti restano invariati.</p>}
    </>}
    <label htmlFor={`patch-request-${snapshot.projectId}`}>{patch ? 'Chiedi una modifica' : 'Modifica del percorso'}</label>
    <textarea id={`patch-request-${snapshot.projectId}`} data-testid={`roadmap-patch-request-${snapshot.projectId}`} value={text} onChange={(event) => setText(event.target.value)} maxLength={5000} />
    <button type="button" data-testid={`roadmap-patch-request-send-${snapshot.projectId}`} disabled={busy || !!pending || !text.trim()} onClick={requestPatch}>{patch ? 'Richiedi modifica' : 'Richiedi patch'}</button>
    {pending && <button type="button" data-testid={`roadmap-patch-request-retry-${snapshot.projectId}`} disabled={busy} onClick={() => void send(pending)}>Riprova invio precedente</button>}
    <p aria-live="polite">{message}</p>
  </section>;
}
