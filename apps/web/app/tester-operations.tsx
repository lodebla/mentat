'use client';

import { useCallback, useEffect, useState } from 'react';
import { providerRoleName, type OperationsLatency, type OperationsTechnicalProblem, type PreparationCheck, type PreparationTrace, type ProjectSnapshot, type TechnicalDetails, type TesterOperationsView } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';

const phaseText: Record<OperationsLatency['phase'], string> = {
  tutor_first_token: 'Primo token del Tutor',
  tutor_turn_end: 'Fine del turno del Tutor',
  evaluation_wait: 'Esito delle risposte aperte',
  roadmap_generation: 'Generazione della roadmap',
  pool_generation: 'Generazione del pool',
  queue_wait: 'Attesa in coda dei lavori interattivi',
};
const problemText: Record<OperationsTechnicalProblem['kind'], string> = {
  silence_cap: 'Tetto di silenzio',
  no_content: 'Nessun contenuto entro il tempo previsto',
  total_duration: 'Durata massima della chiamata raggiunta',
  roadmap_restart: 'Ripartenza della roadmap',
  roadmap_error: 'Errore della roadmap',
  import_over_limit: 'Importazione oltre limite',
};
const invocationText: Record<string, string> = {
  sending: 'in invio', rejected: 'rifiutata, non eseguita', configuration_error: 'errore di configurazione', failed: 'fallita', uncertain: 'incerta', received: 'ricevuta',
};

/** Rounding is presentation only: the API carries the measured milliseconds. */
const seconds = (value: number | null) => value === null ? 'nessuna osservazione' : `${(value / 1000).toLocaleString('it-IT', { maximumFractionDigits: 1 })} s`;
const time = (value: string | null) => value === null ? 'non ancora' : new Date(value).toLocaleString('it-IT');
/** I22: technical details expired with the technical logs are said to be unavailable, never shown as empty. */
const technicalText: Record<TechnicalDetails, string> = {
  available: 'disponibili', expired: 'registro tecnico non disponibile: scaduto dopo 90 giorni', none: 'nessun registro tecnico: nessuna invocazione del modello',
};
const preparationStatusText: Record<PreparationTrace['status'], string> = { pending: 'in corso', admitted: 'ammesso nel pool', hold: 'trattenuto fuori dal pool', failed: 'non riuscito' };
const checkText = (check: PreparationCheck | null) => check === null ? 'non eseguiti'
  : `${check.valid ? 'superati' : `non superati (${check.errors.length} ${check.errors.length === 1 ? 'errore' : 'errori'})`}${check.matches === false ? ', non corrisponde' : ''}${check.artifactFailures > 0 ? `, ${check.artifactFailures} artefatti non validi` : ''}`;
const usd = (value: number | null) => value === null ? 'costo non noto' : `${value.toLocaleString('it-IT', { maximumFractionDigits: 6 })} USD`;

/**
 * I12: the operations of the project as its owner reads them in the tester view: waits with median, p95 and sample size, provider refusals, jobs,
 * evaluation cycles and invocations, Tutor corrections and missing summaries, artifact checks, technical problems. Observations in words, with no
 * threshold, alarm or penalty, and no text of answers or code. Nothing is read until the tester asks for it («Mostra»): the surface lists every project,
 * and each reading goes through the project's whole history. «Aggiorna» reads it again. E21: with them, the trace of each preparation of the pool, whose
 * draft, solver's feedback and final version are shown only once the learner's answer to that exercise was evaluated. The two readings are independent:
 * traces that cannot be read leave the rest of the diagnostics in place.
 */
export function TesterOperations({ snapshot, client }: { snapshot: ProjectSnapshot; client: MentatClient }) {
  const [view, setView] = useState<TesterOperationsView | null>(null);
  const [preparations, setPreparations] = useState<PreparationTrace[]>([]);
  const [tracesFailed, setTracesFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (revision === 0) return;
    let current = true;
    setFailed(false);
    setTracesFailed(false);
    client.getTesterOperations(snapshot.projectId).then((loaded) => { if (current) setView(loaded); }).catch(() => { if (current) setFailed(true); });
    client.getTesterPreparations(snapshot.projectId).then((traces) => { if (current) setPreparations(traces.preparations); }).catch(() => { if (current) setTracesFailed(true); });
    return () => { current = false; };
  }, [client, snapshot.projectId, revision]);
  if (failed) return <p role="status">Diagnostica operativa non disponibile per {snapshot.topic}.</p>;
  if (!view) {
    return <section aria-label={`Diagnostica operativa del progetto ${snapshot.topic}`} data-testid={`tester-operations-${snapshot.projectId}`}>
      <h4>Diagnostica operativa: {snapshot.topic}</h4>
      <button type="button" onClick={reload} disabled={revision > 0} data-testid={`tester-operations-open-${snapshot.projectId}`}>Mostra la diagnostica operativa</button>
    </section>;
  }
  return <section aria-label={`Diagnostica operativa del progetto ${snapshot.topic}`} data-testid={`tester-operations-${snapshot.projectId}`}>
    <h4>Diagnostica operativa: {snapshot.topic}</h4>
    <p>Misure osservative: mediana, 95° percentile e numero di osservazioni. Non sono confrontate con soglie e non producono avvisi. Gli elenchi mostrano le voci più recenti, al massimo cento.</p>
    <button type="button" onClick={reload} data-testid={`tester-operations-reload-${snapshot.projectId}`}>Aggiorna la diagnostica operativa</button>
    <p>Ritmo del Tutor. Serie più lunga di messaggi consecutivi senza un esercizio valutato nella stessa sessione di studio: <strong>{view.longestTutorStreak ?? 'nessuna osservazione'}</strong>.</p>
    <table aria-label="Tempi di attesa">
      <thead><tr><th>Attesa</th><th>Mediana</th><th>95° percentile</th><th>Osservazioni</th></tr></thead>
      <tbody>{view.latencies.map((latency) => <tr key={latency.phase} data-testid={`operations-latency-${latency.phase}`}>
        <td>{phaseText[latency.phase]}</td><td>{seconds(latency.median)}</td><td>{seconds(latency.p95)}</td><td data-testid={`operations-sample-${latency.phase}`}>{latency.sampleSize}</td>
      </tr>)}</tbody>
    </table>
    <p data-testid="operations-rejections">Rifiuti del provider: {view.providerRejections.rateLimited} per frequenza, {view.providerRejections.quota} per quota esaurita (non eseguiti).</p>
    {view.technicalProblems.length > 0 && <ul aria-label="Problemi tecnici">
      {view.technicalProblems.map((problem) => <li key={`${problem.kind}:${problem.workId}:${problem.occurredAt}`} data-testid={`operations-problem-${problem.kind}`}>
        {problemText[problem.kind]} il {time(problem.occurredAt)}, lavoro <code>{problem.workId}</code>{problem.reason ? <> ({problem.reason})</> : null}: problema tecnico, non un voto.
      </li>)}
    </ul>}
    {view.jobs.length > 0 && <table aria-label="Lavori">
      <thead><tr><th>Lavoro</th><th>Tipo</th><th>Priorità e posto</th><th>Tentativo</th><th>Avvio</th><th>Fine</th><th>Esito</th><th>Motivo d’interruzione</th><th>Dettagli tecnici</th></tr></thead>
      <tbody>{view.jobs.map((job) => <tr key={`${job.workId}:${job.startedAt}`} data-testid={`operations-job-${job.workId}`}>
        <td><code>{job.workId}</code></td><td>{job.type}</td>
        <td>{job.slot === 'interactive' ? 'interattivo' : 'in background'}{job.slotNumber === null ? '' : `, posto ${job.slotNumber}`}</td>
        <td>{job.attempt}</td><td>{time(job.startedAt)}</td><td>{time(job.finishedAt)}</td><td>{job.outcome}</td><td>{job.interruptionReason ?? 'nessuno'}</td>
        <td data-testid={`operations-job-details-${job.workId}`}>{technicalText[job.technicalDetails]}</td>
      </tr>)}</tbody>
    </table>}
    {view.administrations.length > 0 && <ul aria-label="Cicli di valutazione per somministrazione">
      {view.administrations.map((administration) => <li key={administration.exerciseId} data-testid={`operations-administration-${administration.exerciseId}`}>
        Esercizio <code>{administration.exerciseId}</code>: {administration.cycles.length} {administration.cycles.length === 1 ? 'ciclo' : 'cicli'}.
        <ol>{administration.cycles.map((cycle) => <li key={cycle.cycleId}>
          Ciclo <code>{cycle.cycleId}</code>, {cycle.status}{cycle.failureReason ? ` (${cycle.failureReason})` : ''}: {cycle.invocations.length === 0 ? 'nessuna invocazione'
            : cycle.invocations.map((invocation) => `${invocationText[invocation.status] ?? invocation.status}${invocation.unavailability ? ` (${invocation.unavailability})` : ''}`).join(', ')}.
          {cycle.technicalDetails === 'expired' ? ` Dettagli tecnici: ${technicalText.expired}.` : ''}
        </li>)}</ol>
      </li>)}
    </ul>}
    {view.turns.some((turn) => turn.corrections.length > 0 || turn.continuitySummaryMissing) && <ul aria-label="Turni del Tutor">
      {view.turns.filter((turn) => turn.corrections.length > 0 || turn.continuitySummaryMissing).map((turn) => <li key={turn.turnId} data-testid={`operations-turn-${turn.turnId}`}>
        Turno <code>{turn.turnId}</code>: {turn.corrections.length} {turn.corrections.length === 1 ? 'correzione' : 'correzioni'}
        {turn.corrections.length > 0 && <> ({turn.corrections.map((correction) => `${correction.reason}, modello ${correction.modelConfigId}`).join('; ')})</>}
        {turn.continuitySummaryMissing ? '; riassunto di continuità mancante' : ''}{turn.technicalDetails === 'expired' ? `; ${technicalText.expired}` : ''}.
      </li>)}
    </ul>}
    {view.artifactChecks.length > 0 && <ul aria-label="Controlli degli artefatti">
      {view.artifactChecks.map((check) => <li key={`${check.artifactId}:${check.attempt}`} data-testid={`operations-check-${check.artifactId}-${check.attempt}`}>
        Artefatto <code>{check.artifactId}</code>, tentativo {check.attempt}, {check.type}: {check.dataBytes} byte, {check.stateCount} stati,
        {' '}{Object.entries(check.phaseMs).map(([phase, ms]) => `${phase} ${ms} ms`).join(', ')}, totale {check.totalMs} ms; {check.outcome === 'accepted' ? 'accettato' : `scartato per la regola ${check.discardRule ?? 'non registrata'}`}.
      </li>)}
    </ul>}
    {view.artifactGenerations.length > 0 && <ul aria-label="Generazione degli artefatti">
      {view.artifactGenerations.map((generation) => <li key={generation.artifactId}>
        Artefatto <code>{generation.artifactId}</code>: {generation.attempts} tentativi, {generation.tokens} token, {generation.generatorMs} ms del generatore{generation.fallback ? ', concluso con il ripiego finale' : ''}.
      </li>)}
    </ul>}
    {tracesFailed && <p role="status" data-testid="operations-preparations-unavailable">Tracce di preparazione non disponibili: il resto della diagnostica è aggiornato.</p>}
    {preparations.length > 0 && <ul aria-label="Tracce di preparazione degli esercizi">
      {preparations.map((trace) => <li key={trace.workId} data-testid={`operations-preparation-${trace.workId}`}>
        Preparazione <code>{trace.workId}</code> ({trace.targetId}, revisione {trace.targetRevision}, livello {trace.level}{trace.requestedBand ? `, fascia ${trace.requestedBand}` : ''}, {trace.priority === 'interactive' ? 'interattiva' : 'in background'}):
        {' '}{preparationStatusText[trace.status]}{trace.itemId ? <>, esercizio <code>{trace.itemId}</code></> : null}{trace.failure ? ` (${trace.failure})` : ''}; policy {trace.policyVersion}.
        {' '}Controlli della bozza: {checkText(trace.checks.initial)}; della versione finale: {checkText(trace.checks.final)}.
        {' '}{trace.decision ? `Decisione del generatore: ${trace.decision.decision}${trace.decision.unresolvedSubstantialIssue ? ', problema sostanziale irrisolto' : ''}.` : 'Nessuna decisione del generatore.'}
        {' '}Costo: {usd(trace.cost.knownUsd)} su {trace.cost.calls} {trace.cost.calls === 1 ? 'invocazione' : 'invocazioni'}{trace.cost.callsWithoutKnownCost > 0 ? `, ${trace.cost.callsWithoutKnownCost} senza costo noto` : ''}.
        <ol>{trace.invocations.map((invocation) => <li key={invocation.providerAttemptId}>
          {providerRoleName(invocation.role)}, modello {invocation.model ?? 'non registrato'}, prompt {invocation.promptVersion ?? 'non registrato'}: {invocationText[invocation.status] ?? invocation.status}
          {invocation.cause ? ` (${invocation.cause})` : ''}{invocation.unavailability ? ` (${invocation.unavailability})` : ''}{invocation.validation ? `, output ${invocation.validation === 'accepted' ? 'accettato' : invocation.validation === 'refused' ? 'rifiutato' : 'in verifica'}` : ''},
          {' '}{usd(invocation.cost.usd)} ({invocation.cost.provenance}){invocation.simulated ? ', simulata' : ''}.
        </li>)}</ol>
        {trace.content === 'hidden_until_answer'
          ? <p>Bozza, risolutore, motivazione e versione finale si leggono dopo la valutazione della tua risposta a questo esercizio: contengono soluzione e criteri.</p>
          : <details><summary>Bozza, risolutore, motivazione e versione finale</summary>
            {trace.decision?.rationale ? <p>Motivazione del generatore: {trace.decision.rationale}</p> : null}
            <pre data-testid={`operations-preparation-content-${trace.workId}`}>{JSON.stringify({ draft: trace.draft, solverInput: trace.solverInput, solverFeedback: trace.solverFeedback, finalItem: trace.finalItem }, null, 2)}</pre>
          </details>}
      </li>)}
    </ul>}
  </section>;
}
