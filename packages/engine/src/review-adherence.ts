import { reconstructMemory, type MemoryObservation, type MemorySchedulerPolicy } from './memory';
import type { TargetLearnedConcession } from './progress';
import type { VersionInForce } from './progress-reading';

/**
 * Return, adherence to the review plan and coverage of the real need (Iterazione spec, «Ritorno» and «Review completate», I18). Three
 * separate readings: an uncompleted review is never a failed recall, and an FSRS deadline is never a plan. Pure and deterministic: every
 * value comes from the historical daily plans, the persisted memory observations, the session facts and the injected `now`.
 */

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;

/** Published definitions are never rewritten: a change is a new version. */
export const REVIEW_READING_DEFINITIONS = Object.freeze({
  adherence: Object.freeze({
    id: 'review_adherence', version: 'review-adherence-v1', introducedAt: '2026-11-24T00:00:00.000Z',
    definition: 'Adesione alle sessioni: review completate rispetto a quelle proposte dal piano di ciascun giorno del periodo, come era stato proposto quel giorno. Una ripianificazione successiva non riscrive i giorni passati; una review fatta fuori dal piano non alza l’adesione; lo stesso target proposto in due giorni conta due volte. Le review di oggi non ancora avviate non sono ancora osservabili; una review di oggi già avviata si legge com’è ora. Una review non completata non è un richiamo fallito.',
    denominator: 'Review proposte dai piani storici dei giorni del periodo, già osservabili.',
    unmeasured: 'Review di oggi non ancora avviate (non ancora osservabili) e review con la risposta ancora in valutazione o con una valutazione non riuscita: né completate né mancate.',
  }),
  coverage: Object.freeze({
    id: 'review_coverage', version: 'review-coverage-v1', introducedAt: '2026-11-24T00:00:00.000Z',
    definition: 'Copertura del bisogno reale: target scaduti secondo la stima FSRS o da riconfermare su una revisione nuova durante il periodo, mostrati o no da un piano, e quanti di essi sono stati effettivamente verificati dopo la scadenza ed entro la fine del periodo. Le scadenze non servite restano nel denominatore. La scadenza FSRS non è il piano di review.',
    denominator: 'Bisogni di verifica (scadenze FSRS e riconferme) aperti nel periodo, serviti o no.',
    unmeasured: 'Bisogni chiusi da una nuova revisione o dalla rimozione del target prima di una verifica: non sono mancati, passano alla riconferma o escono dalla roadmap.',
  }),
  return: Object.freeze({
    version: 'return-v1',
    definition: 'Ritorno del learner, su tutti i suoi progetti: almeno una sessione iniziata fra il secondo e il settimo giorno dalla prima, cioè fra 24 e 168 ore dopo la prima sessione; sessioni per settimana in blocchi di 7 giorni dalla prima. Una sessione è l’avvio o la ripresa di una sessione di studio o di review, oppure lo studio effettivo ripreso dopo almeno un’ora senza attività, anche nella sessione rimasta attiva. Finché la prima settimana non è finita e non c’è un ritorno, non è ancora osservabile.',
  }),
});

/** Study resumed after this long without any start or activity is a new session, even in the session still active. */
export const RETURN_SESSION_GAP_MS = 60 * 60_000;

export interface ReturnReading {
  readonly version: string;
  readonly definition: string;
  readonly firstSessionAt: string | null;
  /** Sessions per week, in 7-day blocks counted from the first session up to the reading's end. */
  readonly sessionsPerWeek: readonly number[];
  /** At least one session between the second and the seventh day after the first one. */
  readonly returnedInFirstWeek: 'yes' | 'no' | 'not_yet_observable' | 'no_sessions';
}

/**
 * The learner's return as observable at `at`. `starts` are the explicit starts and resumptions of sessions, each a session; `activities`
 * are the effective study activities, a session of their own when they come after `RETURN_SESSION_GAP_MS` without any start or activity.
 */
export function measureReturn(input: { readonly starts: readonly string[]; readonly activities: readonly string[] }, at: string): ReturnReading {
  const { version, definition } = REVIEW_READING_DEFINITIONS.return;
  const end = Date.parse(at);
  const events = [...input.starts.map((instant) => ({ at: Date.parse(instant), start: true })), ...input.activities.map((instant) => ({ at: Date.parse(instant), start: false }))]
    .filter((event) => event.at <= end).sort((left, right) => left.at - right.at || Number(right.start) - Number(left.start));
  const starts = events.filter((event, index) => event.start || index === 0 || event.at - events[index - 1]!.at >= RETURN_SESSION_GAP_MS).map((event) => event.at);
  const first = starts[0];
  if (first === undefined) return { version, definition, firstSessionAt: null, sessionsPerWeek: [], returnedInFirstWeek: 'no_sessions' };
  const returned = starts.some((start) => start - first >= DAY_MS && start - first < WEEK_MS);
  const weeks = Math.floor((end - first) / WEEK_MS) + 1;
  const sessionsPerWeek = Array.from({ length: weeks }, (_, week) => starts.filter((start) => Math.floor((start - first) / WEEK_MS) === week).length);
  return {
    version, definition, firstSessionAt: new Date(first).toISOString(), sessionsPerWeek,
    returnedInFirstWeek: returned ? 'yes' : end - first < WEEK_MS ? 'not_yet_observable' : 'no',
  };
}

/** A measure of the review reading: a share with its denominator, never a count of failures. */
export interface ReviewMeasure {
  readonly id: string;
  readonly version: string;
  readonly introducedAt: string;
  readonly definition: string;
  /** Null when the denominator is zero: not evaluable, neither zero nor full. */
  readonly value: number | null;
  readonly denominator: { readonly description: string; readonly value: number };
  readonly sampleSize: number;
  readonly unmeasured: { readonly count: number; readonly description: string };
  readonly period: { readonly from: string; readonly to: string };
}

/** One day of the historical plan for the project, as proposed that day: a later replanning never rewrites it. */
export interface HistoricalPlanDay {
  readonly planDay: string;
  /** The plan version the day's proposal comes from: the one started, or the last one of the day if none was. */
  readonly planVersion: number;
  readonly proposedTargetIds: readonly string[];
  /** Targets the day's review session evaluated. */
  readonly completedTargetIds: readonly string[];
  /** Targets the day's review session answered whose evaluation is pending or broke. */
  readonly evaluatingTargetIds: readonly string[];
  /** The day is still today in the plan's time zone. */
  readonly today: boolean;
  /** The learner started the day's review. */
  readonly started: boolean;
}

export interface ReviewPlanDayReading {
  readonly planDay: string;
  readonly planVersion: number;
  readonly proposedTargetIds: readonly string[];
  readonly completedTargetIds: readonly string[];
  readonly notCompletedTargetIds: readonly string[];
  readonly evaluatingTargetIds: readonly string[];
  /** Today's proposals of a review not started yet: neither done nor missed. */
  readonly notYetObservableTargetIds: readonly string[];
}

const sortedSet = (values: Iterable<string>) => [...new Set(values)].sort();

function reviewMeasure(definition: { id: string; version: string; introducedAt: string; definition: string; denominator: string; unmeasured: string }, values: { done: number; total: number; unmeasured: number }, period: { from: string; to: string }): ReviewMeasure {
  return {
    id: definition.id, version: definition.version, introducedAt: definition.introducedAt, definition: definition.definition,
    value: values.total === 0 ? null : values.done / values.total,
    denominator: { description: definition.denominator, value: values.total }, sampleSize: values.total,
    unmeasured: { count: values.unmeasured, description: definition.unmeasured }, period: { from: period.from, to: period.to },
  };
}

/** Adherence over the historical daily plans of the period: only the reviews each day's plan proposed count. */
export function measurePlanAdherence(plan: readonly HistoricalPlanDay[], period: { readonly from: string; readonly to: string }): { readonly adherence: ReviewMeasure; readonly days: readonly ReviewPlanDayReading[] } {
  const days = [...plan].sort((left, right) => left.planDay.localeCompare(right.planDay)).map((day): ReviewPlanDayReading => {
    const proposedTargetIds = sortedSet(day.proposedTargetIds);
    const proposed = new Set(proposedTargetIds);
    const completed = new Set(day.completedTargetIds.filter((targetId) => proposed.has(targetId)));
    const evaluating = new Set(day.evaluatingTargetIds.filter((targetId) => proposed.has(targetId) && !completed.has(targetId)));
    const rest = proposedTargetIds.filter((targetId) => !completed.has(targetId) && !evaluating.has(targetId));
    const open = day.today && !day.started;
    return {
      planDay: day.planDay, planVersion: day.planVersion, proposedTargetIds,
      completedTargetIds: sortedSet(completed), evaluatingTargetIds: sortedSet(evaluating),
      notCompletedTargetIds: open ? [] : rest, notYetObservableTargetIds: open ? rest : [],
    };
  });
  const done = days.reduce((sum, day) => sum + day.completedTargetIds.length, 0);
  return {
    adherence: reviewMeasure(REVIEW_READING_DEFINITIONS.adherence, {
      done, total: done + days.reduce((sum, day) => sum + day.notCompletedTargetIds.length, 0),
      unmeasured: days.reduce((sum, day) => sum + day.evaluatingTargetIds.length + day.notYetObservableTargetIds.length, 0),
    }, period),
    days,
  };
}

/** A deadline of the FSRS estimate after a memory observation, and the next observation on the same revision, if any. */
export interface DueEpisode {
  readonly targetId: string;
  readonly targetRevision: string;
  readonly dueAt: string;
  readonly nextObservationAt: string | null;
}

/** V14: a memory snapshot as the adherence reads it: the target revision, its sequence and instant, the evidences it rested on, its due date. */
export interface RecordedDeadline {
  readonly targetId: string;
  readonly targetRevision: string;
  readonly sequence: number;
  readonly recordedAt: string;
  readonly supportEvidenceIds: readonly string[];
  /** Null when the snapshot was not scheduled. */
  readonly dueAt: string | null;
}

/**
 * The FSRS deadlines the memory of each target had over time: after every valid memory observation, the estimate as it stood then. A
 * deadline the learner anticipated (the next observation came before it) never became a need.
 *
 * V14: where snapshots (`recorded`) rested on exactly the valid observations up to this one, the due date is read rather than
 * recalculated, so a later library or policy never rewrites a past deadline: the first such snapshot (the one of its time), moved by a
 * later one (a policy migration) only while its deadline was still open when that one was recorded. Otherwise (an evidence contested,
 * invalidated or evaluated late since then, as V10 reads them) it is recalculated with the policy in force when the observation was
 * recorded (`policyOf`).
 */
export async function memoryDueEpisodes(
  observations: readonly MemoryObservation[],
  policyOf: (observation: MemoryObservation) => MemorySchedulerPolicy,
  recorded: readonly RecordedDeadline[] = [],
): Promise<DueEpisode[]> {
  const supportKey = (targetId: string, targetRevision: string, evidenceIds: readonly string[]) => [targetId, targetRevision, ...[...evidenceIds].sort()].join('\u0000');
  const snapshots = new Map<string, RecordedDeadline[]>();
  for (const snapshot of [...recorded].sort((left, right) => left.sequence - right.sequence)) {
    const key = supportKey(snapshot.targetId, snapshot.targetRevision, snapshot.supportEvidenceIds);
    snapshots.set(key, [...(snapshots.get(key) ?? []), snapshot]);
  }
  const byRevision = new Map<string, MemoryObservation[]>();
  for (const observation of observations) {
    if (observation.validity !== 'active' || observation.rating === null || observation.afterClarification) continue;
    const key = `${observation.targetId}\u0000${observation.targetRevision}`;
    byRevision.set(key, [...(byRevision.get(key) ?? []), observation]);
  }
  const episodes: DueEpisode[] = [];
  for (const group of byRevision.values()) {
    const ordered = [...group].sort((left, right) => Date.parse(left.answeredAt) - Date.parse(right.answeredAt) || left.answerSequence - right.answerSequence);
    for (const [index, observation] of ordered.entries()) {
      const support = ordered.slice(0, index + 1);
      const matching = snapshots.get(supportKey(observation.targetId, observation.targetRevision, support.map(({ id }) => id))) ?? [];
      let dueAt: string | null;
      if (matching.length > 0) {
        dueAt = matching[0]!.dueAt;
        for (const later of matching.slice(1)) {
          if (dueAt !== null && Date.parse(dueAt) <= Date.parse(later.recordedAt)) break;
          dueAt = later.dueAt;
        }
      } else {
        const { memory } = await reconstructMemory({ targetId: observation.targetId, targetRevision: observation.targetRevision, observations: support }, policyOf(observation));
        dueAt = memory.status === 'scheduled' ? memory.dueAt : null;
      }
      if (dueAt === null) continue;
      const next = ordered[index + 1]?.answeredAt ?? null;
      if (next !== null && Date.parse(next) < Date.parse(dueAt)) continue;
      episodes.push({ targetId: observation.targetId, targetRevision: observation.targetRevision, dueAt, nextObservationAt: next });
    }
  }
  return episodes;
}

/** A target that needed a check, whether or not any plan or screen showed it. */
export interface ReviewNeed {
  readonly targetId: string;
  readonly reason: 'due' | 'reconfirm';
  readonly neededAt: string;
  /** When the target was actually checked after `neededAt`, if it was. */
  readonly verifiedAt?: string;
  /** When a new revision or the removal of the target ended the need. */
  readonly closedAt?: string;
}

/** An answer as the reconfirmation of a revised target reads it. */
export interface CheckObservation {
  readonly targetId: string;
  readonly targetRevision: string;
  readonly answeredAt: string;
  readonly level: number;
  readonly validity: string;
  readonly afterClarification: boolean;
}

/** The first instant after `at` from which the target no longer has this revision in the roadmap in force. */
function closedAfter(versions: readonly VersionInForce[], targetId: string, revision: string, at: string): string | undefined {
  return versions.find(({ roadmap, since }) => since > at && roadmap.targets.find(({ id }) => id === targetId)?.revision !== revision)?.since;
}

/**
 * The real need of the project's history: every FSRS deadline of the revision in force, and every learned target a new revision asks to
 * reconfirm, from the roadmap version that revised it. Neither depends on what a plan proposed.
 */
export function reviewNeeds(input: {
  readonly versions: readonly VersionInForce[];
  readonly dueEpisodes: readonly DueEpisode[];
  readonly targetLearned: readonly TargetLearnedConcession[];
  readonly observations: readonly CheckObservation[];
}): ReviewNeed[] {
  const { versions } = input;
  const needs: ReviewNeed[] = [];
  for (const episode of input.dueEpisodes) {
    const inForce = versions.find(({ since, until }) => since <= episode.dueAt && (until === null || episode.dueAt < until));
    if (inForce?.roadmap.targets.find(({ id }) => id === episode.targetId)?.revision !== episode.targetRevision) continue;
    const closedAt = closedAfter(versions, episode.targetId, episode.targetRevision, episode.dueAt);
    needs.push({
      targetId: episode.targetId, reason: 'due', neededAt: episode.dueAt,
      ...(episode.nextObservationAt !== null ? { verifiedAt: episode.nextObservationAt } : {}), ...(closedAt ? { closedAt } : {}),
    });
  }
  const checks = [...input.observations].filter(({ validity, afterClarification }) => validity === 'active' && !afterClarification)
    .sort((left, right) => left.answeredAt.localeCompare(right.answeredAt));
  for (const [index, version] of versions.entries()) {
    const previous = versions[index - 1];
    if (!previous) continue;
    for (const target of version.roadmap.targets) {
      const before = previous.roadmap.targets.find(({ id }) => id === target.id);
      if (!before || before.revision === target.revision) continue;
      if (!input.targetLearned.some(({ targetId, grantedAt }) => targetId === target.id && grantedAt <= version.since)) continue;
      const verifiedAt = checks.find((check) => check.targetId === target.id && check.targetRevision === target.revision && check.level >= target.requiredLevel && check.answeredAt >= version.since)?.answeredAt;
      const closedAt = closedAfter(versions, target.id, target.revision, version.since);
      needs.push({ targetId: target.id, reason: 'reconfirm', neededAt: version.since, ...(verifiedAt ? { verifiedAt } : {}), ...(closedAt ? { closedAt } : {}) });
    }
  }
  return needs;
}

export type CoverageReading = ReviewMeasure & {
  readonly needTargetIds: readonly string[];
  /** Targets whose every need of the period was covered. */
  readonly verifiedTargetIds: readonly string[];
  /** Targets with a need still open at the end of the period, even if an earlier need of theirs was covered: never in both lists. */
  readonly notVerifiedTargetIds: readonly string[];
  readonly byReason: Readonly<Record<ReviewNeed['reason'], { readonly needs: number; readonly verified: number }>>;
};

/**
 * Coverage of the needs open at some moment of the period, read up to its end or to `now` if it is still open: a need is covered when
 * the target was checked after it and by the end of the period. Unserved deadlines stay in the denominator.
 */
export function measureNeedCoverage(needs: readonly ReviewNeed[], period: { readonly from: string; readonly to: string }, now: string): CoverageReading {
  const horizon = period.to < now ? period.to : now;
  const covered: ReviewNeed[] = [];
  const open: ReviewNeed[] = [];
  let closed = 0;
  for (const need of needs) {
    // A check after a new revision ended the need is the reconfirmation's, not this need's.
    const verifiedAt = need.verifiedAt !== undefined && (need.closedAt === undefined || need.verifiedAt <= need.closedAt) ? need.verifiedAt : undefined;
    const end = [verifiedAt, need.closedAt].filter((value): value is string => value !== undefined).sort()[0];
    if (need.neededAt > horizon || (end !== undefined && end < period.from)) continue;
    if (verifiedAt !== undefined && verifiedAt <= period.to) covered.push(need);
    else if (need.closedAt !== undefined && need.closedAt <= horizon) closed += 1;
    else open.push(need);
  }
  const byReason = (reason: ReviewNeed['reason']) => ({
    needs: [...covered, ...open].filter((need) => need.reason === reason).length, verified: covered.filter((need) => need.reason === reason).length,
  });
  const uncovered = new Set(open.map(({ targetId }) => targetId));
  return {
    ...reviewMeasure(REVIEW_READING_DEFINITIONS.coverage, { done: covered.length, total: covered.length + open.length, unmeasured: closed }, period),
    needTargetIds: sortedSet([...covered, ...open].map(({ targetId }) => targetId)),
    verifiedTargetIds: sortedSet(covered.map(({ targetId }) => targetId).filter((targetId) => !uncovered.has(targetId))),
    notVerifiedTargetIds: sortedSet(uncovered),
    byReason: { due: byReason('due'), reconfirm: byReason('reconfirm') },
  };
}

export interface ReviewReading {
  readonly adherence: ReviewMeasure;
  readonly coverage: CoverageReading;
  /** The historical plan of every day of the period with a proposal for the project. */
  readonly days: readonly ReviewPlanDayReading[];
  /** The learner's return, across every project of the account. */
  readonly return: ReturnReading;
}

export function calculateReviewReading(input: {
  readonly now: Date;
  readonly period: { readonly from: string; readonly to: string };
  readonly planDays: readonly HistoricalPlanDay[];
  readonly needs: readonly ReviewNeed[];
  readonly sessions: { readonly starts: readonly string[]; readonly activities: readonly string[] };
}): ReviewReading {
  const now = input.now.toISOString();
  const { adherence, days } = measurePlanAdherence(input.planDays, input.period);
  return {
    adherence,
    coverage: measureNeedCoverage(input.needs, input.period, now),
    days,
    return: measureReturn(input.sessions, input.period.to < now ? input.period.to : now),
  };
}
