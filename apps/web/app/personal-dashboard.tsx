'use client';

import { useEffect, useState } from 'react';
import type { PersonalDashboard } from '@mentat/db';
import { Card, Spinner } from './ui';
import { KpiTile, RingChart, StackChart } from './progress-reading';

const phaseNames: Record<string, string> = {
  tutor_first_token: 'Prima parola del Tutor', tutor_turn_end: 'Risposta completa del Tutor', evaluation_wait: 'Valutazione della risposta (senza il tempo dell’autovalutazione)',
  roadmap_generation: 'Generazione della roadmap', pool_generation: 'Preparazione di un esercizio', queue_wait: 'Attesa in coda',
};
const kindWords = { reviewer_error: 'errore del Reviewer', technical: 'guasto tecnico, senza voto', invalid_item: 'esercizio non correggibile automaticamente (problema del contenuto, non tuo)' } as const;
const artifactWords: Record<string, string> = { diagram: 'Diagramma', chart: 'Grafico', steps: 'Passi del Tutor', compare: 'Confronto del Tutor' };
const onNode = (node: string | null) => node === null ? 'su un nodo non più nella roadmap' : `sul nodo «${node}»`;
const retirementWords: Record<string, string> = { contested: 'contestato', revision_changed: 'revisione cambiata', manual: 'ritirato a mano', source_archived: 'fonte archiviata' };
const replacementWords = { pending: 'sostituto in preparazione', failed: 'sostituto non riuscito', none: 'nessun sostituto in preparazione' } as const;
const validityWords: Record<string, string> = {
  valid: 'valido', pending: 'in preparazione', not_prepared: 'non preparato', reported: 'segnalato da te', broken: 'non mostrabile', retired: 'ritirato (codice cambiato)',
  moved: 'spostato e aggiornato', renamed: 'rinominato e aggiornato', changed: 'righe cambiate', deleted: 'righe cancellate',
};

const seconds = (ms: number) => `${(ms / 1000).toLocaleString('it-IT', { maximumFractionDigits: 1 })} s`;

/**
 * The areas of §17.3 the progress reading does not cover (I11): Esperienza, Reviewer, Affidabilità, Prestazioni e costi, for one project. Experience is a
 * signal to improve the path and is never a penalty; a failure without a verdict is never a «fail». `version` is the snapshot sequence: a new fact refreshes it.
 */
export function PersonalDashboardPanel({ projectId, topic, version }: { projectId: string; topic: string; version: number }) {
  const [view, setView] = useState<PersonalDashboard | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    void fetch(`/api/account/dashboard?projectId=${encodeURIComponent(projectId)}`, { credentials: 'same-origin' })
      .then(async (response) => { if (!response.ok) throw new Error(String(response.status)); return await response.json() as PersonalDashboard; })
      .then((value) => { if (current) { setView(value); setFailed(false); } }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [projectId, version]);

  return (
    <Card className="dash" label={`Esperienza, affidabilità e attese per ${topic}`} testId={`personal-dashboard-${projectId}`} title="Esperienza, affidabilità e attese" as="h3"
      description={view && !view.realSample ? 'Account di prova: questi dati non entrano nel campione reale.' : undefined}>
      {failed && <p role="alert">Questa parte della dashboard non è disponibile ora.</p>}
      {!view && !failed && <p className="reading-loading"><Spinner />Dashboard in caricamento.</p>}
      {view && (() => {
        const archived = view.projects.find((project) => project.projectId === projectId)?.archived ?? false;
        // «vai al nodo» opens the node of the roadmap by its id (read by the project page); a node no longer in the roadmap has none.
        const nodeLink = (nodeId: string) => <a href={`#nodo/${projectId}/${encodeURIComponent(nodeId)}`} data-testid={`personal-dashboard-node-${projectId}-${nodeId}`}>vai al nodo</a>;
        const olderLeftOut = <li className="pnl-more">Sono mostrati i {view.limits.listEntries} casi più recenti: i precedenti non sono in questo elenco.</li>;
        const samples = view.limits.samplesPerPhase.toLocaleString('it-IT');
        const atLeast = (count: number, reached: boolean) => reached ? `almeno ${count}` : String(count);
        const { costs } = view.performance;
        return (
        <>
          {(() => {
            const { outcomes } = view.reviewer;
            const judged = outcomes.pass + outcomes.partial + outcomes.fail;
            const difficulty = view.experience.perceivedDifficulty;
            const firstWord = view.performance.latencies.find((latency) => latency.phase === 'tutor_first_token');
            const timed = firstWord && firstWord.sampleSize > 0 && firstWord.median !== null && firstWord.p95 !== null ? firstWord : null;
            const knownCalls = costs.calls - costs.callsWithoutKnownCost;
            return (
              <>
                <div className="kpi-grid">
                  <KpiTile label="Esiti del Reviewer" value={String(outcomes.pass)} detail={`corrette su ${judged}`}
                    caption={<span className="chart-legend"><span data-tone="success">corrette {outcomes.pass}</span><span data-tone="warning">in parte {outcomes.partial}</span><span data-tone="muted">errate {outcomes.fail}</span></span>}
                    chart={judged === 0 ? undefined : <StackChart parts={[{ value: outcomes.pass, tone: 'success' }, { value: outcomes.partial, tone: 'warning' }, { value: outcomes.fail, tone: 'muted' }]}
                      label={`Esiti delle risposte valutate dal Reviewer: corrette ${outcomes.pass}, in parte ${outcomes.partial}, errate ${outcomes.fail}.`} />} />
                  <KpiTile label="Difficoltà percepita" value={String(difficulty.sampleSize)} detail={difficulty.sampleSize === 1 ? 'risposta' : 'risposte'}
                    caption={<span className="chart-legend"><span data-tone="success">facile {difficulty.easy}</span><span data-tone="info">impegnativo {difficulty.effortful}</span><span data-tone="warning">molto difficile {difficulty.very_hard}</span></span>}
                    chart={difficulty.easy + difficulty.effortful + difficulty.very_hard === 0 ? undefined : <StackChart parts={[{ value: difficulty.easy, tone: 'success' }, { value: difficulty.effortful, tone: 'info' }, { value: difficulty.very_hard, tone: 'warning' }]}
                      label={`Difficoltà percepita su ${difficulty.sampleSize} risposte: facile ${difficulty.easy}, impegnativo ${difficulty.effortful}, molto difficile ${difficulty.very_hard}.`} />} />
                  <KpiTile label={phaseNames.tutor_first_token!} value={timed ? seconds(timed.median!) : <span className="kpi-na">non valutabile</span>}
                    detail={timed ? 'mediana' : undefined} caption={timed ? `p95 ${seconds(timed.p95!)}` : 'nessuna osservazione'}
                    chart={timed ? <StackChart parts={[{ value: timed.median!, tone: 'accent' }, { value: Math.max(0, timed.p95! - timed.median!), tone: 'muted' }]}
                      label={`${phaseNames.tutor_first_token}: mediana ${seconds(timed.median!)} su un p95 di ${seconds(timed.p95!)}.`} /> : undefined} />
                  <KpiTile label="Chiamate ai modelli" value={String(costs.calls)} caption={`${knownCalls} su ${costs.calls} con costo noto · ${costs.callsWithoutKnownCost} senza`}
                    chart={costs.calls === 0 ? undefined : <RingChart ratio={knownCalls / costs.calls} showPercent label={`Chiamate con costo noto: ${knownCalls} su ${costs.calls}.`} />} />
                </div>
                <p className="kpi-notes">
                  <span>Valutazioni da riprovare <b>{atLeast(view.reliability.unresolvedErrors.length, view.limits.reached.unresolvedErrors)}</b></span>
                  <span>Contenuti sospesi <b>{atLeast(view.reliability.suspendedContents.length, view.limits.reached.suspendedContents)}</b></span>
                  <span>Valutazioni contestate <b>{view.reviewer.contested}</b></span>
                </p>
              </>
            );
          })()}
          <div className="pnl-grid">
            <div className="pnl-block">
              <h4>Esperienza</h4>
              <p className="pnl-lede">Segnali per migliorare il percorso: non tolgono nulla a te né ai tuoi progressi.</p>
              <ul className="pnl-list" aria-label="Esperienza" data-testid="dashboard-experience">
                <li>Difficoltà percepita su {view.experience.perceivedDifficulty.sampleSize} risposte: facile {view.experience.perceivedDifficulty.easy}, impegnativo {view.experience.perceivedDifficulty.effortful}, molto difficile {view.experience.perceivedDifficulty.very_hard}. Non indicata per scelta: {view.experience.perceivedDifficulty.skipped} (le risposte «Non lo so» non la chiedono).</li>
                <li>Risposte del Tutor che hai fermato: {view.experience.interruptions}.</li>
                <li>Richieste di passare al nodo successivo: {view.experience.continueRequests}.</li>
                <li>Richieste di riformulare: {view.experience.feedback.rephrase}. Artefatti segnalati: {view.experience.feedback.reports}.</li>
              </ul>
            </div>
            <div className="pnl-block">
              <h4>Reviewer</h4>
              <ul className="pnl-list" aria-label="Reviewer" data-testid="dashboard-reviewer">
                <li>Esiti delle risposte valutate dal Reviewer: corrette {view.reviewer.outcomes.pass}, in parte {view.reviewer.outcomes.partial}, errate {view.reviewer.outcomes.fail}. Le risposte chiuse e i «Non lo so» non sono qui.</li>
                <li>Valutazioni contestate: {view.reviewer.contested}.</li>
                <li>Errori del Reviewer (risposta del modello non usabile): {view.reviewer.reviewerErrors}. Guasti tecnici senza voto: {view.reviewer.technicalFailures}. Né gli uni né gli altri contano come risposte errate.</li>
              </ul>
            </div>
          </div>
          <div className="pnl-block">
            <h4>Affidabilità</h4>
            {archived && <p className="pnl-lede">Progetto archiviato: in sola lettura, nulla si può riprovare.</p>}
            <div className="pnl-grid">
              <div>
                <p className="pnl-caption">Valutazioni in errore</p>
                <ul className="pnl-list" aria-label="Errori irrisolti" data-testid="dashboard-unresolved">
                  {view.reliability.unresolvedErrors.length === 0 && <li>Nessuna valutazione in errore.</li>}
                  {view.reliability.unresolvedErrors.map((entry) => (
                    <li key={entry.exerciseId}>Esercizio {onNode(entry.node)}: {kindWords[entry.kind]}.{' '}
                      {archived || entry.kind === 'invalid_item' ? null : <>Puoi riprovare la valutazione dall’esercizio{entry.nodeId !== null && <>: {nodeLink(entry.nodeId)}</>}.</>}
                    </li>
                  ))}
                  {view.limits.reached.unresolvedErrors && olderLeftOut}
                </ul>
              </div>
              <div>
                <p className="pnl-caption">Esercizi sospesi</p>
                <ul className="pnl-list" aria-label="Contenuti sospesi" data-testid="dashboard-suspended">
                  {view.reliability.suspendedContents.length === 0 && <li>Nessun contenuto sospeso.</li>}
                  {view.reliability.suspendedContents.map((entry) => <li key={entry.itemId}>Esercizio {onNode(entry.node)}: {retirementWords[entry.reason] ?? entry.reason}, {replacementWords[entry.replacement]}.</li>)}
                  {view.limits.reached.suspendedContents && olderLeftOut}
                </ul>
              </div>
              <div>
                <p className="pnl-caption">Artefatti del Tutor</p>
                <ul className="pnl-list" aria-label="Validità degli artefatti" data-testid="dashboard-artifacts">
                  {view.reliability.artifacts.length === 0 && <li>Nessun artefatto generato o segnalato.</li>}
                  {view.reliability.artifacts.map((entry) => (
                    <li key={entry.artifactId}>
                      {artifactWords[entry.type] ?? entry.type}{entry.summary === null ? '' : ` «${entry.summary}»`} {onNode(entry.node)}: {validityWords[entry.validity] ?? entry.validity}.
                      {entry.nodeId !== null && <> {nodeLink(entry.nodeId)}.</>}
                    </li>
                  ))}
                  {view.limits.reached.artifacts && olderLeftOut}
                </ul>
              </div>
              <div>
                <p className="pnl-caption">Citazioni del codice</p>
                <ul className="pnl-list" aria-label="Riferimenti al codice" data-testid="dashboard-code-references">
                  {view.reliability.codeReferences.length === 0 && <li>Nessun riferimento al codice.</li>}
                  {view.reliability.codeReferences.map((entry) => <li key={entry.reference}><code>{entry.reference}</code>: {validityWords[entry.validity] ?? entry.validity}.</li>)}
                  {view.limits.reached.codeReferences && olderLeftOut}
                </ul>
              </div>
            </div>
          </div>
          <div className="pnl-block">
            <h4>Prestazioni e costi</h4>
            <ul className="pnl-list" aria-label="Attese" data-testid="dashboard-latencies">
              {view.performance.latencies.map((latency) => (
                <li key={latency.phase} data-testid={`dashboard-latency-${latency.phase}`}>
                  <strong>{phaseNames[latency.phase] ?? latency.phase}</strong>: {latency.sampleSize === 0 || latency.median === null || latency.p95 === null
                    ? 'nessuna osservazione, non valutabile.'
                    : `mediana ${seconds(latency.median)}, p95 ${seconds(latency.p95)}, ${view.limits.reached.phases[latency.phase]
                      ? `sulle ultime ${samples} osservazioni` : `su ${latency.sampleSize} ${latency.sampleSize === 1 ? 'osservazione' : 'osservazioni'}`}.`}
                </li>
              ))}
            </ul>
            <p className="pnl-lede" data-testid="dashboard-costs">
              Chiamate ai modelli: {costs.calls}. Totale noto: {costs.knownTotalUsd === null ? 'nessun importo noto' : `${costs.knownTotalUsd.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 6 })} USD`}.
              {' '}Chiamate senza costo noto, escluse dalla somma: {costs.callsWithoutKnownCost}.
              {' '}{view.limits.reached.calls
                ? `Costi parziali: contano solo le ultime ${view.limits.callsPerProject.toLocaleString('it-IT')} chiamate di ogni progetto; il totale completo è nei costi del progetto.`
                : 'Il dettaglio per sessione e ruolo è nei costi del progetto.'}
            </p>
          </div>
        </>
        );
      })()}
    </Card>
  );
}
