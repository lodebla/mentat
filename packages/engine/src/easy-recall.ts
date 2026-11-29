/**
 * I19: the next recall of the fast answers declared easy against the others at equal intervals (Iterazione, storia 37; ticket 13 Q6). Data for a
 * future decision on `Easy`: nothing here changes a rating, a schedule or the FSRS policy. Recall only: the Reviewer's criteria, versions and the
 * Elo calibration never enter it.
 */

export const EASY_RECALL_COMPARISON_VERSION = 'easy-recall-v1';
/** Bounds in days of the intervals compared, `[from, to)`. An interval beyond the last bound has no comparable interval. */
export const EASY_RECALL_INTERVAL_BOUNDS: readonly number[] = [0, 1, 2, 4, 7, 14, 30, 60, 120, 240, 480, 730];
const DAY_MS = 86_400_000;

/** The labels of the tester view: three readings of memory and plan, three difficulties, never one for another. */
export const TESTER_MEMORY_LABELS = {
  fsrsStatus: 'Stato della memoria (FSRS)',
  fsrsDueAt: 'Scadenza della memoria (FSRS)',
  plannedFor: 'Giorno proposto dal piano di review',
  exerciseEloDifficulty: "Difficoltà Elo dell'esercizio",
  memoryFsrsDifficulty: 'Difficoltà FSRS della memoria',
  perceivedDifficulty: 'Difficoltà percepita dal learner',
} as const;

export type EasyRecallGroup = 'fast_easy' | 'others';
/** Why FSRS does not count an answer: the reconstruction's rule (an invalid evidence, an answer after a clarification, no rating). */
export type EasyRecallUncounted = 'invalid_evidence' | 'after_clarification' | 'not_measured';
export type EasyRecallExclusion = EasyRecallUncounted | 'uncounted_answer_between' | 'no_next_recall' | 'revision_changed' | 'no_comparable_interval';
/** Below this many answers in either group an interval says its sample is small (initial value, not calibrated). */
export const EASY_RECALL_MIN_SAMPLE = 5;

/** An answer with an evidence, in the terms of the comparison. */
export interface EasyRecallAnswer {
  readonly exerciseId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly answeredAt: string;
  /** Order of evaluation, for answers given at the same instant (as the memory reconstruction orders them). */
  readonly sequence: number;
  /** From the administration to the delivery of the answer, on the injected clock. */
  readonly responseSeconds: number;
  readonly perceivedDifficulty: string | null;
  readonly level: number;
  readonly exerciseType: string | null;
  /** The item's estimated duration, when it has one. */
  readonly estimatedDurationSeconds: number | null;
  /** The FSRS scheduler policy the answer's evidence was rated under. */
  readonly policyVersion: string | null;
  /** Null when FSRS counts the answer; otherwise why it does not. */
  readonly uncounted: EasyRecallUncounted | null;
  /** Its own recall outcome: what it says as the next recall of the answer before it. */
  readonly recalled: boolean;
}

export interface EasyRecallObservation {
  readonly exerciseId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: number;
  readonly exerciseType: string | null;
  readonly policyVersion: string | null;
  readonly group: EasyRecallGroup;
  /** «Fast» was measured against the item's estimated duration, or against the declared seconds because the item has no estimate. */
  readonly fastBasis: 'estimated_duration' | 'fallback_seconds';
  readonly fastLimitSeconds: number;
  readonly intervalDays: number;
  readonly recalled: boolean;
  /** The answer that is the next recall. */
  readonly recallExerciseId: string;
}

/** One interval of one level and one policy: levels and policies are never mixed in a difference. */
export interface EasyRecallInterval {
  readonly level: number;
  readonly policyVersion: string | null;
  readonly days: readonly [number, number];
  readonly fastEasy: { readonly n: number; readonly recalled: number };
  readonly others: { readonly n: number; readonly recalled: number };
  /** Both groups are there: only then a difference. */
  readonly comparable: boolean;
  /** Recall rate of the fast and easy answers minus that of the others, in the same interval; null when not comparable. */
  readonly difference: number | null;
  /** A group has fewer than `minSample` answers: the difference is not reliable. */
  readonly smallSample: boolean;
}

export interface EasyRecallComparison {
  readonly version: typeof EASY_RECALL_COMPARISON_VERSION;
  readonly fastDurationFactor: number;
  readonly fastAnswerSeconds: number;
  readonly minSample: number;
  readonly definition: { readonly fastEasy: string; readonly others: string; readonly comparableInterval: string };
  /** Only the intervals with at least one observation, by level, policy and days. */
  readonly intervals: readonly EasyRecallInterval[];
  readonly observations: readonly EasyRecallObservation[];
  readonly excluded: readonly { readonly exerciseId: string; readonly targetId: string; readonly reason: EasyRecallExclusion }[];
}

export interface EasyRecallSettings {
  /** «Fast» = delivered within this share of the item's estimated duration. */
  readonly fastDurationFactor: number;
  /** Fallback when the item has no estimated duration, declared on each observation that uses it. */
  readonly fastAnswerSeconds: number;
}

const order = (left: EasyRecallAnswer, right: EasyRecallAnswer) => Date.parse(left.answeredAt) - Date.parse(right.answeredAt) || left.sequence - right.sequence || left.exerciseId.localeCompare(right.exerciseId);

export function easyRecallDefinition(settings: EasyRecallSettings): EasyRecallComparison['definition'] {
  const bounds = EASY_RECALL_INTERVAL_BOUNDS.slice(1).map((to, index) => `[${EASY_RECALL_INTERVAL_BOUNDS[index]}, ${to})`).join(', ');
  const share = `${Math.round(settings.fastDurationFactor * 100)}%`;
  return {
    fastEasy: `Risposte veloci e dichiarate facili: consegnate entro il ${share} della durata stimata dell'esercizio (entro ${settings.fastAnswerSeconds} secondi se l'esercizio non ha una stima) e con difficoltà percepita «facile».`,
    others: `Tutte le altre risposte: più lente di quel limite, oppure con un'altra difficoltà percepita o nessuna.`,
    comparableInterval: `Giorni fra la risposta e il richiamo successivo che FSRS conta, sullo stesso target e la stessa revisione, nelle fasce ${bounds}, `
      + 'separatamente per livello e versione della policy FSRS. Una fascia è confrontabile solo se contiene risposte di entrambi i gruppi; altrimenti non dà differenze. '
      + `Con meno di ${EASY_RECALL_MIN_SAMPLE} risposte in un gruppo la fascia è un campione piccolo. Un cambio di revisione o una risposta che FSRS non conta fra le due esclude la coppia.`,
  };
}

/**
 * Pairs every answer FSRS counts with the next one of the same target, and compares the recall of the two groups interval by interval, within one
 * level and one policy. An answer FSRS does not count is excluded with its reason, and so is a pair across one (a clarification in between would count
 * a helped recall); so is an answer whose next recall is on another revision, or that has none yet, or whose interval is beyond the bounds. None of
 * them is ever a recall, a failure, an advantage or a disadvantage of its group.
 */
export function compareEasyRecall(input: EasyRecallSettings & { readonly answers: readonly EasyRecallAnswer[] }): EasyRecallComparison {
  const { fastAnswerSeconds, fastDurationFactor } = input;
  if (!Number.isFinite(fastAnswerSeconds) || fastAnswerSeconds <= 0) throw new Error('fastAnswerSeconds must be a positive number.');
  if (!Number.isFinite(fastDurationFactor) || fastDurationFactor <= 0) throw new Error('fastDurationFactor must be a positive number.');
  const excluded: { exerciseId: string; targetId: string; reason: EasyRecallExclusion }[] = [];
  const byTarget = new Map<string, EasyRecallAnswer[]>();
  for (const answer of [...input.answers].sort(order)) {
    const list = byTarget.get(answer.targetId);
    if (list) list.push(answer);
    else byTarget.set(answer.targetId, [answer]);
  }
  const observations: EasyRecallObservation[] = [];
  type Entry = { level: number; policyVersion: string | null; bin: number; fastEasy: { n: number; recalled: number }; others: { n: number; recalled: number } };
  const counts = new Map<string, Entry>();
  for (const list of byTarget.values()) {
    // The next answer FSRS counts after each position, in one backward pass.
    const nextCounted: number[] = [];
    for (let position = list.length - 1, following = -1; position >= 0; position -= 1) {
      nextCounted[position] = following;
      if (list[position]!.uncounted === null) following = position;
    }
    list.forEach((answer, index) => {
      const exclude = (reason: EasyRecallExclusion) => void excluded.push({ exerciseId: answer.exerciseId, targetId: answer.targetId, reason });
      if (answer.uncounted) return exclude(answer.uncounted);
      const nextIndex = nextCounted[index]!;
      if (nextIndex < 0) return exclude('no_next_recall');
      const next = list[nextIndex]!;
      if (next.targetRevision !== answer.targetRevision) return exclude('revision_changed');
      if (nextIndex > index + 1) return exclude('uncounted_answer_between');
      const intervalDays = (Date.parse(next.answeredAt) - Date.parse(answer.answeredAt)) / DAY_MS;
      const bin = EASY_RECALL_INTERVAL_BOUNDS.findIndex((from, position) => position + 1 < EASY_RECALL_INTERVAL_BOUNDS.length && from <= intervalDays && intervalDays < EASY_RECALL_INTERVAL_BOUNDS[position + 1]!);
      if (bin < 0) return exclude('no_comparable_interval');
      const estimated = answer.estimatedDurationSeconds !== null && answer.estimatedDurationSeconds > 0;
      const fastLimitSeconds = estimated ? answer.estimatedDurationSeconds! * fastDurationFactor : fastAnswerSeconds;
      const group: EasyRecallGroup = answer.responseSeconds <= fastLimitSeconds && answer.perceivedDifficulty === 'easy' ? 'fast_easy' : 'others';
      observations.push({
        exerciseId: answer.exerciseId, targetId: answer.targetId, targetRevision: answer.targetRevision, level: answer.level, exerciseType: answer.exerciseType,
        policyVersion: answer.policyVersion, group, fastBasis: estimated ? 'estimated_duration' : 'fallback_seconds', fastLimitSeconds, intervalDays,
        recalled: next.recalled, recallExerciseId: next.exerciseId,
      });
      const key = `${answer.level}\u0000${answer.policyVersion ?? ''}\u0000${bin}`;
      const entry = counts.get(key) ?? { level: answer.level, policyVersion: answer.policyVersion, bin, fastEasy: { n: 0, recalled: 0 }, others: { n: 0, recalled: 0 } };
      const side = group === 'fast_easy' ? entry.fastEasy : entry.others;
      side.n += 1;
      if (next.recalled) side.recalled += 1;
      counts.set(key, entry);
    });
  }
  const intervals = [...counts.values()]
    .sort((left, right) => left.level - right.level || (left.policyVersion ?? '').localeCompare(right.policyVersion ?? '') || left.bin - right.bin)
    .map(({ level, policyVersion, bin, fastEasy, others }): EasyRecallInterval => {
      const comparable = fastEasy.n > 0 && others.n > 0;
      return {
        level, policyVersion, days: [EASY_RECALL_INTERVAL_BOUNDS[bin]!, EASY_RECALL_INTERVAL_BOUNDS[bin + 1]!], fastEasy, others, comparable,
        difference: comparable ? fastEasy.recalled / fastEasy.n - others.recalled / others.n : null,
        smallSample: Math.min(fastEasy.n, others.n) < EASY_RECALL_MIN_SAMPLE,
      };
    });
  return {
    version: EASY_RECALL_COMPARISON_VERSION, fastDurationFactor, fastAnswerSeconds, minSample: EASY_RECALL_MIN_SAMPLE,
    definition: easyRecallDefinition(input), intervals, observations, excluded,
  };
}
