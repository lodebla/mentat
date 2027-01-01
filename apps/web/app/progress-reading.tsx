'use client';

import { useEffect, useMemo, useState, type MouseEvent, type ReactNode } from 'react';
import type { PersonalProgressReading } from '@mentat/contract';
import { MentatClient } from '@mentat/sdk';
import { day, inProgressWords, medianWords, milestoneLines, uncountedMilestones, type UncountedMilestones, type Velocity } from './velocity-words';
import { ProgressComparisonPanel } from './progress-comparison';
import { Badge, Card, Disclosure, Spinner, type Tone } from './ui';

const measureNames: Record<string, string> = {
  learned_targets: 'Obiettivi appresi per la prima volta',
  learned_concepts: 'Nodi appresi per la prima volta',
  reconfirmations: 'Riconferme su revisioni nuove',
  observed_recall: 'Ricordo osservato',
  level_progress: 'Profondità',
  frontier_depth: 'Frontiera',
  first_attempt_success: 'Riuscita al primo tentativo',
  repeated_recalls: 'Richiami ripetuti',
};
/** What a depth measure says, in one plain sentence beside its figure. */
const measureSentences: Record<string, string> = {
  level_progress: 'Obiettivi in cui sei salito di livello: dal riconoscere, al ricordare e spiegare, all’applicare.',
  frontier_depth: 'Quanto sei avanti nella mappa: il nodo più lontano dall’inizio in cui hai appreso almeno un obiettivo.',
  first_attempt_success: 'Risposte giuste al primo tentativo, senza chiarimenti e senza «Non lo so».',
  repeated_recalls: 'Obiettivi che hai richiamato con successo in almeno tre giorni diversi: più richiami riusciti a distanza di giorni, più il ricordo dura.',
};
type ReadingMeasure = PersonalProgressReading['measures'][number];
/** First attempts are a share: without any in the period the measure is «non valutabile», neither zero nor passed, as retention without recalls. */
const notAssessable = (measure: ReadingMeasure) => measure.id === 'first_attempt_success' && measure.denominator.value === 0;
const masteryWords = { mastered: 'padroneggiato', to_reconfirm: 'da riconfermare', learning: 'in corso', unseen: 'da iniziare' } as const;
const masteryTones: Record<keyof typeof masteryWords, Tone> = { mastered: 'success', to_reconfirm: 'warning', learning: 'info', unseen: 'neutral' };
/** Separate learning along the path from knowledge demonstrated in a test-out. */
const breakdownWords: Record<string, (breakdown: Readonly<Record<string, number>>) => string> = {
  learned_targets: (breakdown) => `Di cui ${breakdown.path} lungo la roadmap e ${breakdown.demonstrated} già dimostrati nel test-out; in totale ${breakdown.total} alla fine del periodo.`,
  learned_concepts: (breakdown) => `In totale ${breakdown.total} alla fine del periodo.`,
  observed_recall: (breakdown) => `Richiami non riusciti: ${breakdown.failed}. Obiettivi non ancora appresi con un richiamo, fuori dal conteggio: ${breakdown.notLearned}.`,
  level_progress: (breakdown) => `Livello più alto alla fine del periodo: nessuno ${breakdown.noLevel}, livello 1 ${breakdown.level1}, livello 2 ${breakdown.level2}, livello 3 ${breakdown.level3}. Arrivati nel periodo almeno al livello 2: ${breakdown.roseToLevel2}; al livello 3: ${breakdown.roseToLevel3}. Il pretest orienta lo studio e non aumenta la Profondità.`,
  frontier_depth: (breakdown) => `All’inizio del periodo: ${breakdown.atStart}. Nodi iniziati: ${breakdown.conceptsStarted}; nodi appresi: ${breakdown.conceptsLearned}.`,
  first_attempt_success: (breakdown) => `Livello 1: ${breakdown.level1Passed} su ${breakdown.level1}; livello 2: ${breakdown.level2Passed} su ${breakdown.level2}; livello 3: ${breakdown.level3Passed} su ${breakdown.level3}. Con aiuto (dopo un chiarimento o «Non lo so»): ${breakdown.withHelp}.`,
  repeated_recalls: (breakdown) => `Obiettivi per richiami riusciti: nessuno ${breakdown.none}, uno ${breakdown.one}, due ${breakdown.two}, tre o più ${breakdown.threeOrMore}.`,
};

/** The element id of a section or row of the reading, for the in-page index and the stat tiles: scoped to the project, never in the URL hash. */
const readingAnchor = (projectId: string, key: string) => `reading-${projectId}-${key}`;
/** Scrolls to an anchor of the reading and moves the focus there, leaving the hash (the project route) as it is. */
function jump(event: MouseEvent<HTMLAnchorElement>) {
  const target = document.getElementById(decodeURIComponent(event.currentTarget.hash.slice(1)));
  if (!target) return;
  event.preventDefault();
  target.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
  target.focus({ preventScroll: true });
}

/** A share drawn beside its sentence so the figure reads first; the sentence says it in words, so the bar is hidden from assistive tech. */
function Meter({ ratio }: { ratio: number | null }) {
  if (ratio === null || !Number.isFinite(ratio)) return null;
  return <span className="reading-meter" aria-hidden="true"><span style={{ inlineSize: `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%` }} /></span>;
}

/** Phones (≤700px): the method beside each measure is folded so the figures read in a short page; wider screens show it in its column. */
function useNarrow() {
  const [narrow, setNarrow] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(max-width: 700px)');
    const update = () => setNarrow(query.matches);
    update();
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);
  return narrow;
}

/** How a measure or a window is measured: its own column on wide screens, a «Come si misura» fold on phones. */
function Method({ narrow, testId, children }: { narrow: boolean; testId: string; children: ReactNode }) {
  const meta = <span className="reading-meta">{children}</span>;
  return narrow ? <Disclosure summary="Come si misura" className="reading-method" testId={testId}>{meta}</Disclosure> : meta;
}

/* ── Small charts ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
 * Pure SVG drawn from figures the views already have. Each one is an image named with its numbers in words; the sentences under it stay
 * the exact reading. Colours come from the tokens through `data-tone`.
 */
export type ChartTone = 'accent' | 'success' | 'warning' | 'muted' | 'info';
const share = (ratio: number | null) => ratio === null || !Number.isFinite(ratio) ? null : Math.min(1, Math.max(0, ratio));

/**
 * A share as a ring, with its percentage written inside when asked (so an empty share reads «0%», not as a placeholder); without a
 * denominator the track is dashed, never an empty ring that would read as zero.
 */
export function RingChart({ ratio, label, tone = 'accent', showPercent = false }: { ratio: number | null; label: string; tone?: ChartTone; showPercent?: boolean }) {
  const value = share(ratio);
  return (
    <svg className="chart chart-ring" data-tone={tone} data-empty={value === null || undefined} viewBox="0 0 36 36" role="img" aria-label={label}>
      <circle className="chart-track" cx="18" cy="18" r="15" />
      {value !== null && value > 0 && <circle className="chart-arc" cx="18" cy="18" r="15" pathLength={1} strokeDasharray={`${value} 1`} transform="rotate(-90 18 18)" />}
      {showPercent && value !== null && <text className="chart-center" x="18" y="18" textAnchor="middle" dominantBaseline="central">{`${Math.round(value * 100)}%`}</text>}
    </svg>
  );
}

/** A series over time as a line with its area; the last point is marked. */
export function SparkChart({ values, label, tone = 'accent' }: { values: readonly number[]; label: string; tone?: ChartTone }) {
  const width = 96;
  const height = 32;
  const pad = 3;
  const max = Math.max(1, ...values);
  const points = values.map((value, index) => [
    values.length > 1 ? pad + (index * (width - pad * 2)) / (values.length - 1) : width / 2,
    height - pad - (value / max) * (height - pad * 2),
  ] as const);
  const line = points.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const last = points.at(-1);
  return (
    <svg className="chart chart-spark" data-tone={tone} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={label}>
      <line className="chart-base" x1={pad} x2={width - pad} y1={height - pad} y2={height - pad} />
      {points.length > 1 && <path className="chart-area" d={`M${points[0]![0].toFixed(1)},${height - pad} L${line.replaceAll(' ', ' L')} L${last![0].toFixed(1)},${height - pad} Z`} />}
      {points.length > 1 && <polyline className="chart-line" points={line} />}
      {last && <circle className="chart-dot" cx={last[0]} cy={last[1]} r="2.6" />}
    </svg>
  );
}

/** Parts of a whole side by side in one bar (states, outcomes); an empty whole is a dashed track. */
export function StackChart({ parts, label }: { parts: readonly { readonly value: number; readonly tone: ChartTone }[]; label: string }) {
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  let start = 0;
  return (
    <svg className="chart chart-stack" data-empty={total === 0 || undefined} viewBox="0 0 100 8" preserveAspectRatio="none" role="img" aria-label={label}>
      <rect className="chart-track" x="0" y="0" width="100" height="8" rx="4" />
      {total > 0 && parts.map((part, index) => {
        const width = (part.value / total) * 100;
        const rect = width > 0 ? <rect key={index} className="chart-part" data-tone={part.tone} x={start} y="0" width={width} height="8" /> : null;
        start += width;
        return rect;
      })}
    </svg>
  );
}

/** A few values as columns, each with its figure above and its caption below; a value that cannot be assessed is a dashed outline. */
export function ColumnsChart({ columns, label, max }: {
  columns: readonly { readonly key: string; readonly value: number | null; readonly display: string; readonly caption: string; readonly tone?: ChartTone }[];
  label: string;
  max?: number;
}) {
  const slot = 30;
  const height = 78;
  const top = 14;
  const bottom = 16;
  const plot = height - top - bottom;
  const highest = max ?? Math.max(1, ...columns.map((column) => column.value ?? 0));
  const width = Math.max(1, columns.length) * slot;
  return (
    <svg className="chart chart-columns" viewBox={`0 0 ${width} ${height}`} style={{ maxInlineSize: `${width * 1.5}px` }} role="img" aria-label={label}>
      <line className="chart-base" x1="0" x2={width} y1={top + plot} y2={top + plot} />
      {columns.map((column, index) => {
        const x = index * slot + 6;
        const barWidth = slot - 12;
        const barHeight = column.value === null ? plot : Math.max(column.value > 0 ? 2 : 0, (column.value / highest) * plot);
        return (
          <g key={column.key}>
            <rect className={column.value === null ? 'chart-void' : 'chart-bar'} data-tone={column.tone ?? 'accent'} x={x} y={top + plot - barHeight} width={barWidth} height={barHeight} rx="2" />
            <text className="chart-figure" x={x + barWidth / 2} y={column.value === null ? top - 3 : top + plot - barHeight - 3} textAnchor="middle">{column.display}</text>
            <text className="chart-caption" x={x + barWidth / 2} y={height - 3} textAnchor="middle">{column.caption}</text>
          </g>
        );
      })}
    </svg>
  );
}

/**
 * A big-number tile of a view's header: the label, the figure first with its denominator small beside it, a small chart, at most a short
 * caption. A link (named with the figure in words) when it leads to the rows that say it exactly.
 */
export function KpiTile({ label, value, detail, chart, caption, link }: {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
  chart?: ReactNode;
  caption?: ReactNode;
  link?: { readonly href: string; readonly testId: string; readonly name: string; readonly onClick?: (event: MouseEvent<HTMLAnchorElement>) => void };
}) {
  const body = (
    <>
      <span className="kpi-label">{label}</span>
      <span className="kpi-main">
        <span className="kpi-value">{value}{detail !== undefined && <small> {detail}</small>}</span>
        {chart}
      </span>
      {caption && <span className="kpi-caption">{caption}</span>}
    </>
  );
  return link
    ? <a className="kpi" href={link.href} data-testid={link.testId} aria-label={link.name} onClick={link.onClick}>{body}</a>
    : <div className="kpi">{body}</div>;
}
const percent = (ratio: number) => `${Math.round(ratio * 100)}%`;
/** «dd/mm» of a week's first day, for a column caption. */
const shortDay = (isoDay: string) => `${isoDay.slice(8, 10)}/${isoDay.slice(5, 7)}`;
/** Said in place of a chart that would have too little to show: a single point is not a trend. */
const WEEKS_NOTE = 'Il grafico compare con almeno due settimane di dati.';
const RETENTION_NOTE = 'Il grafico compare quando almeno una finestra ha richiami idonei.';

/**
 * Learning speed (I08): the median and the targets in progress in sight, the weeks beside them (scrolling when long); the completed first
 * milestones and how the speed is measured are folded.
 */
function VelocitySection({ velocity, presentation, uncounted, anchor }: { velocity: Velocity; presentation: 'words' | 'table'; uncounted: UncountedMilestones; anchor: string }) {
  const { completed, inProgress } = velocity.firstMilestone;
  return (
    <div className="reading-block">
      <h4 id={anchor} tabIndex={-1}>Velocità di apprendimento</h4>
      <p className="reading-lede" data-testid="velocity-median">{medianWords(velocity.firstMilestone)} Numerosità: {completed.sampleSize}. Già dimostrati nel test-out, fuori dalla mediana: {completed.demonstrated}. Prime milestone senza tentativi osservati: {completed.unmeasured.count} ({completed.unmeasured.description.replace(/\.$/, '').toLowerCase()}).</p>
      <div className="reading-grid">
        <div>
          <p className="reading-caption">Ancora in corso</p>
          <ul className="reading-list reading-scroll" aria-label="Obiettivi in corso">
            {inProgress.length === 0 && <li>Nessun obiettivo in corso.</li>}
            {inProgress.map((entry) => <li key={entry.targetId}>{inProgressWords(entry)}</li>)}
          </ul>
        </div>
        <div>
          <p className="reading-caption">Per settimana</p>
          {velocity.weeks.length < 2 ? <p className="chart-note">{WEEKS_NOTE}</p> : (() => {
            const recent = velocity.weeks.slice(-12);
            return (
              <ColumnsChart label={`Obiettivi appresi per la prima volta, ultime ${recent.length} settimane: ${recent.map((week) => `settimana dal ${day(`${week.weekStart}T00:00:00.000Z`)}, ${week.learnedTargets}`).join('; ')}.`}
                columns={recent.map((week) => ({ key: week.weekStart, value: week.learnedTargets, display: String(week.learnedTargets), caption: shortDay(week.weekStart) }))} />
            );
          })()}
          {presentation === 'words' ? (
            <ul className="reading-list reading-weeks reading-scroll" aria-label="Apprendimenti per settimana">
              {velocity.weeks.map((week) => <li key={week.weekStart}>Settimana dal {day(`${week.weekStart}T00:00:00.000Z`)}: {week.learnedTargets} obiettivi e {week.learnedConcepts} nodi appresi per la prima volta.</li>)}
            </ul>
          ) : (
            <div className="table-scroll reading-scroll">
              <table aria-label="Apprendimenti per settimana">
                <thead><tr><th scope="col">Settimana dal</th><th scope="col">Obiettivi appresi</th><th scope="col">Nodi appresi</th></tr></thead>
                <tbody>{velocity.weeks.map((week) => <tr key={week.weekStart}><th scope="row">{day(`${week.weekStart}T00:00:00.000Z`)}</th><td>{week.learnedTargets}</td><td>{week.learnedConcepts}</td></tr>)}</tbody>
              </table>
            </div>
          )}
        </div>
      </div>
      <div>
        <p className="reading-caption">Prime milestone raggiunte</p>
        <ul className="reading-list reading-scroll" aria-label="Obiettivi appresi per la prima volta">
          {milestoneLines(completed, uncounted).map((line) => <li key={line}>{line}</li>)}
        </ul>
      </div>
      <div className="reading-folds">
        <Disclosure summary="Come è misurata">
          <p data-testid="velocity-time-label">{velocity.timeLabel}</p>
          <p data-testid="velocity-perimeter">
            <Badge tone={velocity.perimeter.directlyComparable ? 'success' : 'warning'}>{velocity.perimeter.directlyComparable ? 'Confrontabile direttamente.' : 'Non confrontabile direttamente.'}</Badge> {velocity.perimeter.note}
          </p>
          <p>Dominio: {velocity.domain}. Definizione {velocity.version}, introdotta il {day(velocity.introducedAt)}: {velocity.definition}</p>
        </Disclosure>
      </div>
    </div>
  );
}

const phrase = (text: string) => text.replace(/\.$/, '').toLowerCase();
type Reviews = NonNullable<PersonalProgressReading['reviews']>;
type ReviewMeasure = Reviews['adherence'];
const reviewMeasureNames: Record<string, string> = { review_adherence: 'Adesione alle sessioni', review_coverage: 'Copertura del bisogno reale' };
const notAssessableWords: Record<string, string> = {
  review_adherence: 'nel periodo nessun ripasso proposto è già osservabile',
  review_coverage: 'nel periodo nessun obiettivo è scaduto o da riconfermare',
};
/** A description inside a sentence: only its first letter lowered, so «FSRS» stays as it is. */
const clause = (text: string) => text.replace(/\.$/, '').replace(/^./, (first) => first.toLowerCase());
const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
/**
 * Adherence or coverage in words: what was done over its own denominator, or «non valutabile» without one, never zero. The headline and
 * the method read as one sentence; they are apart only so the method can be set smaller.
 */
function reviewMeasureWords(measure: ReviewMeasure): { readonly headline: string; readonly detail: string } {
  const result = measure.value === null
    ? `non valutabile, né zero né piena: ${notAssessableWords[measure.id] ?? 'denominatore vuoto'}`
    : `${Math.round(measure.value * measure.denominator.value)} su ${measure.denominator.value} (${clause(measure.denominator.description)}), quota ${Math.round(measure.value * 100)}%`;
  return {
    headline: `${reviewMeasureNames[measure.id] ?? measure.id}: ${result}.`,
    detail: ` Casi non misurati: ${measure.unmeasured.count} (${clause(measure.unmeasured.description)}).`
      + ` Numerosità: ${measure.sampleSize}. Definizione ${measure.version}, introdotta il ${day(measure.introducedAt)}: ${measure.definition}`,
  };
}
/** One day of the historical plan: what it proposed, what was done and what was not, never a judgement on memory. */
function planDayWords(entry: Reviews['days'][number]): string {
  const evaluating = entry.evaluatingTargetIds.length > 0 ? `, ${entry.evaluatingTargetIds.length} ancora in valutazione` : '';
  const open = entry.notYetObservableTargetIds.length > 0 ? `, ${entry.notYetObservableTargetIds.length} ancora da fare oggi (non ancora osservabili)` : '';
  return `Giorno ${day(`${entry.planDay}T00:00:00.000Z`)}, piano versione ${entry.planVersion}: ${counted(entry.proposedTargetIds.length, 'ripasso proposto', 'ripassi proposti')}, `
    + `${counted(entry.completedTargetIds.length, 'completato', 'completati')}, ${counted(entry.notCompletedTargetIds.length, 'non completato', 'non completati')}${evaluating}${open}.`
    + ` Proposti: ${entry.proposedTargetIds.join(', ')}; completati: ${entry.completedTargetIds.join(', ') || 'nessuno'}; non completati: ${entry.notCompletedTargetIds.join(', ') || 'nessuno'}.`;
}
const returnAnswers = { yes: 'sì', no: 'no', not_yet_observable: 'non ancora osservabile, la prima settimana non è finita', no_sessions: 'nessuna sessione ancora' } as const;
const uncoveredWords = (coverage: Reviews['coverage']) => `Verificati: ${coverage.verifiedTargetIds.join(', ') || 'nessuno'}. Ancora scoperti (anche se verificati prima in questo periodo): ${coverage.notVerifiedTargetIds.join(', ') || 'nessuno'}.`;
const REVIEWS_UNAVAILABLE = 'Adesione ai ripassi, copertura del bisogno reale e ritorno non sono disponibili ora: il resto della lettura è completo.';

/**
 * Return, historical daily plans: adherence and coverage are in the measures; here the days as they were planned (scrolling when long)
 * beside the return. How to read the days and the definition of the return are folded.
 */
function ReviewsSection({ reviews, anchors }: { reviews: Reviews; anchors: { readonly plan: string; readonly comeback: string } }) {
  const { return: comeback } = reviews;
  return (
    <div className="reading-grid reading-grid-wide">
      <div className="reading-block">
        <h4 id={anchors.plan} tabIndex={-1}>Piano di ripasso per giorno</h4>
        <ul className="reading-list reading-scroll" aria-label="Piano di ripasso per giorno">
          {reviews.days.length === 0 && <li>Nessun piano di ripasso nel periodo.</li>}
          {reviews.days.map((entry) => <li key={entry.planDay} data-testid={`review-day-${entry.planDay}`}>{planDayWords(entry)}</li>)}
        </ul>
        <Disclosure summary="Come leggere i giorni">
          <p>Ogni giorno resta com’era stato pianificato: una ripianificazione successiva non lo riscrive. Un ripasso non completato non dice nulla sul ricordo, e la scadenza stimata da FSRS non è il piano.</p>
        </Disclosure>
      </div>
      <div className="reading-block">
        <h4 id={anchors.comeback} tabIndex={-1}>Ritorno</h4>
        <p className="reading-lede" data-testid="review-return">
          Il ritorno è tuo, su tutti i tuoi progetti, non solo su questo. {comeback.firstSessionAt ? `Prima sessione il ${day(comeback.firstSessionAt)}. ` : ''}Almeno una sessione fra il secondo e il settimo giorno: {returnAnswers[comeback.returnedInFirstWeek]}.
          {comeback.sessionsPerWeek.length > 0 && ` Sessioni per settimana dalla prima: ${comeback.sessionsPerWeek.map((count, week) => `settimana ${week + 1}, ${count}`).join('; ')}.`}
        </p>
        <Disclosure summary="Come è definito">
          <p>Definizione {comeback.version}: {comeback.definition}</p>
        </Disclosure>
      </div>
    </div>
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
const coverageWords = (window: RetentionWindow) => `Obiettivi distinti: ${window.observedTargets}.`;
const intervalWords = (window: RetentionWindow) => `Troppo presto: ${window.notYetObservable}. Finestra aperta: ${window.inWindow}. Finestra chiusa: ${window.pastWindow}.`;
const definitionWords = (window: RetentionWindow) => `Definizione ${window.version}, introdotta il ${day(window.introducedAt)}: ${window.definition}`
  + (window.period.neverCollectedBefore ? ` Prima del ${day(window.period.measurableFrom)} questi dati non venivano raccolti.` : '');
/**
 * A retention window in words: counts, share and real delays, or «non valutabile» without recalls, never zero and never passed. The
 * headline and the method read as one sentence; they are apart only so the method can be set smaller.
 */
function retentionWords(window: RetentionWindow, bounds: readonly number[]): { readonly headline: string; readonly detail: string } {
  const result = window.status === 'assessable'
    ? `riusciti ${window.successes} e non riusciti ${window.failures} su ${window.denominator.value} (${phrase(window.denominator.description)}), quota ${Math.round(window.rate * 100)}%. Ritardi effettivi: ${delayList(window.observedDelaysDays, bounds)}.`
    : `non valutabile, né zero né superata: nel periodo non c’è alcun richiamo idoneo con un ritardo fra ${window.minDays} e ${window.maxDays} giorni.`;
  return {
    headline: `Ritenzione a circa ${window.days} giorni (ritardo fra ${window.minDays} e ${window.maxDays} giorni): ${result}`,
    detail: ` Fuori dal conteggio a questo ritardo: ${excludedWords(window)}.`
      + ` Numerosità: ${window.sampleSize}. ${definitionWords(window)}`,
  };
}

/**
 * The learner's first personal reading (I03): history, current mastery, observed recall, retention at about 7, 30 and 90 days (I07) and the FSRS
 * estimate apart, every quantity with its denominator in words. `version` is the snapshot sequence: a new evidence or a contest refreshes the
 * snapshot and so the reading. The two presentations are the cheap prototype the author picks from on real data; they show the same measures.
 */
export function ProgressReadingPanel({ projectId, topic, version }: { projectId: string; topic: string; version: number }) {
  const client = useMemo(() => new MentatClient(), []);
  const [reading, setReading] = useState<PersonalProgressReading | null>(null);
  const [failed, setFailed] = useState(false);
  const [presentation, setPresentation] = useState<'words' | 'table'>('words');
  const narrow = useNarrow();
  useEffect(() => {
    let current = true;
    void client.getProgressReading(projectId)
      .then((value) => { if (current) { setReading(value); setFailed(false); } }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [client, projectId, version]);
  // The bounds of every window: a delay is never shown on a bound it is not on.
  const bounds = reading?.retention.windows.flatMap(({ minDays, maxDays }) => [minDays, maxDays]) ?? [];

  const anchor = (key: string) => readingAnchor(projectId, key);
  // Each tile leads to its own row in words, to its section in the table. The figure leads; the denominator and a chart sit beside it.
  type Tile = { readonly id: string; readonly label: string; readonly value: string; readonly figure: string; readonly detail?: string; readonly ratio: number | null; readonly caption?: string; readonly target: string };
  const tiles: readonly Tile[] = reading ? [
    ...reading.measures.map((measure): Tile => notAssessable(measure) ? {
      id: measure.id, label: measureNames[measure.id] ?? measure.id, value: 'non valutabile', figure: 'non valutabile', ratio: null,
      caption: 'nessun primo tentativo nel periodo', target: presentation === 'words' ? `measure-${measure.id}` : 'misure',
    } : {
      id: measure.id, label: measureNames[measure.id] ?? measure.id, value: `${measure.value} su ${measure.denominator.value}`,
      figure: String(measure.value), detail: `su ${measure.denominator.value}`, ratio: measure.denominator.value > 0 ? measure.value / measure.denominator.value : null,
      caption: phrase(measure.denominator.description), target: presentation === 'words' ? `measure-${measure.id}` : 'misure',
    }),
    ...(reading.reviews ? [reading.reviews.adherence, reading.reviews.coverage] : []).map((measure): Tile => ({
      id: measure.id, label: reviewMeasureNames[measure.id] ?? measure.id, value: measure.value === null ? 'non valutabile' : percent(measure.value),
      figure: measure.value === null ? 'non valutabile' : percent(measure.value), ratio: measure.value,
      target: presentation === 'words' ? `measure-${measure.id}` : 'misure',
    })),
    ...reading.retention.windows.map((window): Tile => ({
      id: window.id, label: `Ritenzione a circa ${window.days} giorni`, value: window.status === 'assessable' ? percent(window.rate) : 'non valutabile',
      figure: window.status === 'assessable' ? percent(window.rate) : 'non valutabile', ratio: window.status === 'assessable' ? window.rate : null,
      caption: window.status === 'assessable' ? `${window.successes} riusciti su ${window.denominator.value} richiami` : 'nessun richiamo idoneo nel periodo',
      target: presentation === 'words' ? `retention-${window.days}` : 'ritenzione',
    })),
  ] : [];
  // The header: what was learned, what is remembered, the first retention window and the speed week by week; the other figures follow small.
  const leading = ['learned_targets', 'observed_recall', reading?.retention.windows[0]?.id];
  const primary = leading.flatMap((id) => tiles.filter((tile) => tile.id === id));
  const secondary = tiles.filter((tile) => !primary.includes(tile));
  const weeks = reading?.velocity.weeks ?? [];
  const learnedInWeeks = weeks.reduce((sum, week) => sum + week.learnedTargets, 0);
  const sections: readonly (readonly [string, string])[] = [
    ['misure', 'Misure'], ['padronanza', 'Padronanza'], ['ricordo', 'Ricordo'], ['velocita', 'Velocità'],
    ...(reading?.reviews ? [['piano', 'Piano'], ['ritorno', 'Ritorno']] as const : []),
    ['ritenzione', 'Ritenzione'], ['fsrs', 'Stima FSRS'], ['confronto', 'Confronto'],
  ];

  return (
    <Card className="reading" label={`Lettura personale per ${topic}`} testId={`progress-reading-${projectId}`} title="Lettura personale" as="h3"
      description={reading ? `Periodo: dal ${day(reading.period.from)} al ${day(reading.period.to)}. ${reading.realSample ? '' : 'Account di prova: questi dati non entrano nel campione reale.'}` : undefined}
      actions={reading && (
        <fieldset className="reading-presentation">
          <legend className="visually-hidden">Presentazione</legend>
          <label><input type="radio" data-testid={`progress-presentation-words-${projectId}`} name={`presentation-${projectId}`} checked={presentation === 'words'} onChange={() => setPresentation('words')} /> In parole</label>
          <label><input type="radio" data-testid={`progress-presentation-table-${projectId}`} name={`presentation-${projectId}`} checked={presentation === 'table'} onChange={() => setPresentation('table')} /> In tabella</label>
        </fieldset>
      )}>
      {failed && <p role="alert">La lettura personale non è disponibile ora.</p>}
      {!reading && !failed && <p className="reading-loading"><Spinner />Lettura personale in caricamento.</p>}
      {reading && (
        <>
          <nav className="reading-index" aria-label="Sezioni della lettura">
            <ul>
              {sections.map(([key, label]) => (
                <li key={key}><a href={`#${anchor(key)}`} data-testid={`reading-index-${key}-${projectId}`} onClick={jump}>{label}</a></li>
              ))}
            </ul>
          </nav>
          <div className="kpi-grid reading-kpis">
            {primary.map((tile) => (
              <KpiTile key={tile.id} label={tile.label} value={tile.ratio === null && !tile.detail ? <span className="kpi-na">{tile.figure}</span> : tile.figure} detail={tile.detail}
                caption={tile.caption}
                chart={tile.ratio === null ? undefined : <RingChart ratio={tile.ratio} showPercent label={`${tile.label}: ${tile.value}.`} />}
                link={{ href: `#${anchor(tile.target)}`, testId: `reading-stat-${tile.id}-${projectId}`, name: `${tile.label}: ${tile.value}`, onClick: jump }} />
            ))}
            <KpiTile label="Velocità" value={String(learnedInWeeks)} detail={weeks.length === 1 ? 'obiettivi in 1 settimana' : `obiettivi in ${weeks.length} settimane`}
              caption={weeks.length < 2 ? WEEKS_NOTE : reading.velocity.firstMilestone.inProgress.length > 0 ? `${reading.velocity.firstMilestone.inProgress.length} ancora in corso` : undefined}
              chart={weeks.length < 2 ? undefined : <SparkChart values={weeks.slice(-12).map((week) => week.learnedTargets)}
                label={`Obiettivi appresi per la prima volta per settimana: ${weeks.slice(-12).map((week) => week.learnedTargets).join(', ')}.`} />}
              link={{ href: `#${anchor('velocita')}`, testId: `reading-stat-velocity-${projectId}`, name: `Velocità: ${learnedInWeeks} obiettivi appresi per la prima volta in ${weeks.length} settimane`, onClick: jump }} />
          </div>
          {secondary.length > 0 && (
            <ul className="kpi-chips" aria-label="Altri indicatori in breve">
              {secondary.map((tile) => (
                <li key={tile.id}>
                  <a className="kpi-chip" href={`#${anchor(tile.target)}`} data-testid={`reading-stat-${tile.id}-${projectId}`} aria-label={`${tile.label}: ${tile.value}`} onClick={jump}>
                    {tile.ratio !== null && <RingChart ratio={tile.ratio} label={`${tile.label}: ${tile.value}.`} />}<span className="kpi-chip-label">{tile.label}</span> <b className="kpi-chip-value">{tile.value}</b>
                  </a>
                </li>
              ))}
            </ul>
          )}
          <div className="reading-block">
            <h4 id={anchor('misure')} tabIndex={-1}>Misure</h4>
            {presentation === 'words' ? (
              <ul className="reading-list reading-measures" aria-label="Misure">
                {reading.measures.map((measure) => (
                  <li key={measure.id} id={anchor(`measure-${measure.id}`)} tabIndex={-1} data-testid={`measure-${measure.id}`}>
                    <span className="reading-headline"><Meter ratio={measure.denominator.value > 0 ? measure.value / measure.denominator.value : null} /><strong>{measureNames[measure.id] ?? measure.id}</strong>: {notAssessable(measure)
                      ? <><b className="reading-figure">non valutabile</b>, senza primi tentativi: {measure.value} su {measure.denominator.value} ({measure.denominator.description.replace(/\.$/, '').toLowerCase()}).</>
                      : <><b className="reading-figure">{measure.value} su {measure.denominator.value}</b> ({measure.denominator.description.replace(/\.$/, '').toLowerCase()}).</>}
                      {measureSentences[measure.id] && ` ${measureSentences[measure.id]}`}
                      {measure.breakdown && breakdownWords[measure.id] && !notAssessable(measure) && ` ${breakdownWords[measure.id]!(measure.breakdown)}`}</span>
                    <Method narrow={narrow} testId={`reading-method-${measure.id}-${projectId}`}>{' '}Casi non misurati: {measure.unmeasured.count} ({measure.unmeasured.description.replace(/\.$/, '').toLowerCase()}).
                      {' '}Numerosità: {measure.sampleSize}. Definizione {measure.version}, introdotta il {day(measure.introducedAt)}: {measure.definition}
                      {measure.period.neverCollectedBefore && ` Prima del ${day(measure.period.measurableFrom)} questi dati non venivano raccolti.`}</Method>
                  </li>
                ))}
                {reading.reviews ? [
                  { measure: reading.reviews.adherence, extra: '' },
                  { measure: reading.reviews.coverage, extra: ` ${uncoveredWords(reading.reviews.coverage)}` },
                ].map(({ measure, extra }) => {
                  const words = reviewMeasureWords(measure);
                  return (
                    <li key={measure.id} id={anchor(`measure-${measure.id}`)} tabIndex={-1} data-testid={`measure-${measure.id}`}>
                      <span className="reading-headline"><Meter ratio={measure.value} />{words.headline}</span>
                      <Method narrow={narrow} testId={`reading-method-${measure.id}-${projectId}`}>{words.detail}{extra}</Method>
                    </li>
                  );
                }) : <li data-testid="measure-reviews-unavailable">{REVIEWS_UNAVAILABLE}</li>}
              </ul>
            ) : (
              <div className="table-scroll">
                <table aria-label="Misure">
                  <thead><tr><th scope="col">Misura</th><th scope="col">Valore</th><th scope="col">Denominatore</th><th scope="col">Non misurati</th><th scope="col">Numerosità</th><th scope="col">Versione</th><th scope="col">Lungo la roadmap</th><th scope="col">Già dimostrati</th></tr></thead>
                  <tbody>
                    {reading.measures.map((measure) => (
                      <tr key={measure.id}>
                        <th scope="row">{measureNames[measure.id] ?? measure.id}</th><td>{notAssessable(measure) ? 'non valutabile' : measure.value}</td><td>{measure.denominator.value}</td>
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
              </div>
            )}
            {presentation === 'table' && <p className="reading-lede" data-testid="coverage-targets">{reading.reviews ? uncoveredWords(reading.reviews.coverage) : REVIEWS_UNAVAILABLE}</p>}
          </div>
          <div className="reading-grid">
            <div className="reading-block">
              <h4 id={anchor('padronanza')} tabIndex={-1}>Padronanza corrente</h4>
              {reading.currentMastery.length > 0 && (() => {
                const order = ['mastered', 'learning', 'to_reconfirm', 'unseen'] as const;
                const tones: Record<(typeof order)[number], ChartTone> = { mastered: 'success', learning: 'info', to_reconfirm: 'warning', unseen: 'muted' };
                const counts = order.map((state) => ({ state, value: reading.currentMastery.filter((target) => target.state === state).length }));
                return (
                  <div className="chart-block">
                    <StackChart parts={counts.map(({ state, value }) => ({ value, tone: tones[state] }))}
                      label={`Padronanza corrente su ${reading.currentMastery.length} obiettivi: ${counts.map(({ state, value }) => `${masteryWords[state]} ${value}`).join(', ')}.`} />
                    <p className="chart-legend" aria-hidden="true">
                      {counts.filter(({ value }) => value > 0).map(({ state, value }) => <span key={state} data-tone={tones[state]}>{masteryWords[state]} {value}</span>)}
                    </p>
                  </div>
                );
              })()}
              <ul className="reading-list reading-scroll" aria-label="Padronanza corrente">
                {reading.currentMastery.map((target) => (
                  <li key={target.targetId}>Obiettivo {target.targetId}, revisione {target.revision}: <Badge tone={masteryTones[target.state]}>{masteryWords[target.state]}</Badge>.</li>
                ))}
              </ul>
            </div>
            <div className="reading-block">
              <h4 id={anchor('ricordo')} tabIndex={-1}>Ricordo osservato</h4>
              <ul className="reading-list reading-scroll" aria-label="Ricordo osservato per nodo">
                {reading.observedRecall.byConcept.map((concept) => (
                  <li key={concept.conceptId}>
                    <span className="reading-headline">Nodo {concept.conceptId}: {concept.verifiedTargets.length} obiettivi verificati su {concept.learnedTargets} appresi{concept.partial ? ' (copertura parziale)' : ''}.</span>
                    <span className="reading-meta">{concept.verifiedTargets.map((target) => ` ${target.targetId}: ${target.success ? 'ricordato' : 'non ricordato'} il ${day(target.at)}.`).join('')}</span>
                  </li>
                ))}
              </ul>
              {reading.observedRecall.notLearned.length > 0 && (
                <p className="reading-lede">Richiami su obiettivi non ancora appresi, fuori dal conteggio:{reading.observedRecall.notLearned.map((target) => ` ${target.targetId} ${target.success ? 'ricordato' : 'non ricordato'} il ${day(target.at)}.`).join('')}</p>
              )}
            </div>
          </div>
          <VelocitySection velocity={reading.velocity} presentation={presentation} anchor={anchor('velocita')}
            uncounted={uncountedMilestones(reading.history.targets, reading.period.from, reading.velocity.firstMilestone.completed)} />
          {reading.reviews ? <ReviewsSection reviews={reading.reviews} anchors={{ plan: anchor('piano'), comeback: anchor('ritorno') }} /> : <p className="reading-lede">{REVIEWS_UNAVAILABLE}</p>}
          <div className="reading-block">
            <h4 id={anchor('ritenzione')} tabIndex={-1}>Ritenzione</h4>
            <p className="reading-lede">La quota riguarda i richiami nel periodo. Più richiami possono riguardare lo stesso obiettivo.</p>
            <p className="reading-lede">Alla fine del periodo conta il tempo dall’ultima prova valida sulla versione corrente. Una finestra chiusa senza una nuova prova non è un errore. Obiettivi senza una prima misura: {reading.retention.withoutObservation}.</p>
            {reading.retention.windows.some((window) => window.status === 'assessable') ? (
              <ColumnsChart max={100} label={`Ritenzione per finestra: ${reading.retention.windows.map((window) => `circa ${window.days} giorni, ${window.status === 'assessable' ? `${percent(window.rate)} (${window.successes} su ${window.denominator.value})` : 'non valutabile'}`).join('; ')}.`}
                columns={reading.retention.windows.map((window) => ({
                  key: window.id, value: window.status === 'assessable' ? Math.round(window.rate * 100) : null,
                  display: window.status === 'assessable' ? percent(window.rate) : '—', caption: `~${window.days} g`, tone: 'success' as const,
                }))} />
            ) : <p className="chart-note">{RETENTION_NOTE}</p>}
            {presentation === 'words' ? (
              <ul className="reading-list reading-rows" aria-label="Ritenzione">
                {reading.retention.windows.map((window) => {
                  const words = retentionWords(window, bounds);
                  return (
                    <li key={window.id} id={anchor(`retention-${window.days}`)} tabIndex={-1} data-testid={`retention-${window.days}`}>
                      <span className="reading-headline">
                        <Meter ratio={window.status === 'assessable' ? window.rate : null} />{words.headline} {coverageWords(window)}
                        <span className="retention-age">{intervalWords(window)}</span>
                      </span>
                      <Method narrow={narrow} testId={`reading-method-retention-${window.days}-${projectId}`}>{words.detail}</Method>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <div className="table-scroll retention-table">
                <table aria-label="Ritenzione">
                  <thead><tr><th scope="col">Finestra</th><th scope="col">Esito</th><th scope="col">Riusciti</th><th scope="col">Non riusciti</th><th scope="col">Quota</th><th scope="col">Denominatore</th><th scope="col">Numerosità</th><th scope="col">Ritardi effettivi</th><th scope="col">Obiettivi distinti</th><th scope="col">Dall’ultima prova</th><th scope="col">Fuori dal conteggio</th><th scope="col">Versione</th><th scope="col">Definizione</th></tr></thead>
                  <tbody>
                    {reading.retention.windows.map((window) => (
                      <tr key={window.id}>
                        <th scope="row">Circa {window.days} giorni ({window.minDays}–{window.maxDays})</th>
                        <td>{window.status === 'assessable' ? 'valutabile' : 'non valutabile'}</td>
                        <td>{window.successes ?? '—'}</td><td>{window.failures ?? '—'}</td><td>{window.status === 'assessable' ? `${Math.round(window.rate * 100)}%` : '—'}</td>
                        <td>{window.denominator.value}</td><td>{window.sampleSize}</td><td>{delayList(window.observedDelaysDays, bounds)}</td>
                        <td>{coverageWords(window)}</td><td className="prose-cell">{intervalWords(window)}</td>
                        <td className="prose-cell">{excludedWords(window)}</td><td>{window.version}</td><td className="prose-cell">{definitionWords(window)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <p className="reading-lede" data-testid="retention-outside">Richiami fuori dalle finestre: {reading.retention.outsideWindows.observedDelaysDays.length} (ritardi: {delayList(reading.retention.outsideWindows.observedDelaysDays, bounds)}).</p>
            <p className="reading-lede">Al prossimo ripasso, prima di guardare la soluzione, prova a spiegare la regola e quando non vale. Poi confronta la risposta con quello che pensavi di ricordare.</p>
          </div>
          <div className="reading-block">
            <h4 id={anchor('fsrs')} tabIndex={-1}>Stima FSRS</h4>
            <p className="reading-lede">È una stima del modello di memoria, non un ricordo osservato.</p>
            <ul className="reading-list reading-scroll reading-columns" aria-label="Stima FSRS">
              {reading.fsrs.length === 0 && <li>Nessuna stima: memoria sconosciuta.</li>}
              {reading.fsrs.map((memory) => <li key={`${memory.targetId}-${memory.targetRevision}`}>Obiettivo {memory.targetId}, revisione {memory.targetRevision}: {memory.dueAt ? `prossimo ripasso stimato il ${day(memory.dueAt)}` : 'memoria sconosciuta'}.</li>)}
            </ul>
          </div>
        </>
      )}
      <ProgressComparisonPanel projectId={projectId} topic={topic} />
    </Card>
  );
}
