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

function HumanCoverage({ counts }: { counts: Record<string, number> }) {
  const known = Object.entries(domainText);
  const missing = known.filter(([key]) => key !== 'unclassified' && !counts[key]).map(([, label]) => label);
  const present = known.filter(([key]) => counts[key]);
  if (!present.length) return <p>Nessun caso umano pubblicato nel set attuale. I candidati in attesa di giudizio non sono riferimenti.</p>;
  return <details>
    <summary>Casi umani per disciplina nel set attuale</summary>
    <p>{present.map(([key, label]) => `${label}: ${counts[key]}`).join(' · ')}.</p>
    {missing.length > 0 && <p>Senza casi umani: {missing.join(', ')}.</p>}
    <p>Un risultato complessivo non verifica le singole discipline. I casi senza disciplina non si possono attribuire a una materia.</p>
  </details>;
}

function Group({ group }: { group: ReviewerCalibrationResult['audit']['groups'][number] }) {
  const { dimension, key, cases, humanCases, inflated, evaluation, comparable, changed } = group;
  const label = dimension === 'domain' ? domainText[key] : categoryText[key];
  return <li>
    <strong>{label ?? key}</strong>. {cases === 0
      ? <>Nessun voto confrontabile. Casi umani: {humanCases}.</>
      : <>
        Voti confrontabili: {cases} su {humanCases}. Voti più alti: {inflated} su {cases}.
        {evaluation.status === 'evaluable'
          ? ` QWK ${decimal(evaluation.qwk)}. Indulgenza ${decimal(evaluation.meanLeniency)}.${evaluation.qwk < 0.7 || evaluation.meanLeniency > 0.15 ? ' Controlla questi casi.' : ''}`
          : ` Accordo non valutabile: ${notEvaluableText[evaluation.reason]}.`}
        {comparable > 0 && ` Voti cambiati: ${changed} su ${comparable}.`}
      </>}
  </li>;
}

function Result({ result }: { result: ReviewerCalibrationResult }) {
  const { sample, evaluation, audit } = result;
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
    <details>
      <summary>Confronti per disciplina e tipo. {sample.evaluableCases === 0 ? 'Nessun voto confrontabile.' : `Voti più alti del riferimento: ${audit.inflated} su ${sample.evaluableCases}.`}</summary>
      <p>{audit.comparable ? `Voti cambiati: ${audit.changed} su ${audit.comparable}.` : 'Nessun voto da confrontare con la verifica precedente.'}
        {' '}Il confronto usa solo i casi con un voto in entrambe le verifiche consecutive dello stesso set, modello e prompt.</p>
      {(['domain', 'category'] as const).map((dimension) => {
        const groups = audit.groups.filter((group) => group.dimension === dimension);
        if (!groups.length) return null;
        const heading = dimension === 'domain' ? 'Per disciplina' : 'Per tipo di risposta';
        return <div key={dimension}>
          <h4>{heading}</h4>
          <ul className="pnl-list" aria-label={heading}>{groups.map((group) => <Group key={group.key} group={group} />)}</ul>
        </div>;
      })}
    </details>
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
    setView(null);
    client.getTesterReviewerCalibration().then((loaded) => { if (current) setView(loaded); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, revision]);
  return <section className="reviewer-calibration" aria-label="Calibrazione del Reviewer" data-testid="tester-reviewer-calibration">
    <h3>Calibrazione del Reviewer</h3>
    <button type="button" data-testid="tester-reviewer-calibration-reload" onClick={() => setRevision((value) => value + 1)}>Aggiorna la calibrazione del Reviewer</button>
    {!view && <p role="status">{failed ? 'Calibrazione del Reviewer non disponibile. Riprova con Aggiorna.' : 'Caricamento della calibrazione…'}</p>}
    {view && <>
      <p>Reviewer sperimentale: la verifica indipendente è incompleta. Le misure descrivono solo i casi controllati da persone.</p>
      <HumanCoverage counts={view.current.humanCasesByDomain} />
      <details>
        <summary>Come leggere l’accordo e i limiti del campione</summary>
        <p>{view.evaluability.text} La regola vale anche per ogni singolo gruppo.</p>
        <p>Il QWK misura l’accordo con le persone e dà più peso alle differenze grandi. L’indulgenza è positiva se il Reviewer assegna in media voti più alti.</p>
        <p>{view.openingReference.text}</p>
      </details>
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
      {view.results.length > 0 && <ol aria-label="Risultati della calibrazione, dal più recente">
        {view.results.map((result) => <Result key={result.verificationId} result={result} />)}
      </ol>}
      {view.results.length >= view.historyLimit && <p>Sono mostrati i {view.historyLimit} risultati più recenti.</p>}
    </>}
  </section>;
}
