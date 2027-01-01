'use client';

import { useEffect, useRef, useState } from 'react';
import type { ProjectSnapshot } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { practiceRefusal } from './study-practice';
import type { StudyStep } from './session-choice';
import { ExercisePanel } from './exercise-panel';
import { EntryArtifacts } from './tutor-block';
import { providerBusyNotice, type ProvisionalDisplay } from './provisional-state';
import { Badge, Spinner, type Tone } from './ui';
import { Icon } from './icons';

type Pretest = NonNullable<ProjectSnapshot['pretest']>;
type Offer = NonNullable<Pretest['explainAgain']>;

/** The pretest classification of a target or node in words, wherever the learner reads it. */
export const classificationLabels: Record<Pretest['classifications'][string], string> = {
  verified_l2: 'verificato a livello 2',
  presumed_known: 'presunto noto',
  needs_check: 'da controllare',
  unassessed: 'non valutato',
};

/** The chat already has a question or a trial: the learner reads which, not a generic failure. */
function practiceOpen(error: unknown): string | null {
  const conflict = error instanceof MentatApiError && error.details && 'conflictType' in error.details ? error.details.conflictType : null;
  return conflict === 'waiting_practice_open' || conflict === 'exercise_preparation_in_progress' || conflict === 'exercise_answer_required'
    ? practiceRefusal(error) : null;
}

function useCommand(client: MentatClient, projectId: string, onReload: (snapshot: ProjectSnapshot) => void) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const run = (command: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    setMessage('');
    void command().then(() => client.getProject(projectId)).then(onReload)
      .catch((error: unknown) => setMessage(practiceOpen(error) ?? failure)).finally(() => setBusy(false));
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
  return <section className="explain-again" aria-label="Spiegami di nuovo questo">
    <Icon name="sparkle" />
    <div className="explain-again-body">
      <p>Le ultime due prove su «{statement}» non sono andate a buon fine. Puoi chiedere una nuova spiegazione oppure {ignore}.</p>
      <button type="button" className="primary" data-testid={`explain-again-${snapshot.projectId}-${offer.targetId}`} disabled={busy || !sessionId} aria-busy={busy} onClick={() => run(() => client.sendTutorMessage(snapshot.projectId, {
        commandId: newCommandId(), sessionId: sessionId!, expectedActivationVersion: snapshot.focus.activationVersion,
        text: `${offer.label}: ${statement}`, explainAgain: offer,
      }), 'La richiesta non è stata inviata. Riprova.')}>{offer.label}</button>
      {!sessionId && <p className="muted">Per parlare con il Tutor apri prima un nodo della roadmap.</p>}
      {reply && sessionId && <div className="explain-again-reply">
        <p><strong>Tutor:</strong> {reply.text}</p>
        {reply.artifacts && <EntryArtifacts artifacts={reply.artifacts} projectId={snapshot.projectId} />}
      </div>}
      {message && <p role="status">{message}</p>}
    </div>
  </section>;
}

const classificationTones: Record<Pretest['classifications'][string], Tone> = { verified_l2: 'success', presumed_known: 'info', needs_check: 'warning', unassessed: 'neutral' };

type PretestAction = 'start' | 'skip' | 'next' | 'stop';

function sendPretestAction(client: MentatClient, projectId: string, pretest: Pretest, choice: PretestAction) {
  const commandId = newCommandId();
  switch (choice) {
    case 'skip': return client.choosePretest(projectId, { commandId, choice });
    case 'start': {
      const restartAfter = pretest.runId ?? (pretest.status === 'skipped' ? 'skip' : undefined);
      return client.choosePretest(projectId, { commandId, choice, ...(restartAfter && { restartAfter }) });
    }
    case 'next': return client.choosePretest(projectId, { commandId, choice, runId: pretest.runId!, afterExerciseId: pretest.currentExerciseId });
    case 'stop': return client.stopPretest(projectId, { commandId, runId: pretest.runId! });
  }
}

/**
 * After «Non lo so» the next question comes by itself: there is no answer to look at, so «Prossima domanda» would be an empty step.
 * «Spiegami di nuovo questo» still waits for the learner, and a failed advance leaves «Prossima domanda» to retry.
 */
export function PretestPanel({ snapshot, step, inConversation, provisionals, client, onReload, onChoose }: { snapshot: ProjectSnapshot; step: StudyStep | null; inConversation?: boolean; provisionals: readonly ProvisionalDisplay[]; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void; onChoose: (nodeId: string, access: 'recommendation' | 'learner_request', onConfirmation: (message: string) => void) => Promise<string> }) {
  const [working, setWorking] = useState<PretestAction>();
  const [message, setMessage] = useState('');
  const busy = working !== undefined;
  const [choiceMessage, setChoiceMessage] = useState('');
  const [declined, setDeclined] = useState<string>();
  const advanced = useRef<string | undefined>(undefined);
  const pretest = snapshot.pretest;
  const proposal = snapshot.roadmap?.proposal;
  const answered = snapshot.exercises?.find((exercise) => exercise.exerciseId === pretest?.currentExerciseId);
  const advance = pretest?.status === 'running' && !pretest.preparing && !pretest.explainAgain && answered?.phase === 'evaluated' && declined === answered.exerciseId ? answered.exerciseId : undefined;
  async function choose(choice: PretestAction) {
    if (!pretest || busy) return;
    setWorking(choice);
    setMessage('');
    setChoiceMessage('');
    let notice = '';
    try {
      await sendPretestAction(client, snapshot.projectId, pretest, choice);
    } catch (error) {
      notice = practiceOpen(error) ?? (error instanceof MentatApiError && error.status === 409
        ? 'Il pretest è cambiato. Controlla la scelta attuale.'
        : 'Conferma non ricevuta. Controlla lo stato del pretest prima di ripetere la scelta.');
    }
    // A reply may be lost after the server saved the choice. Read the result even then, never send a second command.
    try {
      onReload(await client.getProject(snapshot.projectId));
      setMessage(notice);
    } catch {
      setMessage('Non riesco ad aggiornare il pretest. Ricarica la pagina per vedere lo stato attuale.');
    } finally {
      setWorking(undefined);
    }
  }
  useEffect(() => {
    if (busy || !advance || advanced.current === advance) return;
    advanced.current = advance;
    void choose('next');
  });
  const advancing = advance !== undefined && !message;
  if (!pretest || !proposal) return null;
  const title = (conceptId: string) => proposal.concepts.find((concept) => concept.id === conceptId)?.title ?? conceptId;
  const available = pretest.status === 'skipped' ? snapshot.focus.availability.filter((entry) => entry.availability !== 'locked') : [];
  const current = snapshot.exercises?.find((exercise) => exercise.exerciseId === pretest.currentExerciseId);
  const open = current && (current.phase === 'awaiting_answer' || current.phase === 'difficulty_pending' || current.phase === 'evaluating');
  const restart = <div className="actions"><button type="button" className="ghost" data-testid={`pretest-restart-${snapshot.projectId}`} disabled={busy} aria-busy={busy && working === 'start'} onClick={() => void choose('start')}><Icon name="repeat" />Rifai il pretest</button></div>;
  const locked = (conceptId: string) => snapshot.focus.availability.find((item) => item.conceptId === conceptId)?.availability === 'locked';
  const proposalNode = step?.source === 'pretest' ? step : null;
  const resume = step?.source === 'active' || step?.source === 'paused' ? step : null;
  const alternatives = pretest.status === 'concluded' ? proposal.concepts.filter((concept) => concept.id !== (proposalNode ?? resume)?.nodeId) : [];
  const pick = (conceptId: string) => {
    void onChoose(conceptId, locked(conceptId) ? 'learner_request' : 'recommendation', setChoiceMessage).then((outcome) => { if (outcome) setChoiceMessage(outcome); });
  };
  return <section className="assessment-panel pretest-panel" aria-label="Pretest" data-status={pretest.status}>
    <div className="assessment-head">
      <h3><Icon name="target" />Pretest</h3>
      {pretest.status === 'running' && <div className="assessment-progress">
        <p data-testid="pretest-counter">{pretest.limit === 1 ? `Risposte: ${pretest.answered} su 1` : `Risposte: ${pretest.answered} su al massimo ${pretest.limit} domande brevi`}</p>
        <progress max={Math.max(1, pretest.limit)} value={pretest.answered} aria-hidden="true" />
      </div>}
    </div>
    {pretest.status === 'offered' && <div className="pretest-offer">
      <span className="pretest-offer-icon" aria-hidden="true"><Icon name="sparkle" size={20} /></span>
      <div className="pretest-offer-body">
        <p className="assessment-lead">{pretest.offer.message}</p>
        <p className="muted">Serve a scegliere da dove partire. Non assegna obiettivi appresi né punti Elo.</p>
        <div className="actions">
          <button type="button" data-testid={`pretest-start-${snapshot.projectId}`} disabled={busy} aria-busy={busy && working === 'start'} onClick={() => void choose('start')}>{pretest.offer.actions[0]}</button>
          <button type="button" className="ghost" data-testid={`pretest-skip-${snapshot.projectId}`} disabled={busy} aria-busy={busy && working === 'skip'} onClick={() => void choose('skip')}>{pretest.offer.actions[1]}</button>
        </div>
      </div>
    </div>}
    {pretest.status === 'skipped' && <>
      <p className="assessment-lead">Hai scelto di partire senza pretest. Nodi già disponibili:</p>
      <ul className="assessment-nodes" aria-label="Nodi disponibili">{available.map((entry) => <li key={entry.conceptId}><button type="button" data-testid={`pretest-available-node-${entry.conceptId}`} onClick={() => pick(entry.conceptId)}>{title(entry.conceptId)}</button></li>)}</ul>
      {restart}
    </>}
    {pretest.status === 'running' && <>
      {(pretest.preparing || advancing) && <p className="assessment-preparing"><Spinner />Sto preparando la prossima domanda…</p>}
      {current && !advancing && <ExercisePanel key={current.exerciseId} exercise={current} client={client} providerBusy={providerBusyNotice(provisionals, 'workId' in current ? current.workId : undefined)} onAnswered={(answer) => { if (answer.kind === 'dont_know') setDeclined(current.exerciseId); }} />}
      {!open && !pretest.preparing && pretest.explainAgain && <ExplainAgain offer={pretest.explainAgain} snapshot={snapshot} client={client} onReload={onReload} />}
      <div className="assessment-bar">
        {!open && !pretest.preparing && !advancing && <button type="button" className="primary large" data-testid={`pretest-next-${snapshot.projectId}`} disabled={busy} aria-busy={busy && working === 'next'} onClick={() => void choose('next')}>Prossima domanda<Icon name="arrowRight" /></button>}
        <button type="button" className="ghost" data-testid={`pretest-stop-${snapshot.projectId}`} disabled={busy} aria-busy={busy && working === 'stop'} onClick={() => void choose('stop')}>Interrompi</button>
      </div>
    </>}
    {pretest.status === 'concluded' && <>
      {/* A pretest that ended by itself keeps its last question: its outcome comes before the summary. */}
      {current?.phase === 'evaluated' && <ExercisePanel key={current.exerciseId} exercise={current} client={client} showQuestion />}
      <p className="assessment-lead">{pretest.conclusionReason === 'stopped' ? 'Pretest interrotto.' : pretest.conclusionReason === 'limit' ? `Pretest concluso dopo ${pretest.limit} risposte.` : 'Pretest concluso: per ora non ci sono altre domande utili.'} Risposte: {pretest.answered} di {pretest.limit}.</p>
      {proposalNode && pretest.proposal && <p className="assessment-proposal" data-testid="pretest-proposal">
        Proposta: {proposalNode.title}. {pretest.proposal.reason}{' '}
        <button type="button" className={inConversation ? 'primary' : 'secondary'} data-testid={`pretest-start-here-${proposalNode.nodeId}`} onClick={() => pick(proposalNode.nodeId)}>Parti da qui<Icon name="arrowRight" /></button>
      </p>}
      {resume && <p className="assessment-lead">{resume.source === 'active' ? 'Stai studiando' : 'Hai messo in pausa'} <strong>{resume.title}</strong>.</p>}
      {resume && pretest.proposal && resume.nodeId !== pretest.proposal.conceptId && <details>
        <summary>Perché il pretest propone {title(pretest.proposal.conceptId)}?</summary>
        <p>{pretest.proposal.reason}</p>
      </details>}
      {(pretest.answered > 0 || pretest.orientations.length > 0) && <p className="muted">Il pretest indica il livello di partenza. Qui vedi le prove ancora valide, anche quelle precedenti. Solo gli esercizi fuori dal pretest contano per gli obiettivi appresi e i ripassi.</p>}
      <ul className="list-rows assessment-outcomes" aria-label="Esito del pretest">{proposal.targets.map((target) => {
        const classification = pretest.classifications[target.id];
        const basis = classification === 'verified_l2' && pretest.orientations.some((entry) => entry.origin === 'direct' && entry.supportResponses.some((response) =>
          response.followUp && response.targetId === target.id && response.targetRevision === target.revision && response.verdict === 'pass'));
        return <li key={target.id}>
          {target.statement}: <Badge tone={classification ? classificationTones[classification] : 'neutral'}>{classification ? classificationLabels[classification] : 'materiale non valutato'}</Badge>
          {basis && <small className="muted">La domanda sulle basi verifica solo questo obiettivo, non l’intero nodo.</small>}
        </li>;
      })}</ul>
      {alternatives.length > 0 && <>
        <p className="muted">Puoi scegliere un altro nodo dalla mappa o da qui:</p>
        <ul className="assessment-nodes" aria-label="Altri nodi">{alternatives.map((concept) => <li key={concept.id}>
          <button type="button" data-testid={`pretest-other-node-${concept.id}`} onClick={() => pick(concept.id)}>{locked(concept.id) ? `${concept.title} — Prosegui comunque` : concept.title}</button>
        </li>)}</ul>
      </>}
      {restart}
    </>}
    <p role="status" aria-live="polite">{message || choiceMessage}</p>
  </section>;
}

const testOutVerdicts = {
  pass: { tone: 'success', label: 'corretta' },
  partial: { tone: 'warning', label: 'in parte corretta' },
  fail: { tone: 'danger', label: 'da riprendere' },
  excluded: { tone: 'neutral', label: 'non conta: risposta dopo un chiarimento o contestata' },
} as const;

export function TestOutPanel({ snapshot, conceptId, provisionals, client, onReload }: { snapshot: ProjectSnapshot; conceptId: string; provisionals: readonly ProvisionalDisplay[]; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const { busy, message, run } = useCommand(client, snapshot.projectId, onReload);
  const testOut = snapshot.testOut?.conceptId === conceptId ? snapshot.testOut : null;
  const running = snapshot.testOut?.status === 'running' || snapshot.pretest?.status === 'running';
  const request = (next: boolean) => run(() => client.requestTestOut(snapshot.projectId, { commandId: newCommandId(), conceptId, ...(next ? { next: true as const } : {}) }), 'Test-out non disponibile in questo momento. Riprova.');
  const current = snapshot.exercises?.find((exercise) => exercise.exerciseId === testOut?.currentExerciseId);
  const open = current && (current.phase === 'awaiting_answer' || current.phase === 'difficulty_pending' || current.phase === 'evaluating');
  const statement = (targetId: string) => snapshot.roadmap?.proposal?.targets.find((target) => target.id === targetId)?.statement ?? targetId;
  return <section className="assessment-panel test-out-panel" aria-label="Test-out del nodo">
    {(!testOut || testOut.status === 'concluded') && <button type="button" data-testid={`test-out-start-${conceptId}`} disabled={busy || running} aria-busy={busy} onClick={() => request(false)}><Icon name="target" />Test-out del nodo</button>}
    {testOut && <ul className="list-rows assessment-outcomes" aria-label="Prove del test-out">{testOut.targets.map((target) => {
      const verdict = target.outcome && testOutVerdicts[target.outcome];
      const pending = target.exerciseId && testOut.status === 'running' && current?.exerciseId === target.exerciseId && current.phase !== 'error';
      return <li key={target.targetId}>{statement(target.targetId)} — livello richiesto {target.requiredLevel}:{' '}
        {verdict ? <Badge tone={verdict.tone}>{verdict.label}</Badge>
          : <Badge tone={pending ? 'accent' : 'neutral'}>{pending ? 'in corso' : target.exerciseId ? 'non valutata' : 'da provare'}</Badge>}
      </li>;
    })}</ul>}
    {testOut?.preparing && <p className="assessment-preparing"><Spinner />Sto preparando la prova…</p>}
    {current && <ExercisePanel key={current.exerciseId} exercise={current} client={client} showQuestion
      requiredLevel={testOut?.targets.find((target) => target.exerciseId === current.exerciseId)?.requiredLevel}
      providerBusy={providerBusyNotice(provisionals, 'workId' in current ? current.workId : undefined)} />}
    {testOut?.status === 'running' && <>
      {!open && !testOut.preparing && testOut.explainAgain && <ExplainAgain offer={testOut.explainAgain} snapshot={snapshot} client={client} onReload={onReload} />}
      {!open && !testOut.preparing && <div className="assessment-bar"><button type="button" className="primary" data-testid={`test-out-next-${conceptId}`} disabled={busy} aria-busy={busy} onClick={() => request(true)}>Prossima prova<Icon name="arrowRight" /></button></div>}
    </>}
    {message && <p role="status">{message}</p>}
  </section>;
}
