'use client';

import { useCallback, useEffect, useState } from 'react';
import type { ProjectSnapshot, TesterMemoryView } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';

const reasonText: Record<string, string> = { due: 'memoria da ripassare secondo FSRS', needs_verification: 'target da verificare' };
const reviewStatusText: Record<string, string> = { proposed: 'proposta', started: 'avviata', completed: 'completata' };
const statusText: Record<string, string> = { scheduled: 'con una scheda FSRS', unknown: 'sconosciuta, nessuna osservazione' };
const perceivedText: Record<string, string> = { easy: 'facile', effortful: 'impegnativo', very_hard: 'molto difficile', cannot_say: 'non so dire' };
const exclusionText: Record<string, string> = {
  invalid_evidence: 'risposte con un’evidenza non più valida, che FSRS non conta',
  after_clarification: 'risposte date dopo un chiarimento del Tutor, che FSRS non conta',
  not_measured: 'risposte senza misura del ricordo, che FSRS non conta',
  uncounted_answer_between: 'risposte il cui richiamo successivo viene dopo una risposta che FSRS non conta (per esempio dopo un chiarimento)',
  no_next_recall: 'risposte senza ancora un richiamo successivo',
  revision_changed: 'risposte il cui richiamo successivo è su un’altra revisione del target',
  no_comparable_interval: 'risposte con un intervallo oltre le fasce confrontate',
};

const time = (value: string | null) => value === null ? 'nessuna' : new Date(value).toLocaleString('it-IT');
const number = (value: number | null) => value === null ? 'nessun valore' : value.toLocaleString('it-IT', { maximumFractionDigits: 2 });
const rate = (group: { n: number; recalled: number }) => group.n === 0 ? 'nessuna risposta' : `${group.recalled} ricordate su ${group.n}`;

/**
 * I19: memory and review plan of the project as its owner reads them in the tester view. FSRS state and due date of the memory, and the day the plan
 * proposes, are separate columns with separate labels; three difficulties from three sources; the recall of fast and easy answers against the others,
 * interval by interval, with groups, sizes and exclusions in words. Nothing is read until the tester asks for it («Mostra»): the reading goes through
 * the project's whole history.
 */
export function TesterMemory({ snapshot, client }: { snapshot: ProjectSnapshot; client: MentatClient }) {
  const [view, setView] = useState<TesterMemoryView | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const reload = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    if (revision === 0) return;
    let current = true;
    setFailed(false);
    client.getTesterMemory(snapshot.projectId).then((loaded) => { if (current) setView(loaded); }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, snapshot.projectId, revision]);
  if (failed) {
    return <section aria-label={`Memoria e piano di review del progetto ${snapshot.topic}`} data-testid={`tester-memory-${snapshot.projectId}`}>
      <p role="status">Memoria e piano di review non disponibili per {snapshot.topic}.</p>
      <button type="button" onClick={reload} data-testid={`tester-memory-reload-${snapshot.projectId}`}>Riprova a leggere memoria e piano di review</button>
    </section>;
  }
  const label = `Memoria e piano di review del progetto ${snapshot.topic}`;
  if (!view) {
    return <section aria-label={label} data-testid={`tester-memory-${snapshot.projectId}`}>
      <h4>Memoria e piano di review: {snapshot.topic}</h4>
      <button type="button" onClick={reload} disabled={revision > 0} data-testid={`tester-memory-open-${snapshot.projectId}`}>Mostra memoria e piano di review</button>
    </section>;
  }
  const { labels, easyComparison: comparison } = view;
  return <section aria-label={label} data-testid={`tester-memory-${snapshot.projectId}`}>
    <h4>Memoria e piano di review: {snapshot.topic}</h4>
    <p>La memoria viene da FSRS (stato, scadenza, istantanee); il piano di review sceglie il giorno in cui proporre un target entro la durata disponibile.
      Il giorno del piano non è la scadenza della memoria e una ripianificazione non la sposta. Gli elenchi mostrano le voci più recenti, al massimo {view.listLimit}.</p>
    <button type="button" onClick={reload} data-testid={`tester-memory-reload-${snapshot.projectId}`}>Aggiorna memoria e piano di review</button>
    <table aria-label="Memoria e piano per target" data-testid={`tester-memory-targets-${snapshot.projectId}`}>
      <thead><tr><th>Target</th><th>{labels.fsrsStatus}</th><th>{labels.fsrsDueAt}</th><th>Stabilità (giorni)</th><th>{labels.memoryFsrsDifficulty}</th><th>{labels.plannedFor}</th><th>Motivo del piano</th><th>Istantanee</th></tr></thead>
      <tbody>{view.targets.map((target) => <tr key={`${target.targetId}-${target.targetRevision}`} data-testid={`tester-memory-target-${target.targetId}`}>
        <td>{target.targetId} (revisione {target.targetRevision})</td>
        <td>{statusText[target.fsrs.status] ?? target.fsrs.status}</td>
        <td>{time(target.fsrs.dueAt)}</td>
        <td>{number(target.fsrs.stability)}</td>
        <td>{number(target.fsrs.difficulty)}</td>
        <td>{target.plan ? `${target.plan.planDay} (piano versione ${target.plan.planVersion}, review ${reviewStatusText[target.plan.reviewStatus]})` : 'non proposto dal piano'}</td>
        <td>{target.plan ? reasonText[target.plan.reason] : '—'}</td>
        <td>{target.snapshots.length === 0 ? 'nessuna' : <ol>{target.snapshots.map((entry) => <li key={entry.eventId}>
          evento {entry.eventSeq}: {statusText[String(entry.memory.status)] ?? String(entry.memory.status)}, {labels.fsrsDueAt.toLowerCase()} {time(typeof entry.memory.dueAt === 'string' ? entry.memory.dueAt : null)}
        </li>)}</ol>}{target.snapshotsTruncated ? ' (solo le più recenti)' : null}</td>
      </tr>)}</tbody>
    </table>
    <table aria-label="Tre difficoltà per risposta">
      <thead><tr><th>Risposta</th><th>Target</th><th>Tempo di risposta</th><th>{labels.exerciseEloDifficulty}</th><th>{labels.memoryFsrsDifficulty}</th><th>{labels.perceivedDifficulty}</th></tr></thead>
      <tbody>{view.administrations.map((entry) => <tr key={entry.exerciseId}>
        <td>{time(entry.answeredAt)}</td>
        <td>{entry.targetId} (revisione {entry.targetRevision})</td>
        <td>{number(entry.responseSeconds)} s</td>
        <td>{number(entry.difficulties.exerciseElo)}</td>
        <td>{number(entry.difficulties.memoryFsrs)}</td>
        <td>{entry.difficulties.perceived === null ? 'non dichiarata' : perceivedText[entry.difficulties.perceived] ?? entry.difficulties.perceived}</td>
      </tr>)}</tbody>
    </table>
    {view.administrationsTruncated ? <p>Risposte più vecchie non elencate.</p> : null}
    <h5>Ricordo successivo delle risposte veloci e dichiarate facili</h5>
    <p>Dati descrittivi per una decisione futura su <code>Easy</code>: non cambiano valutazioni né scadenze. Si legge solo il ricordo; la calibrazione del Reviewer è un’altra lettura.</p>
    <dl>
      <dt>Veloci e dichiarate facili</dt><dd data-testid={`tester-memory-fast-easy-${snapshot.projectId}`}>{comparison.definition.fastEasy}</dd>
      <dt>Altre</dt><dd>{comparison.definition.others}</dd>
      <dt>Intervalli confrontabili</dt><dd>{comparison.definition.comparableInterval}</dd>
    </dl>
    {comparison.intervals.length === 0 ? <p>Nessuna risposta con un richiamo successivo confrontabile.</p> : <table aria-label="Ricordo per livello e intervallo">
      <thead><tr><th>Livello</th><th>Policy FSRS</th><th>Intervallo (giorni)</th><th>Veloci e facili</th><th>Altre</th><th>Confrontabile</th><th>Differenza</th></tr></thead>
      <tbody>{comparison.intervals.map((interval) => <tr key={`${interval.level}-${interval.policyVersion ?? ''}-${interval.days.join('-')}`}>
        <td>{interval.level}</td>
        <td>{interval.policyVersion ?? 'non registrata'}</td>
        <td>da {interval.days[0]} a meno di {interval.days[1]}</td>
        <td>{rate(interval.fastEasy)}</td>
        <td>{rate(interval.others)}</td>
        <td>{interval.comparable ? 'sì' : 'no, manca un gruppo'}</td>
        <td>{interval.difference === null ? 'nessuna differenza calcolata' : `${number(interval.difference * 100)} punti percentuali`}
          {interval.smallSample ? ` — campione piccolo (meno di ${comparison.minSample} risposte in un gruppo): differenza non affidabile, nessuna conclusione` : ''}</td>
      </tr>)}</tbody>
    </table>}
    <p>Esclusi, mai contati come ricordi o dimenticanze:</p>
    <ul>{Object.entries(comparison.excludedCounts).map(([reason, count]) => <li key={reason}>{exclusionText[reason]}: {count}</li>)}</ul>
  </section>;
}
