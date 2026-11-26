'use client';

import { useState } from 'react';
import type { ProjectSnapshot } from '@mentat/contract';
import { newCommandId, type MentatClient } from '@mentat/sdk';
import { ExercisePanel } from './exercise-panel';
import { EntryArtifacts } from './tutor-block';
import { providerBusyNotice, type ProvisionalDisplay } from './provisional-state';

type Pretest = NonNullable<ProjectSnapshot['pretest']>;
type Offer = NonNullable<Pretest['explainAgain']>;

const classificationLabels: Record<Pretest['classifications'][string], string> = {
  verified_l2: 'verificato a livello 2',
  presumed_known: 'presunto noto',
  needs_check: 'da controllare',
  unassessed: 'non valutato',
};

function useCommand(client: MentatClient, projectId: string, onReload: (snapshot: ProjectSnapshot) => void) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const run = (command: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    setMessage('');
    void command().then(() => client.getProject(projectId)).then(onReload)
      .catch(() => setMessage(failure)).finally(() => setBusy(false));
  };
  return { busy, message, run };
}

/**
 * «Spiegami di nuovo questo» reuses the learner's existing Tutor conversation: it never skips, completes or grades the trial.
 * Shown only while no trial is open; answering right away ignores it. A review (V05) shows the Tutor's reply in its own conversation
 * (`showReply` false) and ignores the offer with «Prossimo ripasso».
 */
export function ExplainAgain({ offer, snapshot, client, onReload, showReply = true, ignore = 'rispondere subito' }: { offer: Offer; snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void; showReply?: boolean; ignore?: string }) {
  const { busy, message, run } = useCommand(client, snapshot.projectId, onReload);
  const sessionId = snapshot.focus.activeSessionId;
  const statement = snapshot.roadmap?.proposal?.targets.find((target) => target.id === offer.targetId)?.statement ?? offer.targetId;
  const reply = showReply ? snapshot.conversation?.entries.filter((entry) => entry.author === 'tutor').at(-1) : undefined;
  return <section aria-label="Spiegami di nuovo questo">
    <p>Le ultime due prove su «{statement}» non sono andate a buon fine. Puoi chiedere una nuova spiegazione oppure {ignore}.</p>
    <button type="button" data-testid={`explain-again-${snapshot.projectId}-${offer.targetId}`} disabled={busy || !sessionId} onClick={() => run(() => client.sendTutorMessage(snapshot.projectId, {
      commandId: newCommandId(), sessionId: sessionId!, expectedActivationVersion: snapshot.focus.activationVersion,
      text: `${offer.label}: ${statement}`, explainAgain: offer,
    }), 'La richiesta non è stata inviata. Riprova.')}>{offer.label}</button>
    {!sessionId && <p>Per parlare con il Tutor apri prima un nodo del percorso.</p>}
    {reply && sessionId && <>
      <p><strong>Tutor:</strong> {reply.text}</p>
      {reply.artifacts && <EntryArtifacts artifacts={reply.artifacts} projectId={snapshot.projectId} />}
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}

/** `startHere`: «Parti da qui», which also opens the study view once the change is confirmed. */
export function PretestPanel({ snapshot, provisionals, client, onReload, onChoose }: { snapshot: ProjectSnapshot; provisionals: readonly ProvisionalDisplay[]; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void; onChoose: (nodeId: string, access: 'recommendation' | 'learner_request', startHere: boolean, onConfirmation: (message: string) => void) => Promise<string> }) {
  const { busy, message, run } = useCommand(client, snapshot.projectId, onReload);
  const [choiceMessage, setChoiceMessage] = useState('');
  const pretest = snapshot.pretest;
  const proposal = snapshot.roadmap?.proposal;
  if (!pretest || !proposal) return null;
  const choose = (choice: 'start' | 'skip' | 'next') => run(() => client.choosePretest(snapshot.projectId, { commandId: newCommandId(), choice }), 'Il pretest non è disponibile in questo momento. Riprova.');
  const title = (conceptId: string) => proposal.concepts.find((concept) => concept.id === conceptId)?.title ?? conceptId;
  const available = snapshot.focus.availability.filter((entry) => entry.availability !== 'locked');
  const current = snapshot.exercises?.find((exercise) => exercise.exerciseId === pretest.currentExerciseId);
  const open = current && (current.phase === 'awaiting_answer' || current.phase === 'difficulty_pending' || current.phase === 'evaluating');
  const restart = <button type="button" data-testid={`pretest-restart-${snapshot.projectId}`} disabled={busy} onClick={() => choose('start')}>Rifai il pretest</button>;
  const locked = (conceptId: string) => snapshot.focus.availability.find((item) => item.conceptId === conceptId)?.availability === 'locked';
  const pick = (conceptId: string, startHere = false) => {
    void onChoose(conceptId, locked(conceptId) ? 'learner_request' : 'recommendation', startHere, setChoiceMessage).then((outcome) => { if (outcome) setChoiceMessage(outcome); });
  };
  return <section aria-label="Pretest">
    <h3>Pretest</h3>
    {pretest.status === 'offered' && <>
      <p>{pretest.offer.message}</p>
      <button type="button" data-testid={`pretest-start-${snapshot.projectId}`} disabled={busy} onClick={() => choose('start')}>{pretest.offer.actions[0]}</button>
      <button type="button" data-testid={`pretest-skip-${snapshot.projectId}`} disabled={busy} onClick={() => choose('skip')}>{pretest.offer.actions[1]}</button>
    </>}
    {pretest.status === 'skipped' && <>
      <p>Hai scelto di partire senza pretest. Nodi già disponibili:</p>
      <ul aria-label="Nodi disponibili">{available.map((entry) => <li key={entry.conceptId}><button type="button" data-testid={`pretest-available-node-${entry.conceptId}`} onClick={() => pick(entry.conceptId)}>{title(entry.conceptId)}</button></li>)}</ul>
      {restart}
    </>}
    {pretest.status === 'running' && <>
      <p data-testid="pretest-counter">Risposte: {pretest.answered} di {pretest.limit}</p>
      {pretest.preparing && <p>Sto preparando la prossima domanda…</p>}
      {current && <ExercisePanel key={current.exerciseId} exercise={current} client={client} providerBusy={providerBusyNotice(provisionals, 'workId' in current ? current.workId : undefined)} />}
      {!open && !pretest.preparing && pretest.explainAgain && <ExplainAgain offer={pretest.explainAgain} snapshot={snapshot} client={client} onReload={onReload} />}
      {!open && !pretest.preparing && <button type="button" data-testid={`pretest-next-${snapshot.projectId}`} disabled={busy} onClick={() => choose('next')}>Prossima domanda</button>}
      <button type="button" data-testid={`pretest-stop-${snapshot.projectId}`} disabled={busy} onClick={() => run(() => client.stopPretest(snapshot.projectId, { commandId: newCommandId() }), 'Il pretest non è stato interrotto. Riprova.')}>Interrompi</button>
    </>}
    {pretest.status === 'concluded' && <>
      <p>{pretest.conclusionReason === 'stopped' ? 'Pretest interrotto.' : pretest.conclusionReason === 'limit' ? 'Pretest concluso dopo 15 risposte.' : 'Pretest concluso: non restano nodi da orientare.'} Risposte: {pretest.answered} di {pretest.limit}.</p>
      <ul aria-label="Esito del pretest">{proposal.targets.map((target) => <li key={target.id}>{target.statement}: {pretest.classifications[target.id] ? classificationLabels[pretest.classifications[target.id]!] : 'materiale non valutato'}</li>)}</ul>
      {pretest.proposal && <p data-testid="pretest-proposal">Proposta: {title(pretest.proposal.conceptId)}. {pretest.proposal.reason} <button type="button" data-testid={`pretest-start-here-${pretest.proposal.conceptId}`} onClick={() => pick(pretest.proposal!.conceptId, true)}>Parti da qui</button></p>}
      <p>Puoi scegliere qualsiasi altro nodo dalla mappa o da qui:</p>
      <ul aria-label="Altri nodi">{proposal.concepts.filter((concept) => concept.id !== pretest.proposal?.conceptId).map((concept) => <li key={concept.id}><button type="button" data-testid={`pretest-other-node-${concept.id}`} onClick={() => pick(concept.id)}>{locked(concept.id) ? `${concept.title} — Prosegui comunque` : concept.title}</button></li>)}</ul>
      {restart}
    </>}
    <p role="status" aria-live="polite">{message || choiceMessage}</p>
  </section>;
}

export function TestOutPanel({ snapshot, conceptId, provisionals, client, onReload }: { snapshot: ProjectSnapshot; conceptId: string; provisionals: readonly ProvisionalDisplay[]; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const { busy, message, run } = useCommand(client, snapshot.projectId, onReload);
  const testOut = snapshot.testOut?.conceptId === conceptId ? snapshot.testOut : null;
  const running = snapshot.testOut?.status === 'running' || snapshot.pretest?.status === 'running';
  const request = (next: boolean) => run(() => client.requestTestOut(snapshot.projectId, { commandId: newCommandId(), conceptId, ...(next ? { next: true as const } : {}) }), 'Test-out non disponibile in questo momento. Riprova.');
  const current = snapshot.exercises?.find((exercise) => exercise.exerciseId === testOut?.currentExerciseId);
  const open = current && (current.phase === 'awaiting_answer' || current.phase === 'difficulty_pending' || current.phase === 'evaluating');
  const statement = (targetId: string) => snapshot.roadmap?.proposal?.targets.find((target) => target.id === targetId)?.statement ?? targetId;
  return <section aria-label="Test-out del nodo">
    {(!testOut || testOut.status === 'concluded') && <button type="button" data-testid={`test-out-start-${conceptId}`} disabled={busy || running} onClick={() => request(false)}>Test-out del nodo</button>}
    {testOut && <ul aria-label="Prove del test-out">{testOut.targets.map((target) => <li key={target.targetId}>{statement(target.targetId)} — livello richiesto {target.requiredLevel}: {target.outcome ?? (target.exerciseId ? 'in corso' : 'da provare')}</li>)}</ul>}
    {testOut?.status === 'running' && <>
      {testOut.preparing && <p>Sto preparando la prova…</p>}
      {current && <ExercisePanel key={current.exerciseId} exercise={current} client={client} providerBusy={providerBusyNotice(provisionals, 'workId' in current ? current.workId : undefined)} />}
      {!open && !testOut.preparing && testOut.explainAgain && <ExplainAgain offer={testOut.explainAgain} snapshot={snapshot} client={client} onReload={onReload} />}
      {!open && !testOut.preparing && <button type="button" data-testid={`test-out-next-${conceptId}`} disabled={busy} onClick={() => request(true)}>Prossima prova</button>}
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}
