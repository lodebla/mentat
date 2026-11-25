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
export type EasyRecallExclusion = 'not_memory_observation' | 'no_next_recall' | 'revision_changed' | 'no_comparable_interval';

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
  /** The answer is an observation FSRS counts (active, rated, not after a clarification). */
  readonly memoryObservation: boolean;
  /** Its own recall outcome: what it says as the next recall of the answer before it. */
  readonly recalled: boolean;
}

export interface EasyRecallObservation {
  readonly exerciseId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly group: EasyRecallGroup;
  readonly intervalDays: number;
  readonly recalled: boolean;
  /** The answer that is the next recall. */
  readonly recallExerciseId: string;
}

export interface EasyRecallInterval {
  readonly days: readonly [number, number];
  readonly fastEasy: { readonly n: number; readonly recalled: number };
  readonly others: { readonly n: number; readonly recalled: number };
  /** Both groups are there: only then a difference. */
  readonly comparable: boolean;
  /** Recall rate of the fast and easy answers minus that of the others, in the same interval; null when not comparable. */
  readonly difference: number | null;
}

export interface EasyRecallComparison {
  readonly version: typeof EASY_RECALL_COMPARISON_VERSION;
  readonly fastAnswerSeconds: number;
  readonly definition: { readonly fastEasy: string; readonly others: string; readonly comparableInterval: string };
  /** Only the intervals with at least one observation, in order. */
  readonly intervals: readonly EasyRecallInterval[];
  readonly observations: readonly EasyRecallObservation[];
  readonly excluded: readonly { readonly exerciseId: string; readonly targetId: string; readonly reason: EasyRecallExclusion }[];
}

const order = (left: EasyRecallAnswer, right: EasyRecallAnswer) => Date.parse(left.answeredAt) - Date.parse(right.answeredAt) || left.sequence - right.sequence || left.exerciseId.localeCompare(right.exerciseId);

export function easyRecallGroup(answer: Pick<EasyRecallAnswer, 'responseSeconds' | 'perceivedDifficulty'>, fastAnswerSeconds: number): EasyRecallGroup {
  return answer.responseSeconds <= fastAnswerSeconds && answer.perceivedDifficulty === 'easy' ? 'fast_easy' : 'others';
}

export function easyRecallDefinition(fastAnswerSeconds: number): EasyRecallComparison['definition'] {
  const bounds = EASY_RECALL_INTERVAL_BOUNDS.slice(1).map((to, index) => `[${EASY_RECALL_INTERVAL_BOUNDS[index]}, ${to})`).join(', ');
  return {
    fastEasy: `Risposte veloci e dichiarate facili: consegnate entro ${fastAnswerSeconds} secondi dalla somministrazione e con difficoltà percepita «facile».`,
    others: `Tutte le altre risposte: più lente di ${fastAnswerSeconds} secondi, oppure con un'altra difficoltà percepita o nessuna.`,
    comparableInterval: `Giorni fra la risposta e il richiamo successivo che FSRS conta, sullo stesso target e la stessa revisione, nelle fasce ${bounds}. `
      + 'Una fascia è confrontabile solo se contiene risposte di entrambi i gruppi; altrimenti non dà differenze. Un cambio di revisione esclude la coppia.',
  };
}

/**
 * Pairs every answer FSRS counts with the next one of the same target, and compares the recall of the two groups interval by interval. An answer
 * whose next recall is on another revision, or that has none yet, or whose interval is beyond the bounds, is excluded and declared as such: it is
 * never a recall, a failure, an advantage or a disadvantage of its group.
 */
export function compareEasyRecall(input: { readonly fastAnswerSeconds: number; readonly answers: readonly EasyRecallAnswer[] }): EasyRecallComparison {
  const { fastAnswerSeconds } = input;
  if (!Number.isFinite(fastAnswerSeconds) || fastAnswerSeconds <= 0) throw new Error('fastAnswerSeconds must be a positive number.');
  const excluded: { exerciseId: string; targetId: string; reason: EasyRecallExclusion }[] = [];
  const byTarget = new Map<string, EasyRecallAnswer[]>();
  for (const answer of [...input.answers].sort(order)) {
    if (!answer.memoryObservation) {
      excluded.push({ exerciseId: answer.exerciseId, targetId: answer.targetId, reason: 'not_memory_observation' });
      continue;
    }
    const list = byTarget.get(answer.targetId) ?? [];
    list.push(answer);
    byTarget.set(answer.targetId, list);
  }
  const observations: EasyRecallObservation[] = [];
  const counts = new Map<number, { fastEasy: { n: number; recalled: number }; others: { n: number; recalled: number } }>();
  for (const list of byTarget.values()) {
    list.forEach((answer, index) => {
      const next = list[index + 1];
      if (!next) return void excluded.push({ exerciseId: answer.exerciseId, targetId: answer.targetId, reason: 'no_next_recall' });
      if (next.targetRevision !== answer.targetRevision) return void excluded.push({ exerciseId: answer.exerciseId, targetId: answer.targetId, reason: 'revision_changed' });
      const intervalDays = (Date.parse(next.answeredAt) - Date.parse(answer.answeredAt)) / DAY_MS;
      const bin = EASY_RECALL_INTERVAL_BOUNDS.findIndex((from, position) => position + 1 < EASY_RECALL_INTERVAL_BOUNDS.length && from <= intervalDays && intervalDays < EASY_RECALL_INTERVAL_BOUNDS[position + 1]!);
      if (bin < 0) return void excluded.push({ exerciseId: answer.exerciseId, targetId: answer.targetId, reason: 'no_comparable_interval' });
      const group = easyRecallGroup(answer, fastAnswerSeconds);
      observations.push({ exerciseId: answer.exerciseId, targetId: answer.targetId, targetRevision: answer.targetRevision, group, intervalDays, recalled: next.recalled, recallExerciseId: next.exerciseId });
      const entry = counts.get(bin) ?? { fastEasy: { n: 0, recalled: 0 }, others: { n: 0, recalled: 0 } };
      const side = group === 'fast_easy' ? entry.fastEasy : entry.others;
      side.n += 1;
      if (next.recalled) side.recalled += 1;
      counts.set(bin, entry);
    });
  }
  const intervals = [...counts.entries()].sort(([left], [right]) => left - right).map(([bin, entry]): EasyRecallInterval => {
    const comparable = entry.fastEasy.n > 0 && entry.others.n > 0;
    return {
      days: [EASY_RECALL_INTERVAL_BOUNDS[bin]!, EASY_RECALL_INTERVAL_BOUNDS[bin + 1]!], fastEasy: entry.fastEasy, others: entry.others, comparable,
      difference: comparable ? entry.fastEasy.recalled / entry.fastEasy.n - entry.others.recalled / entry.others.n : null,
    };
  });
  return { version: EASY_RECALL_COMPARISON_VERSION, fastAnswerSeconds, definition: easyRecallDefinition(fastAnswerSeconds), intervals, observations, excluded };
}
