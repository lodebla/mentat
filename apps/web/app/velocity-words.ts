import type { PersonalProgressReading } from '@mentat/contract';

export const day = (iso: string) => new Date(iso).toLocaleDateString('it-IT', { timeZone: 'UTC' });
export type Velocity = PersonalProgressReading['velocity'];
const figure = (value: number) => String(Math.round(value * 10) / 10).replace('.', ',');
const attemptsWords = (count: number) => `${count} ${count === 1 ? 'tentativo reale' : 'tentativi reali'}`;
const daysWords = (value: number) => `${figure(value)} ${value === 1 ? 'giorno' : 'giorni'} di calendario`;
/** The medians of the first milestone, or «non valutabile» without a completed case: neither zero nor a good result. */
export const medianWords = ({ completed }: Velocity['firstMilestone']) => completed.sampleSize === 0
  ? 'Mediane non valutabili: nessun target appreso lungo il percorso con tentativi osservati.'
  : `Mediana dei tentativi: ${figure(completed.medianAttempts!)}; mediana dei giorni di calendario dal primo tentativo alla prima milestone: ${figure(completed.medianCalendarDays!)}.`;
export const caseWords = (entry: Velocity['firstMilestone']['completed']['cases'][number]) => `Target ${entry.targetId} (concetto ${entry.conceptId ?? '—'}, revisione ${entry.revision}, livello richiesto ${entry.requiredLevel ?? '—'}): appreso il ${day(entry.learnedAt)}`
  + ` dopo ${attemptsWords(entry.attempts)} e ${daysWords(entry.calendarDays)}${entry.origin === 'demonstrated' ? ', già dimostrato in un pretest o in un test-out, fuori dalla mediana' : ''}.`;
export const inProgressWords = (entry: Velocity['firstMilestone']['inProgress'][number]) => `Target ${entry.targetId} (concetto ${entry.conceptId ?? '—'}, revisione ${entry.revision}, livello richiesto ${entry.requiredLevel}): in corso, `
  + (entry.faced ? `${attemptsWords(entry.attempts)}, il primo il ${day(entry.firstAttemptAt!)}, ${daysWords(entry.calendarDaysSoFar!)} trascorsi.` : 'non ancora iniziato, 0 tentativi reali.');


/** The first milestones of the period with no measurable attempt, by origin, named so they stay readable after a contest or a patch (I24). */
export interface UncountedMilestones { readonly demonstrated: readonly string[]; readonly path: readonly string[] }

/**
 * The first milestones of the period with no case of the speed reading, from the history of the same reading: the earliest milestone of
 * each target, when it falls in the period.
 */
export function uncountedMilestones(history: readonly { targetId: string; learnedAt: string; origin: 'path' | 'demonstrated' }[], from: string, completed: Velocity['firstMilestone']['completed']): UncountedMilestones {
  const measured = new Set(completed.cases.map(({ targetId }) => targetId));
  const first = new Map<string, (typeof history)[number]>();
  for (const fact of history) if (!first.has(fact.targetId) || fact.learnedAt < first.get(fact.targetId)!.learnedAt) first.set(fact.targetId, fact);
  const uncounted = [...first.values()].filter(({ targetId, learnedAt }) => learnedAt >= from && !measured.has(targetId));
  return {
    demonstrated: uncounted.filter(({ origin }) => origin === 'demonstrated').map(({ targetId }) => targetId),
    path: uncounted.filter(({ origin }) => origin === 'path').map(({ targetId }) => targetId),
  };
}

const named = (targetIds: readonly string[]) => targetIds.length === 0 ? '' : ` (target ${targetIds.join(', ')})`;

/**
 * The first milestones of the period in words: the cases whose attempts could be counted, then what could not be: a milestone stays a
 * milestone when its only pass was contested afterwards, and a demonstration is counted apart whether or not an attempt is measurable.
 * «None» is said only when there is none. `uncounted` names the targets of the milestones without a case.
 */
export function milestoneLines(completed: Velocity['firstMilestone']['completed'], uncounted: UncountedMilestones = { demonstrated: [], path: [] }): string[] {
  if (completed.firstMilestones === 0) return ['Nessun target appreso per la prima volta nel periodo.'];
  const lines = completed.cases.map(caseWords);
  const measured = completed.cases.filter(({ origin }) => origin === 'demonstrated').length;
  if (completed.demonstrated > measured) lines.push(`${completed.demonstrated - measured} già dimostrat${completed.demonstrated - measured === 1 ? 'o' : 'i'}${named(uncounted.demonstrated)} in un pretest o in un test-out, senza tentativi misurabili, fuori dalla mediana.`);
  // A demonstration with no measurable attempt is in the unmeasured total too, but it has its own line above.
  const others = completed.unmeasured.count - Math.max(0, completed.demonstrated - measured);
  if (others > 0) {
    lines.push(`${others} ${others === 1 ? 'prima milestone senza tentativi misurabili' : 'prime milestone senza tentativi misurabili'}${named(uncounted.path)}: la milestone resta, ma i suoi tentativi non si possono contare (${completed.unmeasured.description.replace(/\.$/, '').toLowerCase()}).`);
  }
  return lines;
}
