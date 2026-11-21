'use client';

import { useEffect, useState } from 'react';
import type { PersonalProgressReading } from '@mentat/db';

const measureNames: Record<string, string> = {
  learned_targets: 'Target appresi per la prima volta',
  learned_concepts: 'Concetti appresi per la prima volta',
  reconfirmations: 'Riconferme su revisioni nuove',
  observed_recall: 'Ricordo osservato',
};
const masteryWords = { mastered: 'padroneggiato', to_reconfirm: 'da riconfermare', learning: 'in corso', unseen: 'non iniziato' } as const;
const day = (iso: string) => new Date(iso).toLocaleDateString('it-IT', { timeZone: 'UTC' });
/** The parts of a measure in words: first-time learning along the path apart from knowledge already demonstrated (pretest or test-out). */
const breakdownWords: Record<string, (breakdown: Readonly<Record<string, number>>) => string> = {
  learned_targets: (breakdown) => `Di cui ${breakdown.path} nel percorso e ${breakdown.demonstrated} già dimostrati (pretest o test-out); in totale ${breakdown.total} alla fine del periodo.`,
  learned_concepts: (breakdown) => `In totale ${breakdown.total} alla fine del periodo.`,
  observed_recall: (breakdown) => `Richiami non riusciti: ${breakdown.failed}. Target non ancora appresi con un richiamo, fuori dal conteggio: ${breakdown.notLearned}.`,
};

type RetentionWindow = PersonalProgressReading['retention']['windows'][number];
const phrase = (text: string) => text.replace(/\.$/, '').toLowerCase();
const delayList = (values: readonly number[]) => values.length === 0 ? 'nessuno' : `${values.map((value) => value.toLocaleString('it-IT', { maximumFractionDigits: 2 })).join('; ')} giorni`;
const excludedWords = ({ excluded }: RetentionWindow) => `${excluded.differentRevision} su una revisione diversa, ${excluded.ineligible} non idonee (non misurano il ricordo o dopo un chiarimento), ${excluded.notActive} contestate o invalidate`;
/** A retention window in words: counts, share and real delays, or «non valutabile» without recalls, never zero and never passed. */
function retentionWords(window: RetentionWindow): string {
  const result = window.status === 'assessable'
    ? `riusciti ${window.successes} e non riusciti ${window.failures} su ${window.denominator.value} (${phrase(window.denominator.description)}), quota ${Math.round(window.rate * 100)}%. Ritardi effettivi: ${delayList(window.observedDelaysDays)}.`
    : `non valutabile, né zero né superata: nel periodo non c’è alcun richiamo idoneo con un ritardo fra ${window.minDays} e ${window.maxDays} giorni.`;
  return `Ritenzione a circa ${window.days} giorni (ritardo fra ${window.minDays} e ${window.maxDays} giorni): ${result}`
    + ` Target osservati da meno di ${window.minDays} giorni, non ancora osservabili: ${window.notYetObservable}.`
    + ` Fuori dal conteggio a questo ritardo: ${excludedWords(window)}.`
    + ` Numerosità: ${window.sampleSize}. Definizione ${window.version}, introdotta il ${day(window.introducedAt)}: ${window.definition}`
    + (window.period.neverCollectedBefore ? ` Prima del ${day(window.period.measurableFrom)} questi dati non venivano raccolti.` : '');
}

/**
 * The learner's first personal reading (I03): history, current mastery, observed recall, retention at about 7 and 30 days (I07) and the FSRS
 * estimate apart, every quantity with its denominator in words. `version` is the snapshot sequence: a new evidence or a contest refreshes the
 * snapshot and so the reading. The two presentations are the cheap prototype the author picks from on real data; they show the same measures.
 */
export function ProgressReadingPanel({ projectId, topic, version }: { projectId: string; topic: string; version: number }) {
  const [reading, setReading] = useState<PersonalProgressReading | null>(null);
  const [failed, setFailed] = useState(false);
  const [presentation, setPresentation] = useState<'words' | 'table'>('words');
  useEffect(() => {
    let current = true;
    void fetch(`/api/projects/${projectId}/progress-reading`, { credentials: 'same-origin' })
      .then(async (response) => { if (!response.ok) throw new Error(String(response.status)); return await response.json() as PersonalProgressReading; })
      .then((value) => { if (current) { setReading(value); setFailed(false); } }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [projectId, version]);

  return (
    <section aria-label={`Lettura personale per ${topic}`} data-testid={`progress-reading-${projectId}`}>
      <h3>Lettura personale</h3>
      {failed && <p role="alert">La lettura personale non è disponibile ora.</p>}
      {!reading && !failed && <p>Lettura personale in caricamento.</p>}
      {reading && (
        <>
          <p>Periodo: dal {day(reading.period.from)} al {day(reading.period.to)}. {reading.realSample ? '' : 'Account di prova: questi dati non entrano nel campione reale.'}</p>
          <fieldset>
            <legend>Presentazione</legend>
            <label><input type="radio" name={`presentation-${projectId}`} checked={presentation === 'words'} onChange={() => setPresentation('words')} /> In parole</label>
            <label><input type="radio" name={`presentation-${projectId}`} checked={presentation === 'table'} onChange={() => setPresentation('table')} /> In tabella</label>
          </fieldset>
          {presentation === 'words' ? (
            <ul aria-label="Misure">
              {reading.measures.map((measure) => (
                <li key={measure.id} data-testid={`measure-${measure.id}`}>
                  {measureNames[measure.id] ?? measure.id}: {measure.value} su {measure.denominator.value} ({measure.denominator.description.replace(/\.$/, '').toLowerCase()}).
                  {measure.breakdown && breakdownWords[measure.id] && ` ${breakdownWords[measure.id]!(measure.breakdown)}`}
                  {' '}Casi non misurati: {measure.unmeasured.count} ({measure.unmeasured.description.replace(/\.$/, '').toLowerCase()}).
                  {' '}Numerosità: {measure.sampleSize}. Definizione {measure.version}, introdotta il {day(measure.introducedAt)}: {measure.definition}
                  {measure.period.neverCollectedBefore && ` Prima del ${day(measure.period.measurableFrom)} questi dati non venivano raccolti.`}
                </li>
              ))}
            </ul>
          ) : (
            <table aria-label="Misure">
              <thead><tr><th scope="col">Misura</th><th scope="col">Valore</th><th scope="col">Denominatore</th><th scope="col">Non misurati</th><th scope="col">Numerosità</th><th scope="col">Versione</th><th scope="col">Nel percorso</th><th scope="col">Già dimostrati</th></tr></thead>
              <tbody>
                {reading.measures.map((measure) => (
                  <tr key={measure.id}>
                    <th scope="row">{measureNames[measure.id] ?? measure.id}</th><td>{measure.value}</td><td>{measure.denominator.value}</td>
                    <td>{measure.unmeasured.count}</td><td>{measure.sampleSize}</td><td>{measure.version}</td>
                    <td>{measure.id === 'learned_targets' ? measure.breakdown?.path : '—'}</td><td>{measure.id === 'learned_targets' ? measure.breakdown?.demonstrated : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h4>Padronanza corrente</h4>
          <ul aria-label="Padronanza corrente">
            {reading.currentMastery.map((target) => <li key={target.targetId}>Target {target.targetId}, revisione {target.revision}: {masteryWords[target.state]}.</li>)}
          </ul>
          <h4>Ricordo osservato</h4>
          <ul aria-label="Ricordo osservato per concetto">
            {reading.observedRecall.byConcept.map((concept) => (
              <li key={concept.conceptId}>
                Concetto {concept.conceptId}: {concept.verifiedTargets.length} target verificati su {concept.learnedTargets} appresi{concept.partial ? ' (copertura parziale)' : ''}.
                {concept.verifiedTargets.map((target) => ` ${target.targetId}: ${target.success ? 'ricordato' : 'non ricordato'} il ${day(target.at)}.`).join('')}
              </li>
            ))}
          </ul>
          {reading.observedRecall.notLearned.length > 0 && (
            <p>Richiami su target non ancora appresi, fuori dal conteggio:{reading.observedRecall.notLearned.map((target) => ` ${target.targetId} ${target.success ? 'ricordato' : 'non ricordato'} il ${day(target.at)}.`).join('')}</p>
          )}
          <h4>Ritenzione</h4>
          {presentation === 'words' ? (
            <ul aria-label="Ritenzione">
              {reading.retention.windows.map((window) => <li key={window.id} data-testid={`retention-${window.days}`}>{retentionWords(window)}</li>)}
            </ul>
          ) : (
            <table aria-label="Ritenzione">
              <thead><tr><th scope="col">Finestra</th><th scope="col">Esito</th><th scope="col">Riusciti</th><th scope="col">Non riusciti</th><th scope="col">Quota</th><th scope="col">Denominatore</th><th scope="col">Numerosità</th><th scope="col">Ritardi effettivi</th><th scope="col">Non ancora osservabili</th><th scope="col">Fuori dal conteggio</th><th scope="col">Versione</th></tr></thead>
              <tbody>
                {reading.retention.windows.map((window) => (
                  <tr key={window.id}>
                    <th scope="row">Circa {window.days} giorni ({window.minDays}–{window.maxDays})</th>
                    <td>{window.status === 'assessable' ? 'valutabile' : 'non valutabile'}</td>
                    <td>{window.successes ?? '—'}</td><td>{window.failures ?? '—'}</td><td>{window.status === 'assessable' ? `${Math.round(window.rate * 100)}%` : '—'}</td>
                    <td>{window.denominator.value}</td><td>{window.sampleSize}</td><td>{delayList(window.observedDelaysDays)}</td><td>{window.notYetObservable}</td>
                    <td>{excludedWords(window)}</td><td>{window.version}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p data-testid="retention-outside">Richiami fuori da entrambe le finestre, riportati a parte: {reading.retention.outsideWindows.observedDelaysDays.length} (ritardi: {delayList(reading.retention.outsideWindows.observedDelaysDays)}).</p>
          <h4>Stima FSRS</h4>
          <p>È una stima del modello di memoria, non un ricordo osservato.</p>
          <ul aria-label="Stima FSRS">
            {reading.fsrs.length === 0 && <li>Nessuna stima: memoria sconosciuta.</li>}
            {reading.fsrs.map((memory) => <li key={`${memory.targetId}-${memory.targetRevision}`}>Target {memory.targetId}, revisione {memory.targetRevision}: {memory.dueAt ? `prossimo ripasso stimato il ${day(memory.dueAt)}` : 'memoria sconosciuta'}.</li>)}
          </ul>
        </>
      )}
    </section>
  );
}
