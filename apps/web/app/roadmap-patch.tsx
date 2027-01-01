'use client';

import { useEffect, useState } from 'react';
import { ConfirmRoadmapPatchSchema, RequestRoadmapPatchSchema, type ConfirmRoadmapPatch, type ProjectSnapshot, type RequestRoadmapPatch } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { Icon } from './icons';
import { learnerError } from './learner-error';
import { readTabDraft, saveTabDraft } from './preparation-draft';
import { canRetryRequest, patchDecision } from './roadmap-patch-state';
import { groupedIssues } from './roadmap-review';
import { Badge, Callout, Field, fieldHintIds, Spinner } from './ui';

type Patch = NonNullable<ProjectSnapshot['roadmapPatch']>;
type Proposal = NonNullable<Patch['preview']>;
type Requirement = Pick<Proposal['targets'][number], 'statement' | 'requiredLevel'>;

function PatchPreview({ proposal, patch }: { proposal: Proposal; patch: Patch }) {
  const titles = new Map(proposal.concepts.map(({ id, title }) => [id, title]));
  for (const concept of patch.preview?.concepts ?? []) titles.set(concept.id, concept.title);
  const name = (id: string) => titles.get(id) ?? id;
  // Read each requirement before the operation changes it. The final preview can already contain a later revision of the same ID.
  const targets = new Map<string, Requirement>(proposal.targets.map((target) => [target.id, target]));
  const revisions = patch.effects.filter((effect) => effect.type === 'target_revision_created' || effect.type === 'target_replaced');
  const otherEffects = patch.effects.filter((effect) => effect.type !== 'target_revision_created' && effect.type !== 'target_replaced');
  let revision = 0;
  const operations = patch.operations.map((operation) => {
    switch (operation.type) {
      case 'add_concept':
        for (const target of operation.targets) targets.set(target.id, target);
        return `Aggiungi il nodo ${operation.concept.title}, ${operation.concept.estimatedMinutes} minuti. Obiettivi: ${operation.targets.map((target) => `${target.statement} (livello ${target.requiredLevel})`).join('; ')}.`;
      case 'remove_concept': return `Archivia il nodo ${name(operation.conceptId)}.`;
      case 'add_prerequisite': return `Aggiungi ${name(operation.prerequisiteId)} come prerequisito di ${name(operation.conceptId)}.`;
      case 'remove_prerequisite': return `Rimuovi ${name(operation.prerequisiteId)} dai prerequisiti di ${name(operation.conceptId)}.`;
      case 'split_concept': return `Dividi ${name(operation.conceptId)} nei nodi ${operation.concepts.map((node) => node.title).join(', ')}. Distribuzione degli obiettivi: ${operation.targetAssignments.map((assignment) => `${targets.get(assignment.targetId)?.statement ?? assignment.targetId} → ${name(assignment.conceptId)}`).join('; ')}.`;
      case 'merge_concepts': return `Unisci ${operation.conceptIds.map(name).join(', ')} nel nodo ${operation.concept.title}.`;
      case 'update_target': {
        const before = targets.get(operation.targetId);
        const change = operation.change;
        const effect = revisions[revision++];
        const after = change.kind === 'same_objective' ? change : change.target;
        targets.set(change.kind === 'same_objective' ? operation.targetId : change.target.id, after);
        return <>
          <span className="patch-before">Prima{before && `, livello ${before.requiredLevel}`}: {before?.statement ?? operation.targetId}</span>
          <strong>{change.kind === 'same_objective' ? 'Revisione' : 'Nuovo obiettivo'}, livello {after.requiredLevel}:</strong> {after.statement}
          {effect && <span className="patch-consequence">{effect.type === 'target_revision_created'
            ? `Revisione ${effect.previousRevision} → ${effect.currentRevision}. Le prove restano nello storico. Serve una nuova verifica.`
            : 'Il vecchio obiettivo va in archivio. Il nuovo parte senza evidenze ereditate.'}</span>}
        </>;
      }
      case 'upsert_performance': return `Modifica la competenza: ${operation.performance.description}.`;
      case 'remove_performance': return `Rimuovi la competenza ${proposal.performances.find(({ id }) => id === operation.performanceId)?.description ?? operation.performanceId}.`;
    }
  });
  return <>
    <Callout tone="neutral" icon="info">È un’anteprima. Nulla cambia finché non confermi.{patch.operations.some((op) => op.type === 'update_target') && ' Che cosa dovrai dimostrare con i nuovi requisiti?'}</Callout>
    <h4>Operazioni</h4><ol className="patch-list">{operations.map((text, index) => <li key={index}>{text}</li>)}</ol>
    {otherEffects.length > 0 && <><h4>Effetti su obiettivi, progresso ed evidenze</h4><ul className="patch-list">{otherEffects.map((effect, index) => <li key={index}>{describeEffect(effect)}</li>)}</ul></>}
    {patch.issues.length > 0 && <><h4>Controlli della struttura</h4><ul className="patch-list">
      {(['blocking', 'warning'] as const).flatMap((severity) => groupedIssues(patch.issues.filter((issue) => issue.severity === severity), titles).map((issue) =>
        <li key={`${severity}:${issue.key}`} data-severity={severity}><strong>{severity === 'blocking' ? 'Impedimento' : 'Avviso'}:</strong> {issue.text}</li>))}
    </ul></>}
  </>;
}

function describeEffect(effect: Exclude<Patch['effects'][number], { type: 'target_revision_created' | 'target_replaced' }>): string {
  switch (effect.type) {
    case 'concept_added': return `Nuovi obiettivi ${effect.targetIds.join(', ')} senza evidenze ereditate.`;
    case 'concept_archived': return `Il nodo ${effect.conceptId} e gli obiettivi ${effect.targetIds.join(', ')} saranno archiviati; evidenze, progresso storico e accessi restano conservati. Riferimenti rimossi: ${effect.removedReferences.map((ref) => `${ref.owner.kind} ${ref.owner.id} → ${ref.replacedConceptId}`).join(', ') || 'nessuno'}.`;
    case 'concepts_split': return `Gli obiettivi ${effect.targetIds.join(', ')} mantengono gli ID; il progresso deriva dagli obiettivi trasferiti. Riferimenti trasformati: ${effect.rewrittenReferences.map((ref) => `${ref.owner.id}: ${ref.replacedConceptId} → ${ref.replacementConceptIds.join(', ')}`).join('; ') || 'nessuno'}.`;
    case 'concepts_merged': return `Gli obiettivi ${effect.targetIds.join(', ')} mantengono gli ID; il progresso deriva dagli obiettivi trasferiti. Riferimenti trasformati: ${effect.rewrittenReferences.map((ref) => `${ref.owner.id}: ${ref.replacedConceptId} → ${ref.replacementConceptIds.join(', ')}`).join('; ') || 'nessuno'}.`;
    case 'prerequisite_changed': return `Dipendenza ${effect.action === 'added' ? 'aggiunta' : 'rimossa'}: ${effect.prerequisiteId} → ${effect.conceptId}; le evidenze restano invariate.`;
    case 'performance_changed': return `Competenza ${effect.action === 'added' ? 'aggiunta' : effect.action === 'removed' ? 'rimossa' : 'modificata'}: ${effect.current?.description ?? effect.previous?.description ?? effect.performanceId}.`;
  }
}

type Command = RequestRoadmapPatch | ConfirmRoadmapPatch;

function forgetCommand(key: string, command: Command) {
  const schema = 'request' in command ? RequestRoadmapPatchSchema : ConfirmRoadmapPatchSchema;
  if (readTabDraft(key, schema)?.commandId === command.commandId) saveTabDraft(key, null);
}

export function RoadmapPatchCard({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const { projectId, roadmap, roadmapPatch: patch } = snapshot;
  const requestKey = `mentat.patch-command.${projectId}`;
  const confirmKey = `mentat.patch-confirm.${projectId}`;
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<Command | null>(null);
  const [pending, setPending] = useState(() => readTabDraft(requestKey, RequestRoadmapPatchSchema));
  const [consent, setConsent] = useState(() => readTabDraft(confirmKey, ConfirmRoadmapPatchSchema));
  const [saved, setSaved] = useState(true);
  const [notice, setNotice] = useState<{ forView: string; text: string; reload?: boolean } | null>(null);
  const forView = `${roadmap?.version}:${patch?.workId}:${patch?.status}`;
  const feedback = notice?.forView === forView ? notice : null;
  const disabled = busy !== null || feedback?.reload === true;
  const decision = patchDecision(roadmap, patch, consent);
  const retry = decision === 'retry' ? consent : null;
  const resend = pending && canRetryRequest(roadmap, patch, pending) ? pending : null;

  useEffect(() => {
    if (pending && !resend) { forgetCommand(requestKey, pending); setPending(null); }
    if (consent && !retry) { forgetCommand(confirmKey, consent); setConsent(null); }
  }, [pending, resend, requestKey, consent, retry, confirmKey]);

  async function submit(command: Command) {
    const asking = 'request' in command;
    const key = asking ? requestKey : confirmKey;
    setBusy(command);
    setNotice(null);
    setSaved(saveTabDraft(key, command));
    try {
      if (asking) {
        await client.requestRoadmapPatch(projectId, command);
        setText((draft) => draft.trim() === command.request ? '' : draft);
      } else {
        await client.confirmRoadmapPatch(projectId, command);
      }
    } catch (error) {
      if (!(error instanceof MentatApiError) || error.status >= 500) {
        if (asking) setPending(command);
        else setConsent(command);
        setBusy(null);
        return;
      }
      setNotice({ forView, text: learnerError(error.code) });
    }
    forgetCommand(key, command);
    if (asking) setPending(null);
    else setConsent(null);
    // Only the project fact says what was applied. A lost refresh is not a lost command.
    try { onReload(await client.getProject(projectId)); }
    catch { setNotice({ forView, reload: true, text: 'Non ho potuto aggiornare la vista. Ricarica la pagina per controllare la roadmap.' }); }
    finally { setBusy(null); }
  }

  function requestPatch() {
    if (!roadmap || !text.trim()) return;
    void submit({ commandId: newCommandId(), expectedRoadmapVersion: roadmap.version, ...(patch ? { expectedPatchVersion: patch.version } : {}), request: text.trim() });
  }
  const requestId = `patch-request-${projectId}`;
  const requestHint = patch ? undefined : 'Descrivi che cosa cambiare: Mentat prepara un’anteprima, e nulla cambia finché non la confermi.';
  return <section id={`patch-card-${projectId}`} className="patch-card" aria-label={patch ? 'Modifica della roadmap' : 'Richiesta di modifica'}>
    {patch && <>
      <header className="patch-head">
        <h3>Modifica della roadmap (proposta {patch.version})</h3>
        {decision === 'stale' ? <Badge tone="warning" dot>Superata</Badge>
          : decision === 'blocked' ? <Badge tone="warning" dot>Da correggere</Badge>
          : decision === 'pending' ? <Badge tone="warning" dot>In preparazione</Badge>
          : decision === 'failed' ? <Badge tone="danger" dot>Non riuscita</Badge>
          : decision === 'applied' ? <Badge tone="success" dot>Applicata</Badge>
          : <Badge tone="accent" dot>Da confermare</Badge>}
      </header>
      <dl className="kv patch-kv">
        <dt>Richiesta</dt><dd>{patch.request}</dd>
        <dt>Roadmap di partenza</dt><dd>Versione {patch.baseVersion}</dd>
      </dl>
      {decision === 'stale' && <Callout tone="warning">La roadmap è cambiata. Chiedi una nuova modifica sulla versione attuale.</Callout>}
      {decision === 'pending' && <p className="setup-progress"><Spinner />Proposta in preparazione. Puoi disconnetterti senza interrompere il lavoro.</p>}
      {decision === 'failed' && <p role="alert">Proposta non disponibile: {patch.failure}. Puoi chiedere una nuova modifica.</p>}
      {patch.status === 'proposed' && decision !== 'stale' && roadmap?.proposal && <>
        <PatchPreview proposal={roadmap.proposal} patch={patch} />
        {decision === 'blocked' ? <Callout tone="warning">Per poter confermare, chiedi una modifica che risolva gli impedimenti.</Callout> :
          <div className="actions">
            <button type="button" className="primary" key={patch.workId} data-testid={`roadmap-patch-confirm${retry ? '-retry' : ''}-${projectId}`} disabled={disabled} aria-busy={!!busy && 'workId' in busy}
              onClick={() => void submit(retry ?? { commandId: newCommandId(), workId: patch.workId, expectedRoadmapVersion: patch.baseVersion, expectedPatchVersion: patch.version })}>
              <Icon name="check" />{retry ? 'Riprova la conferma' : 'Conferma'}
            </button>
          </div>}
      </>}
      {decision === 'applied' && <Callout tone="success" role="status">Modifica applicata: roadmap alla versione {patch.appliedRoadmapVersion}. Le milestone e gli accessi precedenti restano invariati.</Callout>}
    </>}
    {retry && !busy && <p role="status">Conferma senza risposta. Puoi riprovare per la proposta {retry.expectedPatchVersion} senza applicarla due volte.</p>}
    <div className="patch-request">
      <Field id={requestId} label={patch ? 'Chiedi una modifica' : 'Modifica della roadmap'} count={text.length} max={5000} hint={requestHint}>
        <textarea id={requestId} data-testid={`roadmap-patch-request-${projectId}`} className="patch-textarea" value={text} onChange={(event) => setText(event.target.value)} maxLength={5000}
          aria-describedby={fieldHintIds(requestId, { hint: requestHint })} />
      </Field>
      {resend && busy !== resend && <p role="status">Richiesta senza risposta. Testo da reinviare: <strong>{resend.request}</strong></p>}
      <div className="actions">
        <button type="button" data-testid={`roadmap-patch-request-send-${projectId}`} disabled={disabled || !text.trim() || text.trim() === resend?.request} aria-busy={!!busy && 'request' in busy && busy !== resend}
          onClick={requestPatch}>Richiedi modifica</button>
        {resend && <button type="button" data-testid={`roadmap-patch-request-retry-${projectId}`} disabled={disabled} aria-busy={busy === resend} onClick={() => void submit(resend)}>Riprova invio precedente</button>}
      </div>
    </div>
    {!saved && (retry || resend) && <p role="alert">Il browser non può salvare il tentativo. Riprova prima di chiudere il pannello.</p>}
    <p className="setup-feedback" aria-live="polite">{feedback?.text}</p>
  </section>;
}
