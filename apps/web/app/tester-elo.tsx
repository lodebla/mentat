'use client';

import { useEffect, useState } from 'react';
import type { ProjectSnapshot, TesterEloAdministration, TesterEloTarget, TesterEloView } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';

const statusText: Record<TesterEloTarget['status'], string> = { initial_estimate: 'stima iniziale (prior)', poorly_observed: 'scarsamente osservata', observed: 'osservata' };
const stateText: Record<TesterEloAdministration['state'], string> = { pending: 'in attesa dell’esito', applied: 'applicato', skipped: 'non applicato', recalculated: 'ricalcolato' };
const reasonText: Record<string, string> = {
  evidence_excluded: 'prova esclusa dalle stime', contested: 'voto contestato', invalidated: 'prova invalidata', duplicate: 'prova già applicata', technical_failure: 'guasto tecnico',
  empty: 'risposta vuota', off_topic: 'fuori tema', after_clarification: 'dopo un chiarimento', revision_mismatch: 'revisione del target cambiata', prediction_mismatch: 'previsione non corrispondente',
};
/** Rounding is presentation only: the API carries the exact values. */
const rating = (value: number) => value.toFixed(1);
const signed = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(value).toFixed(1)}`;
const percent = (value: number) => `${Math.round(value * 100)}%`;

/** Elo of a project as the tester reads it: the rating of each target and level, and each update rebuilt from its administration. */
export function TesterElo({ snapshot, client }: { snapshot: ProjectSnapshot; client: MentatClient }) {
  const [view, setView] = useState<TesterEloView | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    setFailed(false);
    client.getTesterElo(snapshot.projectId).then((loaded) => { if (current) setView(loaded); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, snapshot.projectId, snapshot.asOfSeq]);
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
