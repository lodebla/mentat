import type { MeasureContext, ProgressReading } from './progress-reading';

/**
 * What can make two personal readings not directly comparable (I24): overlapping periods of one project, the domain, the target
 * revisions and required levels, the exercise types and levels observed, the perimeter (targets in one period only, or changed by a patch
 * inside a period) and the versions the numbers were made with (measure definitions, Reviewer, policy, engine, model configuration of
 * every producing role, repository copy).
 */
export type ComparisonDimension =
  | 'overlap' | 'domain' | 'revision' | 'requiredLevel' | 'exerciseType' | 'exerciseLevel' | 'perimeter'
  | 'measureVersion' | 'reviewerVersion' | 'policyVersion' | 'memoryPolicyVersion' | 'engineVersion' | 'modelConfig' | 'repositorySnapshot';

/** One difference: what each period read on that dimension, and the same in words. */
export interface ComparisonDifference {
  readonly dimension: ComparisonDimension;
  readonly first: readonly string[];
  readonly second: readonly string[];
  readonly text: string;
}

/** Speed and recall of the same period side by side, from the reading itself: nothing is recomputed. */
export interface ReadTogether {
  readonly velocity: {
    readonly firstMilestones: number;
    readonly sampleSize: number;
    readonly medianAttempts: number | null;
    readonly medianCalendarDays: number | null;
    readonly inProgress: number;
  };
  readonly recall: {
    readonly learnedTargets: number;
    readonly verifiedTargets: number;
    readonly recalledTargets: number;
    readonly windows: readonly { readonly days: number; readonly status: 'assessable' | 'not_assessable'; readonly successes: number | null; readonly failures: number | null; readonly denominator: number }[];
  };
}

export interface ProgressComparisonResult {
  readonly readTogether: readonly [ReadTogether, ReadTogether];
  readonly comparability: { readonly directlyComparable: boolean; readonly differences: readonly ComparisonDifference[] };
  readonly interpretation: string;
}

const DESCRIPTIVE = 'Confronto descrittivo di due periodi personali, letti ciascuno con il proprio contesto conservato: le differenze fra i numeri non dimostrano cause e non costituiscono una certificazione né una prova di efficacia.';
const TOGETHER = 'Velocità e ricordo si leggono insieme, ciascuno con il proprio denominatore.';
const CURRENT_EVIDENCE = 'I conteggi di ogni periodo riflettono le evidenze valide oggi: una contestazione o una cancellazione successiva alla fine del periodo li cambia.';

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();
const list = (values: readonly string[]) => values.length === 0 ? 'nessuno' : values.join(', ');
const sameSet = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((value, index) => value === right[index]);

/** The context of the period as declared by its measures: what the period itself read, not the earlier attempts a speed count names. */
function periodContext(reading: ProgressReading): MeasureContext {
  return reading.measures[0]?.context ?? reading.velocity.context;
}

/** The version of every definition the reading used, as `id version`. */
function definitionVersions(reading: ProgressReading): string[] {
  return sorted([...reading.measures, ...reading.retention.windows, reading.velocity].map(({ id, version }) => `${id} ${version}`));
}

function readTogether(reading: ProgressReading): ReadTogether {
  const { completed, inProgress } = reading.velocity.firstMilestone;
  return {
    velocity: { firstMilestones: completed.firstMilestones, sampleSize: completed.sampleSize, medianAttempts: completed.medianAttempts, medianCalendarDays: completed.medianCalendarDays, inProgress: inProgress.length },
    recall: {
      learnedTargets: reading.observedRecall.byConcept.reduce((sum, concept) => sum + concept.learnedTargets, 0),
      verifiedTargets: reading.observedRecall.byConcept.reduce((sum, concept) => sum + concept.verifiedTargets.length, 0),
      recalledTargets: reading.observedRecall.targetIds.length,
      windows: reading.retention.windows.map((window) => ({ days: window.days, status: window.status, successes: window.successes, failures: window.failures, denominator: window.denominator.value })),
    },
  };
}

/** Per target, the values a period read on it (revisions or required levels), for the targets both periods read. */
function perTarget(first: MeasureContext, second: MeasureContext, value: (entry: MeasureContext['targetRevisions'][number]) => string) {
  const of = (context: MeasureContext) => {
    const values = new Map<string, string[]>();
    for (const entry of context.targetRevisions) values.set(entry.targetId, sorted([...(values.get(entry.targetId) ?? []), value(entry)]));
    return values;
  };
  const left = of(first);
  const right = of(second);
  const changed = sorted([...left.keys()].filter((targetId) => right.has(targetId) && !sameSet(left.get(targetId)!, right.get(targetId)!)));
  return { changed, left, right };
}

/**
 * Compares two personal readings, each already computed on its own period with the versions in force then: the comparison reads the
 * context the readings kept and never recomputes a measure. It declares every difference that limits the comparability and stays
 * descriptive: no effect, no improvement, no certification.
 */
export function compareProgressReadings(first: ProgressReading, second: ProgressReading, options: { readonly sameProject?: boolean } = {}): ProgressComparisonResult {
  const left = periodContext(first);
  const right = periodContext(second);
  const differences: ComparisonDifference[] = [];
  const add = (dimension: ComparisonDimension, firstValues: readonly string[], secondValues: readonly string[], text: string) => differences.push({ dimension, first: firstValues, second: secondValues, text });

  // Two periods of one project that share days count the same facts in both.
  const overlapFrom = first.period.from > second.period.from ? first.period.from : second.period.from;
  const overlapTo = first.period.to < second.period.to ? first.period.to : second.period.to;
  if ((options.sameProject ?? true) && overlapFrom <= overlapTo) {
    add('overlap', [first.period.from, first.period.to], [second.period.from, second.period.to],
      `Periodi sovrapposti dal ${overlapFrom.slice(0, 10)} al ${overlapTo.slice(0, 10)}: gli stessi fatti contano in entrambi.`);
  }

  if (left.domain !== right.domain) add('domain', [left.domain], [right.domain], `Dominio diverso: «${left.domain}» nel primo periodo, «${right.domain}» nel secondo.`);

  const revisions = perTarget(left, right, (entry) => entry.revision);
  if (revisions.changed.length > 0) {
    const words = (values: Map<string, string[]>) => revisions.changed.flatMap((targetId) => values.get(targetId)!.map((revision) => `${targetId} revisione ${revision}`));
    add('revision', words(revisions.left), words(revisions.right),
      `Revisioni diverse degli stessi obiettivi: primo periodo ${list(words(revisions.left))}; secondo periodo ${list(words(revisions.right))}.`);
  }
  const levels = perTarget(left, right, (entry) => String(entry.requiredLevel));
  if (levels.changed.length > 0) {
    const words = (values: Map<string, string[]>) => levels.changed.flatMap((targetId) => values.get(targetId)!.map((level) => `${targetId} livello ${level}`));
    add('requiredLevel', words(levels.left), words(levels.right),
      `Livello richiesto diverso per gli stessi obiettivi: primo periodo ${list(words(levels.left))}; secondo periodo ${list(words(levels.right))}.`);
  }

  const firstTargets = sorted(left.targetRevisions.map(({ targetId }) => targetId));
  const secondTargets = sorted(right.targetRevisions.map(({ targetId }) => targetId));
  const onlyFirst = firstTargets.filter((targetId) => !secondTargets.includes(targetId));
  const onlySecond = secondTargets.filter((targetId) => !firstTargets.includes(targetId));
  const inside = ([['primo', first], ['secondo', second]] as const).filter(([, reading]) => !reading.velocity.perimeter.directlyComparable)
    .map(([name, reading]) => ` Il perimetro cambia anche dentro il ${name} periodo (obiettivi aggiunti: ${list(reading.velocity.perimeter.addedTargetIds)}; tolti: ${list(reading.velocity.perimeter.removedTargetIds)}).`);
  if (onlyFirst.length > 0 || onlySecond.length > 0 || inside.length > 0) {
    add('perimeter', onlyFirst, onlySecond, `Perimetro diverso: obiettivi solo nel primo periodo ${list(onlyFirst)}; solo nel secondo ${list(onlySecond)}.${inside.join('')}`);
  }

  if (!sameSet(left.exerciseTypes, right.exerciseTypes)) {
    const types = (values: readonly string[]) => values.length === 0 ? 'nessun esercizio osservato' : values.join(', ');
    add('exerciseType', left.exerciseTypes, right.exerciseTypes, `Tipi di esercizio diversi: primo periodo ${types(left.exerciseTypes)}; secondo periodo ${types(right.exerciseTypes)}.`);
  }
  if (!sameSet(left.exerciseLevels, right.exerciseLevels)) {
    const levels = (values: readonly string[]) => values.length === 0 ? 'nessun esercizio osservato' : values.join(', ');
    add('exerciseLevel', left.exerciseLevels, right.exerciseLevels, `Livelli degli esercizi somministrati diversi: primo periodo ${levels(left.exerciseLevels)}; secondo periodo ${levels(right.exerciseLevels)}.`);
  }

  const firstDefinitions = definitionVersions(first);
  const secondDefinitions = definitionVersions(second);
  if (!sameSet(firstDefinitions, secondDefinitions)) {
    const onlyIn = (values: readonly string[], other: readonly string[]) => values.filter((value) => !other.includes(value));
    add('measureVersion', onlyIn(firstDefinitions, secondDefinitions), onlyIn(secondDefinitions, firstDefinitions),
      `Definizioni delle misure in versioni diverse: primo periodo ${list(onlyIn(firstDefinitions, secondDefinitions))}; secondo periodo ${list(onlyIn(secondDefinitions, firstDefinitions))}.`);
  }
  // Without observations a period has no versions of its own: the missing exercises already say it.
  const versions = ([
    ['reviewerVersion', 'Versioni del Reviewer', left.reviewerVersions, right.reviewerVersions],
    ['policyVersion', 'Versioni delle regole di avanzamento', left.policyVersions, right.policyVersions],
    ['memoryPolicyVersion', 'Versioni della policy di memoria (FSRS)', left.memoryPolicyVersions, right.memoryPolicyVersions],
    ['engineVersion', 'Versioni del motore', left.engineVersions, right.engineVersions],
    ['modelConfig', 'Configurazioni dei modelli (Reviewer, generatore e risolutore degli esercizi)', left.modelConfigIds, right.modelConfigIds],
    ['repositorySnapshot', 'Copie del repository citate', left.repositorySnapshotIds ?? [], right.repositorySnapshotIds ?? []],
  ] as const);
  for (const [dimension, label, firstValues, secondValues] of versions) {
    if (firstValues.length === 0 || secondValues.length === 0 || sameSet(firstValues, secondValues)) continue;
    add(dimension, firstValues, secondValues, `${label} diverse: primo periodo ${list(firstValues)}; secondo periodo ${list(secondValues)}.`);
  }

  const directlyComparable = differences.length === 0 && inside.length === 0;
  return {
    readTogether: [readTogether(first), readTogether(second)],
    comparability: { directlyComparable, differences },
    interpretation: `${DESCRIPTIVE} ${directlyComparable
      ? 'I due periodi hanno lo stesso contesto: restano due letture personali, con i loro numeri e denominatori.'
      : 'Le differenze elencate limitano il confronto: i numeri dei due periodi non si confrontano direttamente.'} ${TOGETHER} ${CURRENT_EVIDENCE}`,
  };
}
