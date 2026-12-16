'use client';

import { useEffect, useState } from 'react';
import type { ProjectSnapshot, TesterEloAdministration, TesterEloCalibrationView, TesterEloTarget, TesterEloView } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';

const statusText: Record<TesterEloTarget['status'], string> = { initial_estimate: 'stima iniziale (prior)', poorly_observed: 'scarsamente osservata', observed: 'osservata' };
const stateText: Record<TesterEloAdministration['state'], string> = { pending: 'in attesa dell’esito', applied: 'applicato', skipped: 'non applicato', recalculated: 'ricalcolato' };
const reasonText: Record<string, string> = {
  evidence_excluded: 'prova esclusa dalle stime', pretest: 'prova del pretest, che non aggiorna l’Elo', contested: 'voto contestato', invalidated: 'prova invalidata', duplicate: 'prova già applicata', technical_failure: 'guasto tecnico',
  empty: 'risposta vuota', off_topic: 'fuori tema', after_clarification: 'dopo un chiarimento', revision_mismatch: 'revisione del target cambiata', prediction_mismatch: 'previsione non corrispondente',
};
/** Rounding is presentation only: the API carries the exact values. */
const rating = (value: number) => value.toFixed(1);
const signed = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value).toFixed(1)}`;
const percent = (value: number) => `${Math.round(value * 100)}%`;

const reviewerText = (version: string | null) => version === null ? 'nessun Reviewer' : `Reviewer ${version}`;
/** The convention of the engine in words: the lower end belongs to the range, the upper one to the next, except the last range that reaches 100%. */
const rangeText = ([from, to]: [number, number]) => to >= 1 ? `da ${percent(from)} (incluso) a ${percent(to)} (incluso)` : `da ${percent(from)} (incluso) a meno di ${percent(to)}`;

const rangeStatusText: Record<TesterEloCalibrationView['buckets'][number]['status'], string> = { empty: 'nessun caso', insufficient: 'campione insufficiente', sufficient: 'campione sufficiente' };

/**
 * `revision` counts the events that can change the reading (`affectsTesterElo`): the panel loads again for those and for no other.
 * Saved predictions against the pass rates observed, per probability range, level, domain, policy version and Reviewer configuration. Sizes and states are written out; nothing is
 * judged: a thin or empty sample is declared as such, and a miss is a figure.
 */
export function TesterEloCalibration({ snapshot, client, revision }: { snapshot: ProjectSnapshot; client: MentatClient; revision: number }) {
  const [view, setView] = useState<TesterEloCalibrationView | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    setFailed(false);
    client.getTesterEloCalibration(snapshot.projectId).then((loaded) => { if (current) setView(loaded); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, snapshot.projectId, revision]);
  if (failed) return <p role="status">Confronto delle previsioni Elo non disponibile per {snapshot.topic}.</p>;
  if (!view) return null;
  const { excluded } = view;
  return <section aria-label={`Previsioni Elo e risultati osservati del progetto ${snapshot.topic}`} data-testid={`tester-elo-calibration-${snapshot.projectId}`}>
    <h4>Previsioni e risultati osservati: {snapshot.topic}</h4>
    <p>Confronto fra la previsione salvata prima della risposta e la frequenza di superamento osservata. Un intervallo con meno di {view.minSample} casi misurati è dichiarato insufficiente (soglia iniziale, non calibrata); un errore singolo non dice nulla sul modello e un rating che cresce non prova che l’esercizio funzioni.</p>
    {view.mixedPolicyVersions ? <p role="status" data-testid="tester-elo-calibration-mixed">Sono presenti più versioni della politica: i gruppi non sono confrontabili fra loro.</p> : null}
    {view.mixedReviewerVersions ? <p role="status" data-testid="tester-elo-calibration-mixed-reviewer">Le valutazioni sono state fatte con più configurazioni del Reviewer: i gruppi non sono confrontabili fra loro.</p> : null}
    <p data-testid="tester-elo-calibration-excluded">Esclusi dal campione, e non contati come fallimenti: prove non valide {excluded.invalid}, aggiornamenti mancanti {excluded.missingUpdate}, casi non misurabili {excluded.unmeasurable}.</p>
    {view.groups.length === 0 ? <p data-testid="tester-elo-calibration-empty">Nessun caso da confrontare al momento.</p> : view.groups.map((group) => {
      const buckets = view.buckets.filter((bucket) => bucket.level === group.level && bucket.domain === group.domain && bucket.policyVersion === group.policyVersion && bucket.reviewerVersion === group.reviewerVersion);
      return <table key={`${group.domain}:${group.level}:${group.policyVersion}:${group.reviewerVersion ?? ''}`} aria-label={`Livello ${group.level}, dominio ${group.domain}, politica ${group.policyVersion}, ${reviewerText(group.reviewerVersion)}`} data-testid={`tester-elo-calibration-group-${group.level}-${group.policyVersion}`}>
        <caption>Livello {group.level}, dominio {group.domain}, politica <code>{group.policyVersion}</code>, {group.reviewerVersion === null ? 'nessun Reviewer' : <>Reviewer <code>{group.reviewerVersion}</code></>}: {group.measured} {group.measured === 1 ? 'caso misurato' : 'casi misurati'}</caption>
        <thead><tr><th>Intervallo di probabilità</th><th>Previsione media</th><th>Frequenza osservata</th><th>Numerosità</th><th>Stato</th></tr></thead>
        <tbody>{buckets.map((bucket) => <tr key={bucket.range[0]} data-testid={`tester-elo-calibration-bucket-${group.level}-${bucket.range[0]}`}>
          <td>{rangeText(bucket.range)}</td>
          <td>{bucket.prediction === null ? '—' : percent(bucket.prediction)}</td>
          <td>{bucket.observedRate === null ? '—' : percent(bucket.observedRate)}</td>
          <td>{bucket.sampleSize}</td>
          <td>{rangeStatusText[bucket.status]}</td>
        </tr>)}</tbody>
      </table>;
    })}
  </section>;
}

/** Elo of a project as the tester reads it: the rating of each target and level, and each update rebuilt from its administration. */
export function TesterElo({ snapshot, client, revision }: { snapshot: ProjectSnapshot; client: MentatClient; revision: number }) {
  const [view, setView] = useState<TesterEloView | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    setFailed(false);
    client.getTesterElo(snapshot.projectId).then((loaded) => { if (current) setView(loaded); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, snapshot.projectId, revision]);
  if (failed) return <p role="status">Elo non disponibile per {snapshot.topic}.</p>;
  if (!view) return null;
  return <section aria-label={`Elo del progetto ${snapshot.topic}`} data-testid={`tester-elo-${snapshot.projectId}`}>
    <h4>Elo: {snapshot.topic}</h4>
    <p>Politica <code>{view.policyVersion}</code>, prior {view.parameters.prior}, K del learner {view.parameters.learnerK}, K dell’item {view.parameters.itemK}. Le fasce degli item sono stime iniziali non calibrate; sotto {view.poorlyObservedBelow} osservazioni un rating è scarsamente osservato.</p>
    <table aria-label="Rating per target e livello">
      <thead><tr><th>Target</th><th>Livello</th><th>Rating</th><th>Osservazioni</th><th>Stato</th></tr></thead>
      <tbody>{view.targets.map((target) => <tr key={`${target.targetId}:${target.targetRevision}:${target.level}`} data-testid={`tester-elo-target-${target.targetId}-${target.level}`}>
        <td>{target.targetId} (rev. {target.targetRevision})</td><td>{target.level}</td><td>{rating(target.rating)}</td><td>{target.observations}</td><td>{statusText[target.status]}</td>
      </tr>)}</tbody>
    </table>
    <table aria-label="Aggiornamenti per somministrazione">
      <thead><tr><th>Esercizio</th><th>Previsione originale</th><th>Previsione usata</th><th>Voto</th><th>Punteggio Elo</th><th>Rating prima → dopo</th><th>Delta</th><th>Stato</th></tr></thead>
      <tbody>{view.administrations.map((row) => <tr key={row.exerciseId} data-testid={`tester-elo-administration-${row.exerciseId}`}>
        <td><code>{row.exerciseId}</code> — {row.targetId}, livello {row.level}, fascia {row.difficultyBand} (stima iniziale {row.itemDifficulty.estimate}, non calibrata)</td>
        <td>{percent(row.originalPrediction)}</td>
        <td>{row.predictionUsedForUpdate === null ? 'uguale all’originale' : percent(row.predictionUsedForUpdate)}</td>
        <td>{row.grade ?? '—'}</td>
        <td>{row.eloScore ?? '—'}</td>
        <td>{row.ratingBefore === undefined ? '—' : `${rating(row.ratingBefore)} → ${rating(row.ratingAfter!)}`}</td>
        <td>{row.delta === undefined ? '—' : signed(row.delta)}</td>
        <td>{stateText[row.state]}{row.reason ? ` — ${reasonText[row.reason] ?? row.reason}` : ''}{row.excludedBecause ? ` (${reasonText[row.excludedBecause] ?? row.excludedBecause})` : ''}{row.recalculationId ? <> — ricalcolo <code>{row.recalculationId}</code></> : null}
          {row.original ? <> — prima: {row.original.state === 'applied' ? signed(row.original.delta) : 'non applicato'}</> : null}</td>
      </tr>)}</tbody>
    </table>
  </section>;
}
