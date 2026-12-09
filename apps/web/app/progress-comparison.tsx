'use client';

import { useState, type FormEvent } from 'react';
import type { PersonalProgressReading } from '@mentat/db';
import type { ComparisonDifference, ReadTogether } from '@mentat/engine';
import { day } from './velocity-words';

type Period = PersonalProgressReading & { projectId: string; domain: string; readTogether: ReadTogether };
type Comparison = { first: Period; second: Period; comparability: { directlyComparable: boolean; differences: ComparisonDifference[] }; interpretation: string };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const FIELDS = [
  ['first-from', 'Inizio del primo periodo'],
  ['first-to', 'Fine del primo periodo'],
  ['second-from', 'Inizio del secondo periodo'],
  ['second-to', 'Fine del secondo periodo'],
] as const;
type Field = typeof FIELDS[number][0];

const figure = (value: number) => String(Math.round(value * 10) / 10).replace('.', ',');

/** Speed and recall of one period in one sentence: each with its own count, «non valutabile» without data, never zero. */
function togetherWords(name: string, period: Period): string {
  const { velocity, recall } = period.readTogether;
  const medians = velocity.medianAttempts === null || velocity.medianCalendarDays === null
    ? 'mediane non valutabili'
    : `mediana di ${figure(velocity.medianAttempts)} tentativi e ${figure(velocity.medianCalendarDays)} giorni di calendario su ${velocity.sampleSize} casi`;
  const windows = recall.windows.map((window) => window.status === 'assessable'
    ? `a circa ${window.days} giorni ${window.successes} riusciti su ${window.denominator}`
    : `a circa ${window.days} giorni non valutabile`).join(', ');
  return `${name} periodo, dal ${day(period.period.from)} al ${day(period.period.to)} (${period.domain}): velocità, ${velocity.firstMilestones} prime milestone, ${medians}, ${velocity.inProgress} obiettivi in corso;`
    + ` ricordo osservato, ${recall.recalledTargets} obiettivi ricordati e ${recall.verifiedTargets} verificati su ${recall.learnedTargets} appresi; ritenzione ${windows}.`;
}

/**
 * I24: two periods of the learner's own reading side by side. Dates are calendar days in UTC, like the rest of the reading; the result
 * lists in words every difference that limits the comparison, reads speed and recall together and says it is descriptive.
 */
export function ProgressComparisonPanel({ projectId, topic }: { projectId: string; topic: string }) {
  const [values, setValues] = useState<Record<Field, string>>({ 'first-from': '', 'first-to': '', 'second-from': '', 'second-to': '' });
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [status, setStatus] = useState('Scegli due periodi e premi «Confronta».');
  const [busy, setBusy] = useState(false);

  async function compare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    if (FIELDS.some(([field]) => !DATE.test(values[field].trim()) || Number.isNaN(Date.parse(values[field].trim())))) {
      setStatus('Date non valide: scrivi ogni data come AAAA-MM-GG.');
      return;
    }
    const start = (field: Field) => `${values[field].trim()}T00:00:00.000Z`;
    const end = (field: Field) => `${values[field].trim()}T23:59:59.999Z`;
    const query = new URLSearchParams({ firstFrom: start('first-from'), firstTo: end('first-to'), secondFrom: start('second-from'), secondTo: end('second-to') });
    setBusy(true);
    setStatus('Confronto in corso.');
    try {
      const response = await fetch(`/api/projects/${projectId}/progress-comparison?${query.toString()}`, { credentials: 'same-origin' });
      if (response.status === 400) {
        const { error } = await response.json() as { error?: string };
        setComparison(null);
        setStatus(error === 'inverted_period' ? 'Periodi non validi: ogni periodo deve iniziare prima di finire.'
          : error === 'unsupported_period' ? 'Periodi non validi: un periodo può durare al più dieci anni.'
          : 'Date non valide: scrivi ogni data come AAAA-MM-GG.');
        return;
      }
      if (!response.ok) throw new Error(String(response.status));
      const result = await response.json() as Comparison;
      setComparison(result);
      const count = result.comparability.differences.length;
      setStatus(result.comparability.directlyComparable
        ? 'Confronto pronto: nessuna differenza di contesto fra i due periodi.'
        : `Confronto pronto: ${count === 1 ? '1 differenza limita' : `${count} differenze limitano`} il confronto.`);
    } catch {
      // An earlier comparison may be of other dates: it does not stay under an error.
      setComparison(null);
      setStatus('Il confronto non è disponibile ora: riprova.');
    } finally {
      setBusy(false);
    }
  }

  const input = (field: Field, label: string) => (
    <div className="field" key={field}>
      <label htmlFor={`progress-comparison-${field}-${projectId}`}>{label} (AAAA-MM-GG)</label>
      <input id={`progress-comparison-${field}-${projectId}`} data-testid={`progress-comparison-${field}-${projectId}`} type="text" inputMode="numeric"
        autoComplete="off" size={10} maxLength={10} placeholder="AAAA-MM-GG" value={values[field]}
        onChange={(event) => { const value = event.target.value; setValues((current) => ({ ...current, [field]: value })); }} />
    </div>
  );

  return (
    <section className="comparison" aria-label={`Confronto fra periodi per ${topic}`} data-testid={`progress-comparison-${projectId}`}>
      {/* The reading's in-page index leads here: same id scheme as `readingAnchor` in progress-reading.tsx. */}
      <h4 id={`reading-${projectId}-confronto`} tabIndex={-1}>Confronto fra periodi</h4>
      <p className="reading-lede">Due periodi tuoi, ciascuno letto con le versioni, le revisioni e i denominatori che aveva. Date in UTC.</p>
      <form className="comparison-form" onSubmit={(event) => void compare(event)}>
        <fieldset className="comparison-period">
          <legend>Primo periodo</legend>
          {FIELDS.slice(0, 2).map(([field, label]) => input(field, label))}
        </fieldset>
        <fieldset className="comparison-period">
          <legend>Secondo periodo</legend>
          {FIELDS.slice(2).map(([field, label]) => input(field, label))}
        </fieldset>
        <div className="actions">
          <button type="submit" className="primary" data-testid={`progress-compare-${projectId}`} aria-disabled={busy} aria-busy={busy}>Confronta</button>
        </div>
      </form>
      <p role="status">{status}</p>
      {comparison && (
        <div className="comparison-result">
          <p className="reading-lede">{comparison.interpretation}</p>
          <ul className="reading-list" aria-label="Velocità e ricordo per periodo">
            <li>{togetherWords('Primo', comparison.first)}</li>
            <li>{togetherWords('Secondo', comparison.second)}</li>
          </ul>
          <p className="reading-caption">Cosa limita il confronto</p>
          <ul className="reading-list" aria-label="Differenze che limitano il confronto">
            {comparison.comparability.differences.length === 0 && <li>Nessuna: stesso dominio, stesse revisioni e livelli, stesso perimetro, stessi tipi di esercizio e versioni.</li>}
            {comparison.comparability.differences.map((difference) => <li key={difference.dimension}>{difference.text}</li>)}
          </ul>
        </div>
      )}
    </section>
  );
}
