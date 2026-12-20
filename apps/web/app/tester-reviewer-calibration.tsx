'use client';

import { useEffect, useState } from 'react';
import type { ReviewerCalibrationResult, TesterReviewerCalibrationView } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';

const categoryText: Record<string, string> = {
  concise_correct: 'risposte concise corrette',
  paraphrase: 'parafrasi',
  fluent_wrong: 'risposte fluenti ma sbagliate',
  conceptual_error: 'errori concettuali',
  pass_partial_boundary: 'casi al confine fra pass e partial',
  manipulation: 'tentativi di istruire il Reviewer',
};
const reasonText = { set: 'il set dei casi', model: 'il modello', prompt: 'il prompt' } as const;
const notEvaluableText = { too_few_cases: 'troppo pochi casi valutati', no_outcome_variety: 'un solo esito umano fra i casi valutati' } as const;
const domainText: Record<string, string> = {
  mathematics: 'Matematica', science: 'Scienze', engineering: 'Ingegneria', programming: 'Programmazione', languages: 'Lingue',
  humanities: 'Materie umanistiche', social_sciences: 'Scienze sociali', health: 'Salute', other: 'Altra', unclassified: 'Non indicata',
};

const decimal = (value: number) => value.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const changed = (reasons: readonly (keyof typeof reasonText)[]) => reasons.map((reason) => reasonText[reason]).join(', ');

function Result({ result }: { result: ReviewerCalibrationResult }) {
  const { sample, evaluation } = result;
  const failures = sample.technicalFailures;
  const technical = failures.unevaluable + failures.notRun + failures.unavailable + failures.invalidVerdict;
  return <li data-testid={`reviewer-calibration-result-${result.verificationId}`}>
    <p>
      Verifica del {new Date(result.completedAt).toLocaleString('it-IT')}: set versione {result.setVersion}, prompt <code>{result.promptVersion}</code>,
      configurazione del modello <code>{result.modelConfigId.slice(0, 12)}</code> (Reviewer <code>{result.reviewerVersion}</code>).
    </p>
    <p>
      Campione: {sample.caseCount} casi, {sample.evaluableCases} valutabili. Guasti tecnici, separati dai fail: {technical}
      ({failures.unevaluable} rifiutati dal provider, {failures.notRun} non eseguiti, {failures.unavailable} non più disponibili, {failures.invalidVerdict} verdetti non validi).
      {sample.erasedCases > 0 ? ` Casi cancellati prima dell’esecuzione: ${sample.erasedCases}.` : ''}
    </p>
    <p>
      Composizione: {Object.entries(sample.composition).map(([category, count]) => `${categoryText[category] ?? category} ${count}`).join(', ') || 'nessun caso noto'}.
      Esiti umani: pass {sample.humanOutcomes.pass}, partial {sample.humanOutcomes.partial}, fail {sample.humanOutcomes.fail}.
      Esiti del Reviewer sui casi valutabili: pass {sample.reviewerOutcomes.pass}, partial {sample.reviewerOutcomes.partial}, fail {sample.reviewerOutcomes.fail}.
    </p>
    <p>
      {evaluation.status === 'evaluable'
        ? `Accordo (QWK): ${decimal(evaluation.qwk)}. Indulgenza media: ${evaluation.meanLeniency > 0 ? '+' : ''}${decimal(evaluation.meanLeniency)}.`
        : `Risultato non valutabile: ${notEvaluableText[evaluation.reason]}.`}
      {' '}{result.stale ? `Risultato da rieseguire: sono cambiati ${changed(result.staleReasons)}.` : 'Corrisponde a set, modello e prompt attuali.'}
    </p>
    {result.audit && <details><summary>Voti più alti del riferimento: {result.audit.inflated} su {sample.evaluableCases}</summary>
      <p>{result.audit.comparable ? `Voti cambiati rispetto alla verifica precedente sugli stessi casi: ${result.audit.changed} su ${result.audit.comparable}.`
        : 'Servono due verifiche valide degli stessi casi con lo stesso modello, prompt e set per confrontare i voti.'}</p>
      <ul>{result.audit.groups.map(({ dimension, key, cases, inflated, evaluation: metric }) => <li key={`${dimension}:${key}`}>
        {dimension === 'domain' ? `Disciplina: ${domainText[key] ?? key}` : `Tipo: ${categoryText[key] ?? key}`}. Voti più alti: {inflated}/{cases}.
        {metric.status === 'evaluable' ? ` QWK ${decimal(metric.qwk)}. Indulgenza ${decimal(metric.meanLeniency)}.${metric.qwk < 0.7 || metric.meanLeniency > 0.15 ? ' Controlla questi casi.' : ''}`
          : ` ${notEvaluableText[metric.reason]}.`}
      </li>)}</ul>
    </details>}
  </li>;
}

/**
 * I17: the calibration of the Reviewer in the tester view of «Oggi», in words: the opening reference, when a result is evaluable,
 * every result with its versions, sample, technical failures and whether it should be run again. A reading only: no button here
 * starts a verification, and no measure is read as a green light.
 */
export function TesterReviewerCalibration({ client }: { client: MentatClient }) {
  const [view, setView] = useState<TesterReviewerCalibrationView | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let current = true;
    setFailed(false);
    client.getTesterReviewerCalibration().then((loaded) => { if (current) setView(loaded); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, revision]);
  return <section aria-label="Calibrazione del Reviewer" data-testid="tester-reviewer-calibration">
    <h3>Calibrazione del Reviewer</h3>
    {failed && <p role="status">Calibrazione del Reviewer non disponibile.</p>}
    {view && <>
      <p>Reviewer sperimentale: la verifica indipendente è incompleta. Le misure descrivono il set controllato da persone e non valgono per ogni contenuto.</p>
      <p>{view.openingReference.text}</p>
      <p>{view.evaluability.text}</p>
      <p>
        Configurazione attuale: {view.current.setVersion === null ? 'nessun set pubblicato' : `set versione ${view.current.setVersion}`}, prompt <code>{view.current.promptVersion}</code>,
        {' '}{view.current.modelConfigId === null ? 'nessun modello configurato' : <>configurazione del modello <code>{view.current.modelConfigId.slice(0, 12)}</code></>}.
      </p>
      <p role="status">
        {view.results.length === 0 ? 'Nessuna verifica del Reviewer sul set controllato.'
          : view.rerunRequired ? `Ultimo risultato da rieseguire: sono cambiati ${changed(view.rerunReasons)}.`
            : 'L’ultimo risultato corrisponde a set, modello e prompt attuali.'}
        {' '}Una verifica parte solo con un lancio esplicito dall’amministrazione o con «mentat models verify reviewer».
      </p>
      <button type="button" data-testid="tester-reviewer-calibration-reload" onClick={() => setRevision((value) => value + 1)}>Aggiorna la calibrazione del Reviewer</button>
      {view.results.length > 0 && <ol aria-label="Risultati della calibrazione, dal più recente">
        {view.results.map((result) => <Result key={result.verificationId} result={result} />)}
      </ol>}
      {view.results.length >= view.historyLimit && <p>Sono mostrati i {view.historyLimit} risultati più recenti.</p>}
    </>}
  </section>;
}
