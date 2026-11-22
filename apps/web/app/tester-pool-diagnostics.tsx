'use client';

import { useEffect, useState } from 'react';
import type { PoolItemDiagnostic, PoolSignalView, ProjectSnapshot, TesterPoolDiagnosticsView } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';

const reasonText = { revision_changed: 'cambio di revisione del target', contested: 'contestazione del voto', manual: 'ritiro a mano', source_archived: 'fonte archiviata' } as const;
const bandText = { easy: 'facile', intermediate: 'intermedia', hard: 'difficile' } as const;

/** Rounding is presentation only: the API carries the exact values. */
const percent = (value: number | null) => value === null ? 'nessuna evidenza' : `${Math.round(value * 100)}%`;
const points = (value: number) => `${value > 0 ? '+' : value < 0 ? '−' : '±'}${Math.abs(Math.round(value))} punti`;
const keyText = (entry: { targetId: string; targetRevision: string; level: number; band: PoolItemDiagnostic['band'] }) =>
  `target ${entry.targetId}, revisione ${entry.targetRevision}, livello ${entry.level}, fascia ${entry.band === null ? 'sconosciuta' : bandText[entry.band]}`;

/** The reading in words, with the thresholds it was compared with: a figure and its sample are always together, and nothing in it is a decision. */
function signalText(signal: PoolSignalView, thresholds: TesterPoolDiagnosticsView['thresholds']): string[] {
  const gap = signal.passRateGap;
  return [
    gap.status === 'insufficient_evidence' ? `Tasso di superamento non confrontato: ${signal.evidences} ${signal.evidences === 1 ? 'evidenza' : 'evidenze'} su almeno ${thresholds.minEvidence}.`
      : gap.status === 'no_peer_evidence' ? 'Tasso di superamento non confrontato: i pari non hanno evidenze.'
      : gap.status === 'flagged' ? `Segnalazione: scarto di ${points(gap.gapPoints!)} dai pari, soglia ${thresholds.minGapPoints} punti.`
      : `Nessuna segnalazione sul tasso: scarto di ${points(gap.gapPoints!)} dai pari, soglia ${thresholds.minGapPoints} punti.`,
    signal.requestedOpenings.status === 'flagged' ? `Segnalazione: ${signal.requestedOpenings.count} aperture su richiesta successive a errori, soglia ${thresholds.minRequestedOpenings}.`
      : `Aperture su richiesta successive a errori: ${signal.requestedOpenings.count} su almeno ${thresholds.minRequestedOpenings}.`,
  ];
}

function Clarifications({ item }: { item: PoolItemDiagnostic }) {
  if (item.clarifications.count === 0) return <>nessuno</>;
  return <>{item.clarifications.count}: <ul>{item.clarifications.entries.map((entry) => <li key={`${entry.exerciseId}:${entry.round}`}>{entry.question}</li>)}</ul></>;
}

/**
 * `revision` counts the events that can change the reading (`affectsPoolDiagnostics`): the panel loads again for those and for no other. The pool as the tester reads it: every active
 * item with its sample, its rate and its peers' (declared not calibrated thresholds, never a retirement), retired items with reason, lineage and the evidences that remain,
 * the questions asked about each item, and the replacements that failed. Opening it starts nothing.
 */
export function TesterPoolDiagnostics({ snapshot, client, revision }: { snapshot: ProjectSnapshot; client: MentatClient; revision: number }) {
  const [view, setView] = useState<TesterPoolDiagnosticsView | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    setFailed(false);
    client.getTesterPoolDiagnostics(snapshot.projectId).then((loaded) => { if (current) setView(loaded); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, snapshot.projectId, revision]);
  if (failed) return <p role="status">Diagnostica del pool non disponibile per {snapshot.topic}.</p>;
  if (!view || (view.items.length === 0 && view.failedReplacements.length === 0)) return null;
  const { thresholds } = view;
  const active = view.items.filter((item) => item.status === 'active');
  const retired = view.items.filter((item) => item.status === 'retired');
  return <section aria-label={`Diagnostica del pool del progetto ${snapshot.topic}`} data-testid={`tester-pool-diagnostics-${snapshot.projectId}`}>
    <h4>Diagnostica del pool: {snapshot.topic}</h4>
    <p data-testid="pool-thresholds">
      Soglie iniziali, non calibrate: almeno {thresholds.minEvidence} evidenze dell’esercizio e scarto di almeno {thresholds.minGapPoints} punti percentuali nel tasso di superamento rispetto agli altri esercizi attivi della stessa
      combinazione di target, revisione, livello e fascia (solo evidenze valide e non contestate), oppure almeno {thresholds.minRequestedOpenings} aperture su richiesta successive a errori. Una segnalazione non ritira l’esercizio e non cambia la scelta.
    </p>
    {active.length > 0 && <table aria-label="Esercizi attivi del pool">
      <thead><tr><th>Esercizio</th><th>Evidenze</th><th>Tasso dell’esercizio</th><th>Pari</th><th>Lettura</th><th>Chiarimenti</th></tr></thead>
      <tbody>{active.map((item) => <tr key={item.itemId} data-testid={`pool-active-${item.itemId}`} data-flagged={item.signal?.flagged ? 'true' : 'false'}>
        <td><code>{item.itemId}</code>, {keyText(item)}{item.replacesItemId && <> — sostituisce <code>{item.replacesItemId}</code></>}</td>
        <td data-testid={`pool-evidences-${item.itemId}`}>{item.signal?.evidences ?? 0}</td>
        <td data-testid={`pool-rate-${item.itemId}`}>{percent(item.signal?.passRate ?? null)}</td>
        <td data-testid={`pool-peers-${item.itemId}`}>{item.signal ? <>{item.signal.peers.items} pari, {item.signal.peers.evidences} evidenze, tasso {percent(item.signal.peers.passRate)}</> : '—'}</td>
        <td data-testid={`pool-reading-${item.itemId}`}>{item.signal ? signalText(item.signal, thresholds).map((line) => <span key={line} style={{ display: 'block' }}>{line}</span>) : '—'}</td>
        <td data-testid={`pool-clarifications-${item.itemId}`}><Clarifications item={item} /></td>
      </tr>)}</tbody>
    </table>}
    {retired.length > 0 && <ul aria-label="Esercizi ritirati">
      {retired.map((item) => <li key={item.itemId} data-testid={`pool-retired-${item.itemId}`}>
        <code>{item.itemId}</code>, {keyText(item)} — ritirato per sempre ({reasonText[item.retirement!.reason]}{item.retirement!.newRevision ? `, nuova revisione ${item.retirement!.newRevision}` : ''}){item.retirement!.note ? `: ${item.retirement!.note}` : ''}.
        {' '}{item.activeEvidenceIds.length} {item.activeEvidenceIds.length === 1 ? 'evidenza attiva resta' : 'evidenze attive restano'}.
        {item.replacesItemId && <> Sostituisce <code>{item.replacesItemId}</code>.</>}
        {item.replacedByItemId ? <> Sostituito da <code>{item.replacedByItemId}</code>.</> : null}
        {' '}Chiarimenti: <Clarifications item={item} />
      </li>)}
    </ul>}
    {view.failedReplacements.length > 0 && <ul aria-label="Sostituzioni non riuscite">
      {view.failedReplacements.map((entry) => <li key={entry.workId} data-testid={`pool-failed-${entry.workId}`}>
        Sostituzione non riuscita di <code>{entry.replacesItemId}</code>, {keyText(entry)}: {entry.failure ?? 'motivo non registrato'}. {entry.retried ? 'È già stata ritentata.' : 'Non ritenta da sola: «Riprova generazione» è un comando esplicito.'}
      </li>)}
    </ul>}
  </section>;
}
