'use client';

import { useEffect, useState } from 'react';
import type { PersonalProgressReading } from '@mentat/db';
import { day, inProgressWords, medianWords, milestoneLines, uncountedMilestones, type UncountedMilestones, type Velocity } from './velocity-words';
import { ProgressComparisonPanel } from './progress-comparison';

const measureNames: Record<string, string> = {
  learned_targets: 'Target appresi per la prima volta',
  learned_concepts: 'Concetti appresi per la prima volta',
  reconfirmations: 'Riconferme su revisioni nuove',
  observed_recall: 'Ricordo osservato',
};
const masteryWords = { mastered: 'padroneggiato', to_reconfirm: 'da riconfermare', learning: 'in corso', unseen: 'non iniziato' } as const;
/** The parts of a measure in words: first-time learning along the path apart from knowledge already demonstrated (pretest or test-out). */
const breakdownWords: Record<string, (breakdown: Readonly<Record<string, number>>) => string> = {
  learned_targets: (breakdown) => `Di cui ${breakdown.path} nel percorso e ${breakdown.demonstrated} già dimostrati (pretest o test-out); in totale ${breakdown.total} alla fine del periodo.`,
  learned_concepts: (breakdown) => `In totale ${breakdown.total} alla fine del periodo.`,
  observed_recall: (breakdown) => `Richiami non riusciti: ${breakdown.failed}. Target non ancora appresi con un richiamo, fuori dal conteggio: ${breakdown.notLearned}.`,
};

/** Learning speed (I08): first milestones by week, then the cases completed and those still in progress, with the perimeter and what the times are. */
function VelocitySection({ velocity, presentation, uncounted }: { velocity: Velocity; presentation: 'words' | 'table'; uncounted: UncountedMilestones }) {
  const { completed, inProgress } = velocity.firstMilestone;
  return (
    <>
      <h4>Velocità di apprendimento</h4>
      <p data-testid="velocity-time-label">{velocity.timeLabel}</p>
      <p data-testid="velocity-perimeter">{velocity.perimeter.directlyComparable ? 'Confrontabile direttamente.' : 'Non confrontabile direttamente.'} {velocity.perimeter.note}</p>
      <p>Dominio: {velocity.domain}. Definizione {velocity.version}, introdotta il {day(velocity.introducedAt)}: {velocity.definition}</p>
      {presentation === 'words' ? (
        <ul aria-label="Apprendimenti per settimana">
          {velocity.weeks.map((week) => <li key={week.weekStart}>Settimana dal {day(`${week.weekStart}T00:00:00.000Z`)}: {week.learnedTargets} target e {week.learnedConcepts} concetti appresi per la prima volta.</li>)}
        </ul>
      ) : (
        <table aria-label="Apprendimenti per settimana">
          <thead><tr><th scope="col">Settimana dal</th><th scope="col">Target appresi</th><th scope="col">Concetti appresi</th></tr></thead>
          <tbody>{velocity.weeks.map((week) => <tr key={week.weekStart}><th scope="row">{day(`${week.weekStart}T00:00:00.000Z`)}</th><td>{week.learnedTargets}</td><td>{week.learnedConcepts}</td></tr>)}</tbody>
        </table>
      )}
      <p data-testid="velocity-median">{medianWords(velocity.firstMilestone)} Numerosità: {completed.sampleSize}. Già dimostrati nel pretest o nel test-out, fuori dalla mediana: {completed.demonstrated}. Prime milestone senza tentativi osservati: {completed.unmeasured.count} ({completed.unmeasured.description.replace(/\.$/, '').toLowerCase()}).</p>
      <ul aria-label="Target appresi per la prima volta">
        {milestoneLines(completed, uncounted).map((line) => <li key={line}>{line}</li>)}
      </ul>
      <ul aria-label="Target in corso">
        {inProgress.length === 0 && <li>Nessun target in corso.</li>}
        {inProgress.map((entry) => <li key={entry.targetId}>{inProgressWords(entry)}</li>)}
      </ul>
    </>
  );
}

const phrase = (text: string) => text.replace(/\.$/, '').toLowerCase();
type Reviews = NonNullable<PersonalProgressReading['reviews']>;
type ReviewMeasure = Reviews['adherence'];
const reviewMeasureNames: Record<string, string> = { review_adherence: 'Adesione alle sessioni', review_coverage: 'Copertura del bisogno reale' };
const notAssessableWords: Record<string, string> = {
  review_adherence: 'nel periodo nessuna review proposta è già osservabile',
  review_coverage: 'nel periodo nessun target è scaduto o da riconfermare',
};
/** A description inside a sentence: only its first letter lowered, so «FSRS» stays as it is. */
const clause = (text: string) => text.replace(/\.$/, '').replace(/^./, (first) => first.toLowerCase());
const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
/** Adherence or coverage in words: what was done over its own denominator, or «non valutabile» without one, never zero. */
function reviewMeasureWords(measure: ReviewMeasure): string {
  const result = measure.value === null
    ? `non valutabile, né zero né piena: ${notAssessableWords[measure.id] ?? 'denominatore vuoto'}`
    : `${Math.round(measure.value * measure.denominator.value)} su ${measure.denominator.value} (${clause(measure.denominator.description)}), quota ${Math.round(measure.value * 100)}%`;
  return `${reviewMeasureNames[measure.id] ?? measure.id}: ${result}. Casi non misurati: ${measure.unmeasured.count} (${clause(measure.unmeasured.description)}).`
    + ` Numerosità: ${measure.sampleSize}. Definizione ${measure.version}, introdotta il ${day(measure.introducedAt)}: ${measure.definition}`;
}
/** One day of the historical plan: what it proposed, what was done and what was not, never a judgement on memory. */
function planDayWords(entry: Reviews['days'][number]): string {
  const evaluating = entry.evaluatingTargetIds.length > 0 ? `, ${entry.evaluatingTargetIds.length} ancora in valutazione` : '';
  const open = entry.notYetObservableTargetIds.length > 0 ? `, ${entry.notYetObservableTargetIds.length} ancora da fare oggi (non ancora osservabili)` : '';
  return `Giorno ${day(`${entry.planDay}T00:00:00.000Z`)}, piano versione ${entry.planVersion}: ${counted(entry.proposedTargetIds.length, 'review proposta', 'review proposte')}, `
    + `${counted(entry.completedTargetIds.length, 'completata', 'completate')}, ${counted(entry.notCompletedTargetIds.length, 'non completata', 'non completate')}${evaluating}${open}.`
    + ` Proposte: ${entry.proposedTargetIds.join(', ')}; completate: ${entry.completedTargetIds.join(', ') || 'nessuna'}; non completate: ${entry.notCompletedTargetIds.join(', ') || 'nessuna'}.`;
}
const returnAnswers = { yes: 'sì', no: 'no', not_yet_observable: 'non ancora osservabile, la prima settimana non è finita', no_sessions: 'nessuna sessione ancora' } as const;
const uncoveredWords = (coverage: Reviews['coverage']) => `Verificati: ${coverage.verifiedTargetIds.join(', ') || 'nessuno'}. Ancora scoperti (anche se verificati prima in questo periodo): ${coverage.notVerifiedTargetIds.join(', ') || 'nessuno'}.`;
const REVIEWS_UNAVAILABLE = 'Adesione alle review, copertura del bisogno reale e ritorno non sono disponibili ora: il resto della lettura è completo.';

/** Return, historical daily plans: adherence and coverage are in the measures; here the days as they were planned, and the return. */
function ReviewsSection({ reviews }: { reviews: Reviews }) {
  const { return: comeback } = reviews;
  return (
    <>
      <h4>Piano di review per giorno</h4>
      <p>Ogni giorno resta com’era stato pianificato: una ripianificazione successiva non lo riscrive. Una review non completata non dice nulla sul ricordo, e la scadenza stimata da FSRS non è il piano.</p>
      <ul aria-label="Piano di review per giorno">
        {reviews.days.length === 0 && <li>Nessun piano di review nel periodo.</li>}
        {reviews.days.map((entry) => <li key={entry.planDay} data-testid={`review-day-${entry.planDay}`}>{planDayWords(entry)}</li>)}
      </ul>
      <h4>Ritorno</h4>
      <p data-testid="review-return">
        Il ritorno è tuo, su tutti i tuoi progetti, non solo su questo. {comeback.firstSessionAt ? `Prima sessione il ${day(comeback.firstSessionAt)}. ` : ''}Almeno una sessione fra il secondo e il settimo giorno: {returnAnswers[comeback.returnedInFirstWeek]}.
        {comeback.sessionsPerWeek.length > 0 && ` Sessioni per settimana dalla prima: ${comeback.sessionsPerWeek.map((count, week) => `settimana ${week + 1}, ${count}`).join('; ')}.`}
        {' '}Definizione {comeback.version}: {comeback.definition}
      </p>
    </>
  );
}

type RetentionWindow = PersonalProgressReading['retention']['windows'][number];
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const unit = (count: number, one: string, many: string) => count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];
/**
 * A real delay in days, hours and minutes. Rounded to the minute, it never lands on a window bound it is not on: a recall 9 days and 20
 * seconds after its anchor is outside the 7-day window and reads «9 giorni e 1 minuto», never «9 giorni», like the count it belongs to.
 */
function delayWords(days: number, bounds: readonly number[]): string {
  const ms = Math.round(days * DAY_MS);
  let minutes = Math.round(ms / MINUTE_MS);
  if (bounds.some((bound) => bound * DAY_MS === minutes * MINUTE_MS && bound * DAY_MS !== ms)) minutes += ms > minutes * MINUTE_MS ? 1 : -1;
  const parts = [...unit(Math.floor(minutes / 1440), 'giorno', 'giorni'), ...unit(Math.floor((minutes % 1440) / 60), 'ora', 'ore'), ...unit(minutes % 60, 'minuto', 'minuti')];
  if (parts.length === 0) return 'meno di un minuto';
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} e ${parts.at(-1)!}`;
}
const delayList = (values: readonly number[], bounds: readonly number[]) => values.length === 0 ? 'nessuno' : values.map((value) => delayWords(value, bounds)).join('; ');
const excludedWords = ({ excluded }: RetentionWindow) => `${excluded.differentRevision} su una revisione diversa, ${excluded.ineligible} non idonee (non misurano il ricordo o dopo un chiarimento), ${excluded.notActive} contestate o invalidate`;
const definitionWords = (window: RetentionWindow) => `Definizione ${window.version}, introdotta il ${day(window.introducedAt)}: ${window.definition}`
  + (window.period.neverCollectedBefore ? ` Prima del ${day(window.period.measurableFrom)} questi dati non venivano raccolti.` : '');
/** A retention window in words: counts, share and real delays, or «non valutabile» without recalls, never zero and never passed. */
function retentionWords(window: RetentionWindow, bounds: readonly number[]): string {
  const result = window.status === 'assessable'
    ? `riusciti ${window.successes} e non riusciti ${window.failures} su ${window.denominator.value} (${phrase(window.denominator.description)}), quota ${Math.round(window.rate * 100)}%. Ritardi effettivi: ${delayList(window.observedDelaysDays, bounds)}.`
    : `non valutabile, né zero né superata: nel periodo non c’è alcun richiamo idoneo con un ritardo fra ${window.minDays} e ${window.maxDays} giorni.`;
  return `Ritenzione a circa ${window.days} giorni (ritardo fra ${window.minDays} e ${window.maxDays} giorni): ${result}`
    + ` Target osservati da meno di ${window.minDays} giorni, non ancora osservabili: ${window.notYetObservable}.`
    + ` Fuori dal conteggio a questo ritardo: ${excludedWords(window)}.`
    + ` Numerosità: ${window.sampleSize}. ${definitionWords(window)}`;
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
  // The bounds of every window: a delay is never shown on a bound it is not on.
  const bounds = reading?.retention.windows.flatMap(({ minDays, maxDays }) => [minDays, maxDays]) ?? [];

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
            <label><input type="radio" data-testid={`progress-presentation-words-${projectId}`} name={`presentation-${projectId}`} checked={presentation === 'words'} onChange={() => setPresentation('words')} /> In parole</label>
            <label><input type="radio" data-testid={`progress-presentation-table-${projectId}`} name={`presentation-${projectId}`} checked={presentation === 'table'} onChange={() => setPresentation('table')} /> In tabella</label>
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
              {reading.reviews ? (
                <>
                  <li data-testid="measure-review_adherence">{reviewMeasureWords(reading.reviews.adherence)}</li>
                  <li data-testid="measure-review_coverage">{reviewMeasureWords(reading.reviews.coverage)} {uncoveredWords(reading.reviews.coverage)}</li>
                </>
              ) : <li data-testid="measure-reviews-unavailable">{REVIEWS_UNAVAILABLE}</li>}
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
                {reading.reviews && [reading.reviews.adherence, reading.reviews.coverage].map((measure) => (
                  <tr key={measure.id}>
                    <th scope="row">{reviewMeasureNames[measure.id]}</th><td>{measure.value === null ? 'non valutabile' : `${Math.round(measure.value * 100)}%`}</td><td>{measure.denominator.value}</td>
                    <td>{measure.unmeasured.count}</td><td>{measure.sampleSize}</td><td>{measure.version}</td><td>—</td><td>—</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {presentation === 'table' && <p data-testid="coverage-targets">{reading.reviews ? uncoveredWords(reading.reviews.coverage) : REVIEWS_UNAVAILABLE}</p>}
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
          <VelocitySection velocity={reading.velocity} presentation={presentation} uncounted={uncountedMilestones(reading.history.targets, reading.period.from, reading.velocity.firstMilestone.completed)} />
          {reading.reviews ? <ReviewsSection reviews={reading.reviews} /> : <p>{REVIEWS_UNAVAILABLE}</p>}
          <h4>Ritenzione</h4>
          {presentation === 'words' ? (
            <ul aria-label="Ritenzione">
              {reading.retention.windows.map((window) => <li key={window.id} data-testid={`retention-${window.days}`}>{retentionWords(window, bounds)}</li>)}
            </ul>
          ) : (
            <table aria-label="Ritenzione">
              <thead><tr><th scope="col">Finestra</th><th scope="col">Esito</th><th scope="col">Riusciti</th><th scope="col">Non riusciti</th><th scope="col">Quota</th><th scope="col">Denominatore</th><th scope="col">Numerosità</th><th scope="col">Ritardi effettivi</th><th scope="col">Non ancora osservabili</th><th scope="col">Fuori dal conteggio</th><th scope="col">Versione</th><th scope="col">Definizione</th></tr></thead>
              <tbody>
                {reading.retention.windows.map((window) => (
                  <tr key={window.id}>
                    <th scope="row">Circa {window.days} giorni ({window.minDays}–{window.maxDays})</th>
                    <td>{window.status === 'assessable' ? 'valutabile' : 'non valutabile'}</td>
                    <td>{window.successes ?? '—'}</td><td>{window.failures ?? '—'}</td><td>{window.status === 'assessable' ? `${Math.round(window.rate * 100)}%` : '—'}</td>
                    <td>{window.denominator.value}</td><td>{window.sampleSize}</td><td>{delayList(window.observedDelaysDays, bounds)}</td><td>{window.notYetObservable}</td>
                    <td>{excludedWords(window)}</td><td>{window.version}</td><td>{definitionWords(window)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <p data-testid="retention-outside">Richiami fuori da entrambe le finestre, riportati a parte: {reading.retention.outsideWindows.observedDelaysDays.length} (ritardi: {delayList(reading.retention.outsideWindows.observedDelaysDays, bounds)}).</p>
          <h4>Stima FSRS</h4>
          <p>È una stima del modello di memoria, non un ricordo osservato.</p>
          <ul aria-label="Stima FSRS">
            {reading.fsrs.length === 0 && <li>Nessuna stima: memoria sconosciuta.</li>}
            {reading.fsrs.map((memory) => <li key={`${memory.targetId}-${memory.targetRevision}`}>Target {memory.targetId}, revisione {memory.targetRevision}: {memory.dueAt ? `prossimo ripasso stimato il ${day(memory.dueAt)}` : 'memoria sconosciuta'}.</li>)}
          </ul>
        </>
      )}
      <ProgressComparisonPanel projectId={projectId} topic={topic} />
    </section>
  );
}
