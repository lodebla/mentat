import type { ConceptLearnedConcession, RoadmapStructure, TargetLearnedConcession, TargetStartedConcession } from './progress';
import { delaysOutsideRetentionWindows, memoryChronology, RETENTION_WINDOWS, retentionWindow, windowRecalls, type MemoryEvidence, type RetentionCounts } from './retention';

/**
 * First personal reading (Iterazione spec, «Misure dal primo giorno», I03): historical progress, current mastery, observed recall and the
 * FSRS estimate kept apart, and retention at about 7 and 30 days (I07). Pure and deterministic: every value comes from persisted pedagogical
 * facts and the injected `now`.
 */

const DAY_MS = 86_400_000;

/** A versioned measure definition. Published definitions are never rewritten: a change is a new version with its own `introducedAt`. */
export interface MeasureDefinition {
  readonly id: string;
  readonly version: string;
  readonly introducedAt: string;
  /** From when the product records the facts this definition reads: earlier data was never collected and is not reconstructed. */
  readonly collectedSince: string;
  readonly definition: string;
  readonly denominator: string;
}

export const MEASURE_DEFINITIONS: readonly MeasureDefinition[] = Object.freeze([
  {
    id: 'learned_targets', version: 'learned-targets-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Target distinti che raggiungono per la prima volta «appreso» nel periodo, separando il percorso dalle conoscenze già dimostrate nel test-out. Una riconferma di una revisione nuova non è un nuovo target appreso. Il denominatore conta i target di ogni versione della roadmap in vigore nel periodo: una patch successiva non lo cambia.',
    denominator: 'Target della roadmap nel periodo.',
  },
  {
    id: 'learned_concepts', version: 'learned-concepts-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Concetti distinti che raggiungono per la prima volta «appreso» nel periodo. Il denominatore conta i concetti di ogni versione della roadmap in vigore nel periodo.',
    denominator: 'Concetti della roadmap nel periodo.',
  },
  {
    id: 'reconfirmations', version: 'reconfirmations-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Target già appresi su una revisione precedente e riconfermati nel periodo sulla revisione in vigore alla fine del periodo. Non incrementano i target appresi per la prima volta.',
    denominator: 'Target appresi su una revisione precedente a quella in vigore a fine periodo.',
  },
  {
    id: 'observed_recall', version: 'observed-recall-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Target appresi con un richiamo differito riuscito (almeno un giorno dopo la precedente osservazione di memoria valida della stessa revisione) sulla revisione in vigore alla fine del periodo: conta l’ultimo richiamo del periodo. I richiami su target non ancora appresi restano a parte. Non è la probabilità FSRS, mostrata a parte.',
    denominator: 'Target appresi entro la fine del periodo.',
  },
  {
    id: 'learning_speed', version: 'learning-speed-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Target e concetti appresi per la prima volta in ogni settimana (lunedì UTC) del periodo; per ogni target, i tentativi reali (valutati, validi, non tecnici) e i giorni di calendario dal primo tentativo alla prima milestone, con mediana e numerosità sui target appresi lungo il percorso. I target non ancora appresi restano «in corso». Le riconferme e le nuove revisioni non sono nuove prime milestone; i target già dimostrati nel test-out sono contati a parte.',
    denominator: 'Target appresi per la prima volta nel periodo lungo il percorso, con almeno un tentativo reale osservato.',
  },
  {
    id: 'retention_7d', version: 'retention-7d-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Quota di richiami idonei a FSRS riusciti fra 5 e 9 giorni reali, bordi inclusi, dopo la precedente osservazione di memoria valida dello stesso target sulla stessa revisione. Good è un successo e Again un insuccesso, come salvati sull’evidenza. Conta ogni richiamo del periodo. Revisioni diverse, risposte non idonee ed evidenze contestate o invalidate restano a parte. Senza richiami nella finestra è non valutabile, né zero né superata.',
    denominator: 'Richiami idonei con un ritardo fra 5 e 9 giorni nel periodo.',
  },
  {
    id: 'retention_30d', version: 'retention-30d-v1', introducedAt: '2026-01-01T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Quota di richiami idonei a FSRS riusciti fra 25 e 35 giorni reali, bordi inclusi, dopo la precedente osservazione di memoria valida dello stesso target sulla stessa revisione. Good è un successo e Again un insuccesso, come salvati sull’evidenza. Conta ogni richiamo del periodo. Revisioni diverse, risposte non idonee ed evidenze contestate o invalidate restano a parte. Senza richiami nella finestra è non valutabile, né zero né superata.',
    denominator: 'Richiami idonei con un ritardo fra 25 e 35 giorni nel periodo.',
  },
  {
    id: 'retention_90d', version: 'retention-90d-v1', introducedAt: '2026-12-20T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Quota di richiami riusciti fra 80 e 100 giorni reali inclusi dopo la precedente osservazione valida sullo stesso obiettivo e revisione. Conta Good o Again salvato, non la previsione. Non contano chiarimenti, contestazioni e invalidazioni. Se non ci sono richiami idonei il ricordo non è misurato.',
    denominator: 'Richiami idonei con un ritardo fra 80 e 100 giorni nel periodo.',
  },
  {
    id: 'level_progress', version: 'level-progress-v1', introducedAt: '2026-12-17T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Obiettivi della roadmap in vigore alla fine del periodo il cui livello più alto superato (1 riconoscere, 2 ricordare e spiegare, 3 applicare) sale nel periodo, anche da nessuno a 1. Conta solo un superamento valido sulla revisione in vigore alla fine del periodo, senza chiarimento; vale anche il test-out, al suo livello. Le risposte del pretest sono indicazioni e non entrano nella lettura. Evidenze contestate, invalidate o tecniche non contano. Il dettaglio dà il livello più alto alla fine del periodo e gli obiettivi che nel periodo hanno raggiunto per la prima volta almeno il livello 2 o il livello 3.',
    denominator: 'Obiettivi della roadmap in vigore alla fine del periodo.',
  },
  {
    id: 'frontier_depth', version: 'frontier-depth-v1', introducedAt: '2026-12-17T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'La profondità di un nodo è il numero di nodi sulla sua catena di prerequisiti più lunga, lui compreso: un nodo senza prerequisiti ha profondità 1. Il valore è la profondità più alta fra i nodi della roadmap in vigore alla fine del periodo con almeno un obiettivo appreso entro la fine del periodo, su qualunque revisione; 0 senza obiettivi appresi. Il dettaglio dà lo stesso valore prima dell’inizio del periodo, i nodi con almeno un obiettivo affrontato e i nodi appresi entro la fine del periodo.',
    denominator: 'Profondità più alta nella roadmap in vigore alla fine del periodo.',
  },
  {
    id: 'first_attempt_success', version: 'first-attempt-success-v1', introducedAt: '2026-12-17T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Primi tentativi del periodo superati senza aiuto. Il primo tentativo è la prima risposta valida su una coppia obiettivo e livello, sulla revisione in vigore alla fine del periodo: una risposta valutata (superata, parziale o non superata) oppure «Non lo so». Pretest, test-out, risposte vuote o fuori tema ed evidenze contestate, invalidate o tecniche non sono tentativi. Una risposta dopo un chiarimento su quell’esercizio o «Non lo so» è con aiuto e non è mai un superamento senza aiuto. Un primo tentativo prima del periodo esclude la coppia anche se i tentativi successivi cadono nel periodo. Senza primi tentativi nel periodo è non valutabile.',
    denominator: 'Primi tentativi nel periodo.',
  },
  {
    id: 'repeated_recalls', version: 'repeated-recalls-v1', introducedAt: '2026-12-17T00:00:00.000Z', collectedSince: '2026-01-01T00:00:00.000Z',
    definition: 'Obiettivi appresi entro la fine del periodo con almeno tre richiami differiti riusciti entro la fine del periodo, anche prima del suo inizio. Un richiamo differito è quello del ricordo osservato: almeno un giorno dopo la precedente osservazione di memoria valida della stessa revisione, sulla revisione in vigore alla fine del periodo. I richiami su revisioni precedenti, quelli non riusciti e le evidenze contestate o invalidate non contano. Il dettaglio divide gli obiettivi appresi per numero di richiami riusciti: nessuno, uno, due, tre o più.',
    denominator: 'Obiettivi appresi entro la fine del periodo.',
  },
]);

export interface ReadingObservation extends MemoryEvidence {
  readonly conceptId: string | null;
  readonly level: 1 | 2 | 3;
  readonly verdict: string;
  /** Answered in a pretest or a test-out: in an assessment run or in a direct `testOut` administration. */
  readonly assessment: boolean;
  readonly exerciseType: string | null;
  readonly repositorySnapshotId?: string | null;
  readonly reviewerVersion: string | null;
  /** Model configuration of the reviewer run that produced this evidence, if a model reviewed it. */
  readonly modelConfigId: string | null;
  /** Model configurations of the other roles that produced the exercise (generator, solver), when known. */
  readonly producerConfigIds?: readonly (string | null)[];
  /** V14: the FSRS memory policy the evidence was scheduled with, when recorded. */
  readonly memoryPolicyVersion?: string | null;
  readonly policyVersion: string;
  readonly engineVersion: string;
}

export interface ProgressReadingInput {
  readonly now: Date;
  readonly period: { readonly from: string; readonly to: string };
  readonly domain: string;
  /** The current roadmap: current mastery, and every period that ends after its last replacement. */
  readonly roadmap: RoadmapStructure;
  /** When the first roadmap was approved: no version is in force before it. Null without an approved roadmap. */
  readonly approvedAt: string | null;
  /**
   * The versions applied patches replaced, each with the moment it stopped being in force and the roadmap version the patch applied: two
   * patches confirmed at the same instant keep the order they were applied in. A closed period keeps its own versions.
   */
  readonly replacedRoadmaps: readonly { readonly roadmap: RoadmapStructure; readonly replacedAt: string; readonly appliedVersion: number }[];
  /** The first answer on each target, kept when its outcome is later contested: the target was faced. */
  readonly targetStarted: readonly TargetStartedConcession[];
  readonly targetLearned: readonly TargetLearnedConcession[];
  readonly conceptLearned: readonly ConceptLearnedConcession[];
  /** Current projection of each target: whether its current revision still needs a reconfirmation. */
  readonly currentTargets: readonly { readonly targetId: string; readonly progress: string; readonly needsVerification: boolean }[];
  readonly observations: readonly ReadingObservation[];
  readonly fsrs: readonly { readonly targetId: string; readonly targetRevision: string; readonly status: string; readonly dueAt: string | null }[];
  readonly definitions?: readonly MeasureDefinition[];
}

/** What every measure and retention window declares: its definition, version, measurable period and context. */
export interface MeasureDeclaration {
  readonly id: string;
  readonly version: string;
  readonly introducedAt: string;
  readonly definition: string;
  /** `measurableFrom` is where the facts this definition reads exist; before it the data was never collected. */
  readonly period: { readonly from: string; readonly to: string; readonly measurableFrom: string; readonly neverCollectedBefore: boolean };
  readonly context: MeasureContext;
}

export interface Measure extends MeasureDeclaration {
  readonly value: number;
  readonly denominator: { readonly description: string; readonly value: number };
  readonly sampleSize: number;
  /** Cases that could not be measured, never counted as failures. */
  readonly unmeasured: { readonly count: number; readonly description: string };
  readonly breakdown?: Readonly<Record<string, number>>;
}

/** A retention window: the share of the eligible recalls of the period that succeeded, or «non valutabile» without any. */
export type RetentionWindowReading = MeasureDeclaration & RetentionCounts & { readonly denominator: { readonly description: string; readonly value: number } };

/** What the measures of a period read: the roadmap versions in force during it and the facts observed in it. */
export interface MeasureContext {
  readonly domain: string;
  readonly roadmapVersions: readonly string[];
  readonly targetRevisions: readonly { readonly targetId: string; readonly revision: string; readonly requiredLevel: number }[];
  /** Copies cited by the measured exercises, not whatever copy is current when the reading is requested. */
  readonly repositorySnapshotIds?: readonly string[];
  readonly exerciseTypes: readonly string[];
  /** Levels of the exercises administered, as written in their item, distinct from the level a target requires. */
  readonly exerciseLevels: readonly string[];
  /** V14: FSRS memory policies the observed evidence was scheduled with. */
  readonly memoryPolicyVersions: readonly string[];
  readonly reviewerVersions: readonly string[];
  readonly policyVersions: readonly string[];
  readonly engineVersions: readonly string[];
  /** Configurations of every role that produced the measured evidence: Reviewer, exercise generator and solver. */
  readonly modelConfigIds: readonly string[];
}

/** A target learned for the first time: its real attempts and the calendar days from the first of them to the milestone. */
export interface VelocityCase {
  readonly targetId: string;
  readonly conceptId: string | null;
  /** The revision the first milestone was reached on: a later revision is a reconfirmation, never another milestone. */
  readonly revision: string;
  readonly requiredLevel: number | null;
  readonly origin: 'path' | 'demonstrated';
  readonly firstAttemptAt: string;
  readonly learnedAt: string;
  readonly attempts: number;
  /** Calendar time between two instants: neither study time nor the time spent answering. */
  readonly calendarDays: number;
}

/** A target of the period not learned by its end: kept in the sample, with the real attempts it has so far. */
export interface VelocityInProgress {
  readonly targetId: string;
  readonly conceptId: string | null;
  readonly revision: string;
  readonly requiredLevel: number;
  readonly attempts: number;
  /** Whether it has a real attempt: «in corso» also covers a target not yet started. */
  readonly faced: boolean;
  readonly firstAttemptAt: string | null;
  readonly calendarDaysSoFar: number | null;
}

/** Learning speed (I08): first milestones by week, attempts and calendar days to them, and the cases still in progress. */
export type VelocityReading = MeasureDeclaration & {
  readonly domain: string;
  readonly weeks: readonly { readonly weekStart: string; readonly learnedTargets: number; readonly learnedConcepts: number }[];
  readonly firstMilestone: {
    readonly completed: {
      /** Every first milestone of the period, measurable or not: the cases below are the ones whose attempts can be counted. */
      readonly firstMilestones: number;
      /** Targets learned along the path with a real attempt observed: the sample of the medians. */
      readonly sampleSize: number;
      readonly medianAttempts: number | null;
      readonly medianCalendarDays: number | null;
      /** First milestones shown by a pretest or a test-out, with or without a measurable attempt: knowledge the learner already had, outside the medians. */
      readonly demonstrated: number;
      /** Milestones with no real attempt observed (the facts of the attempt are gone): not measured, never zero attempts. */
      readonly unmeasured: { readonly count: number; readonly description: string };
      readonly cases: readonly VelocityCase[];
    };
    readonly inProgress: readonly VelocityInProgress[];
  };
  /** Whether the roadmap versions of the period have the same concepts and targets: after a split or a merge the counts are not directly comparable. */
  readonly perimeter: {
    readonly directlyComparable: boolean;
    readonly roadmapVersions: readonly string[];
    readonly addedTargetIds: readonly string[];
    readonly removedTargetIds: readonly string[];
    readonly note: string;
  };
  /** What the times of this reading are. */
  readonly timeLabel: string;
};

export interface RecallObservation { readonly evidenceId: string; readonly targetId: string; readonly targetRevision: string; readonly success: boolean; readonly at: string }

export interface ProgressReading {
  readonly calculatedAt: string;
  readonly period: { readonly from: string; readonly to: string };
  readonly measures: readonly Measure[];
  /** Historical progress at the end of the period: first-time milestones, never revoked by a new revision. */
  readonly history: {
    readonly targets: readonly { readonly targetId: string; readonly learnedAt: string; readonly revision: string; readonly origin: 'path' | 'demonstrated' }[];
    readonly concepts: readonly { readonly conceptId: string; readonly learnedAt: string }[];
  };
  /** Current mastery on the current revisions: the coverage of the current roadmap, whatever the period. */
  readonly currentMastery: readonly { readonly targetId: string; readonly revision: string; readonly state: 'mastered' | 'to_reconfirm' | 'learning' | 'unseen' }[];
  /** The last delayed recall of the period on each target, on the revision in force at its end. */
  readonly observedRecall: {
    /** Learned targets whose last recall succeeded. */
    readonly targetIds: readonly string[];
    readonly byConcept: readonly {
      readonly conceptId: string;
      readonly learnedTargets: number;
      readonly verifiedTargets: readonly { readonly targetId: string; readonly success: boolean; readonly at: string }[];
      readonly partial: boolean;
    }[];
    /** Recalls on targets not learned by the end of the period: kept apart, never in the count of learned targets. */
    readonly notLearned: readonly { readonly targetId: string; readonly success: boolean; readonly at: string }[];
    /** Recalls on earlier revisions: kept in the history, not in the current count. */
    readonly earlierRevisions: readonly RecallObservation[];
  };
  /** Retention at about 7 and 30 days: every eligible recall of the period by its real delay; recalls outside both windows apart. */
  readonly retention: {
    readonly windows: readonly RetentionWindowReading[];
    readonly outsideWindows: { readonly observedDelaysDays: readonly number[] };
  };
  /** Learning speed: first milestones by week, attempts and calendar days to them, and the targets still in progress. */
  readonly velocity: VelocityReading;
  /** The FSRS estimate, never mixed with observed recall. */
  readonly fsrs: readonly { readonly targetId: string; readonly targetRevision: string; readonly status: string; readonly dueAt: string | null }[];
}

const inPeriod = (at: string, period: { from: string; to: string }) => at >= period.from && at <= period.to;
/** Verdicts of a first attempt: an evaluated answer, or «Non lo so», which is an answer with help. */
const FIRST_ATTEMPT = new Set(['pass', 'partial', 'fail', 'dont_know']);
const distinct = (values: readonly (string | null)[]) => [...new Set(values.filter((value): value is string => Boolean(value)))].sort();

const NO_ROADMAP: RoadmapStructure = Object.freeze({ version: '0', concepts: [], targets: [] });

/** A roadmap version and the half-open interval `[since, until)` it was in force for. */
export interface VersionInForce { readonly roadmap: RoadmapStructure; readonly since: string; readonly until: string | null }

/** Every roadmap version the project had in force, oldest first (none before the approval). */
export function roadmapHistory(input: Pick<ProgressReadingInput, 'approvedAt' | 'replacedRoadmaps' | 'roadmap'>): VersionInForce[] {
  const { approvedAt } = input;
  if (approvedAt === null) return [];
  const replaced = [...input.replacedRoadmaps].sort((left, right) => left.replacedAt.localeCompare(right.replacedAt) || left.appliedVersion - right.appliedVersion);
  // A version replaced at the instant it was applied was never in force: its interval is empty.
  return [
    ...replaced.map(({ roadmap, replacedAt }, index) => ({ roadmap, since: replaced[index - 1]?.replacedAt ?? approvedAt, until: replacedAt })),
    { roadmap: input.roadmap, since: replaced.at(-1)?.replacedAt ?? approvedAt, until: null },
  ].filter(({ since, until }) => until === null || since < until);
}

/** The roadmap versions in force at some moment of the period, oldest first, and the one in force at its end (none before the approval). */
function periodRoadmaps(input: ProgressReadingInput): { inForce: VersionInForce[]; atEnd: RoadmapStructure } {
  const { period: { from, to } } = input;
  const versions = roadmapHistory(input);
  return {
    inForce: versions.filter(({ since, until }) => since <= to && (until === null || until > from)),
    atEnd: versions.find(({ since, until }) => since <= to && (until === null || until > to))?.roadmap ?? NO_ROADMAP,
  };
}

/**
 * The reading of a period as it stood at its end: milestones, populations and recalls of the period on the roadmap versions in force
 * during it. A later patch, revision or evidence never rewrites a closed period; only current mastery follows the current roadmap.
 */
export function calculateProgressReading(input: ProgressReadingInput): ProgressReading {
  const definitions = input.definitions ?? MEASURE_DEFINITIONS;
  const { roadmap, period } = input;
  const { inForce, atEnd } = periodRoadmaps(input);
  const endTargetById = new Map(atEnd.targets.map((target) => [target.id, target]));
  const periodTargetIds = distinct(inForce.flatMap(({ roadmap: version }) => version.targets.map(({ id }) => id)));
  const periodConceptIds = distinct(inForce.flatMap(({ roadmap: version }) => version.concepts.map(({ id }) => id)));
  const assessmentEvidence = new Set(input.observations.filter((observation) => observation.assessment).map(({ id }) => id));

  const history = {
    targets: input.targetLearned.filter((fact) => fact.grantedAt <= period.to)
      .map((fact) => ({ targetId: fact.targetId, learnedAt: fact.grantedAt, revision: fact.targetRevision, origin: assessmentEvidence.has(fact.evidenceId) ? 'demonstrated' as const : 'path' as const }))
      .sort((left, right) => left.learnedAt.localeCompare(right.learnedAt) || left.targetId.localeCompare(right.targetId)),
    concepts: input.conceptLearned.filter((fact) => fact.grantedAt <= period.to).map((fact) => ({ conceptId: fact.conceptId, learnedAt: fact.grantedAt }))
      .sort((left, right) => left.learnedAt.localeCompare(right.learnedAt) || left.conceptId.localeCompare(right.conceptId)),
  };
  const learnedAt = new Map(history.targets.map((fact) => [fact.targetId, fact.learnedAt]));
  const projectionById = new Map(input.currentTargets.map((target) => [target.targetId, target]));
  const currentMastery = roadmap.targets.map((target) => {
    const projection = projectionById.get(target.id);
    let state: ProgressReading['currentMastery'][number]['state'] = 'unseen';
    if (projection?.needsVerification) state = 'to_reconfirm';
    else if (projection?.progress === 'learned') state = 'mastered';
    else if (projection?.progress === 'learning') state = 'learning';
    return { targetId: target.id, revision: target.revision, state };
  });
  // Faced by the end of the period: the first answer on the target (TargetStarted, which a contest does not revoke) or a milestone. The
  // validity of an outcome decides what it supports, not whether the attempt happened. The current projection would read later answers.
  // A target removed by a patch while its first answer was being evaluated has the evidence (saved with the time of the answer) but no start: the
  // progress calculation only starts targets of the roadmap it reads. Its answers are the attempt, whatever their validity.
  const startedTargetIds = new Set(input.targetStarted.map(({ targetId }) => targetId));
  const unrecordedStarts = input.observations.filter(({ targetId }) => !startedTargetIds.has(targetId)).map(({ targetId, answeredAt }) => ({ targetId, at: answeredAt }));
  const firstFaced = new Map<string, string>();
  for (const { targetId, at } of [...input.targetStarted.map(({ targetId, occurredAt }) => ({ targetId, at: occurredAt })), ...unrecordedStarts, ...history.targets.map(({ targetId, learnedAt }) => ({ targetId, at: learnedAt }))]) {
    const earlier = firstFaced.get(targetId);
    if (at <= period.to && (earlier === undefined || at < earlier)) firstFaced.set(targetId, at);
  }
  // A concept is touched by an attempt made while the target belonged to it: after a split or a merge the attempt touches the concept the
  // target moved to, not the archived one, while the attempts before it are inherited by the concepts it moved to.
  const touchedConcepts = new Set(inForce.flatMap(({ roadmap: version, until }) => version.targets.filter(({ id }) => {
    const at = firstFaced.get(id);
    return at !== undefined && (until === null || at < until);
  }).map(({ conceptId }) => conceptId)));

  // Reconfirmations: learned on an earlier revision, then a qualifying pass on the revision in force at the end of the period.
  const firstPass = new Map<string, string>();
  for (const observation of input.observations) {
    const target = endTargetById.get(observation.targetId);
    if (!target || observation.targetRevision !== target.revision || observation.validity !== 'active' || observation.afterClarification
      || observation.verdict !== 'pass' || observation.level < target.requiredLevel || observation.answeredAt > period.to) continue;
    const earlier = firstPass.get(target.id);
    if (earlier === undefined || observation.answeredAt < earlier) firstPass.set(target.id, observation.answeredAt);
  }
  const currentRevision = new Map(roadmap.targets.map((target) => [target.id, target.revision]));
  const reconfirmable = history.targets.filter((fact) => endTargetById.has(fact.targetId) && endTargetById.get(fact.targetId)!.revision !== fact.revision);
  const reconfirmedAt = new Map<string, string>();
  for (const fact of reconfirmable) {
    const revision = endTargetById.get(fact.targetId)!.revision;
    // The projection speaks for the current revision only: while it still asks for a reconfirmation there is none.
    if (currentRevision.get(fact.targetId) === revision && projectionById.get(fact.targetId)?.needsVerification) continue;
    const at = firstPass.get(fact.targetId);
    if (at !== undefined) reconfirmedAt.set(fact.targetId, at);
  }

  // Observed recall: a recall at least a day after its anchor. The delay needs the whole chronology, the outcome only the recalls of the
  // window. Numerator and denominator read the same population: the targets of the end-of-period roadmap learned by then.
  const chronology = memoryChronology(input.observations);
  const recalls = chronology.flatMap((step): RecallObservation[] => step.kind === 'recall' && step.delayDays >= 1 && inPeriod(step.observation.answeredAt, period)
    ? [{ evidenceId: step.observation.id, targetId: step.observation.targetId, targetRevision: step.observation.targetRevision, success: step.success, at: step.observation.answeredAt }]
    : []);
  const onEndRevision = (recall: RecallObservation) => endTargetById.get(recall.targetId)?.revision === recall.targetRevision;
  const recallPopulation = atEnd.targets.filter(({ id }) => learnedAt.has(id)).map(({ id }) => id);
  const learnedTarget = new Set(recallPopulation);
  const lastRecalls = (from: string) => {
    const last = new Map<string, RecallObservation>();
    for (const recall of recalls) if (recall.at >= from && onEndRevision(recall)) last.set(recall.targetId, recall);
    return last;
  };
  const outcome = ({ targetId, success, at }: RecallObservation) => ({ targetId, success, at });
  const periodRecalls = lastRecalls(period.from);
  const byConcept = atEnd.concepts.map((concept) => {
    const learned = atEnd.targets.filter((target) => target.conceptId === concept.id && learnedTarget.has(target.id));
    const verifiedTargets = learned.flatMap((target) => {
      const recall = periodRecalls.get(target.id);
      return recall ? [outcome(recall)] : [];
    });
    return { conceptId: concept.id, learnedTargets: learned.length, verifiedTargets, partial: verifiedTargets.length < learned.length };
  });

  const observed = input.observations.filter(({ answeredAt }) => inPeriod(answeredAt, period));
  const targetRevisions = new Map(inForce.flatMap(({ roadmap: version }) => version.targets)
    .map((target) => [`${target.id}\u0000${target.revision}\u0000${target.requiredLevel}`, { targetId: target.id, revision: target.revision, requiredLevel: target.requiredLevel }] as const));
  const repositorySnapshotIds = distinct(observed.map(({ repositorySnapshotId }) => repositorySnapshotId ?? null));
  const context: MeasureContext = {
    domain: input.domain,
    roadmapVersions: [...new Set(inForce.map(({ roadmap: version }) => version.version))],
    targetRevisions: [...targetRevisions.values()],
    ...(repositorySnapshotIds.length ? { repositorySnapshotIds } : {}),
    exerciseTypes: distinct(observed.map(({ exerciseType }) => exerciseType)),
    exerciseLevels: distinct(observed.map(({ level }) => String(level))),
    memoryPolicyVersions: distinct(observed.map(({ memoryPolicyVersion }) => memoryPolicyVersion ?? null)),
    reviewerVersions: distinct(observed.map(({ reviewerVersion }) => reviewerVersion)),
    policyVersions: distinct(observed.map(({ policyVersion }) => policyVersion)),
    engineVersions: distinct(observed.map(({ engineVersion }) => engineVersion)),
    modelConfigIds: distinct(observed.flatMap(({ modelConfigId, producerConfigIds }) => [modelConfigId, ...(producerConfigIds ?? [])])),
  };

  const measurableFrom = ({ collectedSince }: MeasureDefinition) => collectedSince > period.from ? collectedSince : period.from;
  const declaration = (definition: MeasureDefinition): MeasureDeclaration => ({
    id: definition.id, version: definition.version, introducedAt: definition.introducedAt, definition: definition.definition,
    period: { from: period.from, to: period.to, measurableFrom: measurableFrom(definition), neverCollectedBefore: definition.collectedSince > period.from },
    context,
  });
  const measure = (definition: MeasureDefinition, values: { value: number; denominator: number; sampleSize: number; unmeasured: number; unmeasuredDescription: string; breakdown?: Record<string, number> }): Measure => ({
    ...declaration(definition),
    value: values.value, denominator: { description: definition.denominator, value: values.denominator }, sampleSize: values.sampleSize,
    unmeasured: { count: values.unmeasured, description: values.unmeasuredDescription },
    ...(values.breakdown ? { breakdown: values.breakdown } : {}),
  });
  const measurable = (definition: MeasureDefinition, at: string) => at >= definition.collectedSince && inPeriod(at, period);
  const retentionBounds = new Map(RETENTION_WINDOWS.map((bounds) => [bounds.measureId as string, bounds] as const));

  const measures = definitions.filter(({ id }) => !retentionBounds.has(id) && id !== 'learning_speed').map((definition) => {
    switch (definition.id) {
      case 'learned_targets': {
        const inRange = history.targets.filter((fact) => measurable(definition, fact.learnedAt));
        return measure(definition, {
          value: inRange.length, denominator: periodTargetIds.length, sampleSize: periodTargetIds.length,
          unmeasured: periodTargetIds.filter((targetId) => !firstFaced.has(targetId)).length,
          unmeasuredDescription: 'Obiettivi mai affrontati entro la fine del periodo: non ancora osservabili.',
          breakdown: { path: inRange.filter(({ origin }) => origin === 'path').length, demonstrated: inRange.filter(({ origin }) => origin === 'demonstrated').length, total: history.targets.length },
        });
      }
      case 'learned_concepts': {
        const inRange = history.concepts.filter((fact) => measurable(definition, fact.learnedAt));
        return measure(definition, {
          value: inRange.length, denominator: periodConceptIds.length, sampleSize: periodConceptIds.length,
          unmeasured: periodConceptIds.filter((conceptId) => !touchedConcepts.has(conceptId)).length,
          unmeasuredDescription: 'Nodi senza alcun obiettivo affrontato entro la fine del periodo.',
          breakdown: { total: history.concepts.length },
        });
      }
      case 'reconfirmations': {
        const inRange = [...reconfirmedAt.values()].filter((at) => measurable(definition, at));
        return measure(definition, {
          value: inRange.length, denominator: reconfirmable.length, sampleSize: reconfirmable.length,
          unmeasured: reconfirmable.length - reconfirmedAt.size, unmeasuredDescription: 'Obiettivi ancora da riconfermare sulla revisione in vigore a fine periodo.',
        });
      }
      case 'observed_recall': {
        const window = lastRecalls(measurableFrom(definition));
        const observedRecalls = recallPopulation.flatMap((targetId) => window.get(targetId) ?? []);
        return measure(definition, {
          value: observedRecalls.filter(({ success }) => success).length, denominator: recallPopulation.length, sampleSize: observedRecalls.length,
          unmeasured: recallPopulation.length - observedRecalls.length,
          unmeasuredDescription: 'Obiettivi appresi senza un richiamo differito nel periodo sulla revisione in vigore: non valutabili, non falliti.',
          breakdown: { failed: observedRecalls.filter(({ success }) => !success).length, notLearned: [...window.keys()].filter((targetId) => !learnedTarget.has(targetId)).length },
        });
      }
      case 'level_progress': {
        // A valid pass without help on the end-of-period revision, test-outs included at their level.
        const from = measurableFrom(definition);
        const byTarget = Map.groupBy(input.observations, ({ targetId }) => targetId);
        const levels = atEnd.targets.map((target) => {
          const onRevision = (byTarget.get(target.id) ?? []).filter(({ targetRevision, answeredAt }) => targetRevision === target.revision && answeredAt <= period.to);
          const passes = onRevision.filter((observation) => observation.validity === 'active' && !observation.afterClarification && observation.verdict === 'pass');
          const highest = (list: readonly ReadingObservation[]) => Math.max(0, ...list.map(({ level }) => level));
          return { before: highest(passes.filter(({ answeredAt }) => answeredAt < from)), end: highest(passes), answered: onRevision.length > 0 };
        });
        const atLevel = (level: number) => levels.filter(({ end }) => end === level).length;
        const roseTo = (level: number) => levels.filter(({ before, end }) => before < level && end >= level).length;
        return measure(definition, {
          value: levels.filter(({ before, end }) => end > before).length, denominator: atEnd.targets.length, sampleSize: atEnd.targets.length,
          unmeasured: levels.filter(({ answered }) => !answered).length,
          unmeasuredDescription: 'Obiettivi senza alcuna risposta sulla revisione in vigore entro la fine del periodo: ancora da affrontare.',
          breakdown: { noLevel: atLevel(0), level1: atLevel(1), level2: atLevel(2), level3: atLevel(3), roseToLevel2: roseTo(2), roseToLevel3: roseTo(3) },
        });
      }
      case 'frontier_depth': {
        // Concepts of the end-of-period roadmap, each target on the concept it belongs to there.
        const from = measurableFrom(definition);
        const depths = conceptDepths(atEnd);
        const deepest = (targetIds: Iterable<string>) => Math.max(0, ...[...targetIds].map((targetId) => depths.get(endTargetById.get(targetId)?.conceptId ?? '') ?? 0));
        const startedConcepts = new Set(atEnd.targets.filter(({ id }) => firstFaced.has(id)).map(({ conceptId }) => conceptId));
        const endConceptIds = new Set(atEnd.concepts.map(({ id }) => id));
        return measure(definition, {
          value: deepest(recallPopulation), denominator: Math.max(0, ...depths.values()), sampleSize: atEnd.concepts.length,
          unmeasured: atEnd.concepts.length - startedConcepts.size,
          unmeasuredDescription: 'Nodi senza alcun obiettivo affrontato entro la fine del periodo.',
          breakdown: {
            atStart: deepest(history.targets.filter((fact) => fact.learnedAt < from).map(({ targetId }) => targetId)),
            conceptsStarted: startedConcepts.size,
            conceptsLearned: new Set(history.concepts.map(({ conceptId }) => conceptId).filter((conceptId) => endConceptIds.has(conceptId))).size,
          },
        });
      }
      case 'first_attempt_success': {
        // The first valid, real answer on each (target, level) pair of the end-of-period revision; only those in the period are counted.
        // Two answers of the same instant keep the order in which the learner gave them, not the order in which they were graded.
        const firstAttempts = new Map<string, ReadingObservation>();
        let excluded = 0;
        for (const observation of [...input.observations].sort((left, right) => left.answeredAt.localeCompare(right.answeredAt) || left.answerSequence - right.answerSequence)) {
          if (endTargetById.get(observation.targetId)?.revision !== observation.targetRevision || observation.answeredAt > period.to
            || observation.assessment || observation.administrationType === 'pretest' || !FIRST_ATTEMPT.has(observation.verdict)) continue;
          if (observation.validity !== 'active') {
            if (measurable(definition, observation.answeredAt)) excluded += 1;
            continue;
          }
          const key = `${observation.targetId}\u0000${observation.level}`;
          if (!firstAttempts.has(key)) firstAttempts.set(key, observation);
        }
        const inRange = [...firstAttempts.values()].filter(({ answeredAt }) => measurable(definition, answeredAt));
        const withHelp = (observation: ReadingObservation) => observation.afterClarification || observation.verdict === 'dont_know';
        const passed = inRange.filter((observation) => observation.verdict === 'pass' && !withHelp(observation));
        const atLevel = (list: readonly ReadingObservation[], level: number) => list.filter((observation) => observation.level === level).length;
        return measure(definition, {
          value: passed.length, denominator: inRange.length, sampleSize: inRange.length,
          unmeasured: excluded, unmeasuredDescription: 'Risposte del periodo contestate o invalidate: escluse dai primi tentativi, mai contate come errori.',
          breakdown: {
            level1: atLevel(inRange, 1), level1Passed: atLevel(passed, 1), level2: atLevel(inRange, 2), level2Passed: atLevel(passed, 2),
            level3: atLevel(inRange, 3), level3Passed: atLevel(passed, 3), withHelp: inRange.filter(withHelp).length,
          },
        });
      }
      case 'repeated_recalls': {
        // The delayed recalls observed recall reads, by the end of the period rather than inside it.
        const successes = new Map<string, number>();
        for (const step of chronology) {
          if (step.kind !== 'recall' || step.delayDays < 1 || !step.success || step.observation.answeredAt < definition.collectedSince || step.observation.answeredAt > period.to) continue;
          if (endTargetById.get(step.observation.targetId)?.revision !== step.observation.targetRevision) continue;
          successes.set(step.observation.targetId, (successes.get(step.observation.targetId) ?? 0) + 1);
        }
        const counts = recallPopulation.map((targetId) => successes.get(targetId) ?? 0);
        const withCount = (matches: (count: number) => boolean) => counts.filter(matches).length;
        const threeOrMore = withCount((count) => count >= 3);
        return measure(definition, {
          value: threeOrMore, denominator: recallPopulation.length, sampleSize: recallPopulation.length,
          unmeasured: 0, unmeasuredDescription: 'Nessuno: un obiettivo appreso senza richiami riusciti conta fra quelli con nessun richiamo.',
          breakdown: { none: withCount((count) => count === 0), one: withCount((count) => count === 1), two: withCount((count) => count === 2), threeOrMore },
        });
      }
      default: throw new Error(`Unknown measure ${definition.id}`);
    }
  });

  // Retention: every eligible recall of the period at the delay of a window. A target that can still be recalled on the revision in force
  // at the end of the period, but whose last valid observation on that revision is too recent for a window, is not yet observable there.
  const revisionKey = (targetId: string, revision: string) => `${targetId}\u0000${revision}`;
  const lastValid = new Map<string, MemoryEvidence>();
  for (const step of chronology) {
    if ((step.kind === 'first' || step.kind === 'recall' || step.kind === 'different_revision') && step.observation.answeredAt <= period.to) {
      lastValid.set(revisionKey(step.observation.targetId, step.observation.targetRevision), step.observation);
    }
  }
  const sinceLastObservationDays = atEnd.targets.flatMap((target) => {
    const last = lastValid.get(revisionKey(target.id, target.revision));
    return last ? [(Date.parse(period.to) - Date.parse(last.answeredAt)) / DAY_MS] : [];
  });
  // A window names in its context the revision and required level of every recall it counts, also of a revision no longer in force during
  // the period (the late answer to an administration opened before a patch): every version the project had is known.
  const requiredLevels = new Map([...input.replacedRoadmaps.map(({ roadmap: version }) => version), input.roadmap]
    .flatMap(({ targets }) => targets.map((target) => [revisionKey(target.id, target.revision), target.requiredLevel] as const)));
  const revisionsIncluding = (observations: readonly MemoryEvidence[]) => {
    const named = new Map(targetRevisions);
    for (const { targetId, targetRevision: revision } of observations) {
      const requiredLevel = requiredLevels.get(revisionKey(targetId, revision));
      if (requiredLevel === undefined) continue;
      named.set(`${targetId}\u0000${revision}\u0000${requiredLevel}`, { targetId, revision, requiredLevel });
    }
    return [...named.values()];
  };
  const retentionWindows = definitions.flatMap((definition): RetentionWindowReading[] => {
    const bounds = retentionBounds.get(definition.id);
    if (!bounds) return [];
    const range = { from: measurableFrom(definition), to: period.to };
    const counts = retentionWindow(chronology, bounds, range, sinceLastObservationDays);
    const recalls = windowRecalls(chronology, bounds, range).map(({ observation }) => observation);
    return [{ ...declaration(definition), context: { ...context, targetRevisions: revisionsIncluding(recalls) }, ...counts, denominator: { description: definition.denominator, value: counts.sampleSize } }];
  });
  const speedDefinition = definitions.find(({ id }) => id === 'learning_speed') ?? MEASURE_DEFINITIONS.find(({ id }) => id === 'learning_speed')!;
  const { speed, counted } = learningSpeed({ input, definition: speedDefinition, from: measurableFrom(speedDefinition), history, inForce, periodTargetIds, assessmentEvidence });
  // The context names the attempts the counts are made of too, also those before the period: their types, versions and revisions. It adds no
  // roadmap version: the versions in force in the period are still the only ones it names.
  const speedSnapshots = distinct([...repositorySnapshotIds, ...counted.map(({ repositorySnapshotId }) => repositorySnapshotId ?? null)]);
  const velocity: VelocityReading = {
    ...declaration(speedDefinition),
    context: {
      ...context,
      targetRevisions: revisionsIncluding(counted),
      ...(speedSnapshots.length ? { repositorySnapshotIds: speedSnapshots } : {}),
      exerciseTypes: distinct([...context.exerciseTypes, ...counted.map(({ exerciseType }) => exerciseType)]),
      exerciseLevels: distinct([...context.exerciseLevels, ...counted.map(({ level }) => String(level))]),
      memoryPolicyVersions: distinct([...context.memoryPolicyVersions, ...counted.map(({ memoryPolicyVersion }) => memoryPolicyVersion ?? null)]),
      reviewerVersions: distinct([...context.reviewerVersions, ...counted.map(({ reviewerVersion }) => reviewerVersion)]),
      policyVersions: distinct([...context.policyVersions, ...counted.map(({ policyVersion }) => policyVersion)]),
      engineVersions: distinct([...context.engineVersions, ...counted.map(({ engineVersion }) => engineVersion)]),
      modelConfigIds: distinct([...context.modelConfigIds, ...counted.flatMap(({ modelConfigId, producerConfigIds }) => [modelConfigId, ...(producerConfigIds ?? [])])]),
    },
    domain: input.domain, ...speed,
  };
  const retentionFrom = retentionWindows.map((window) => window.period.measurableFrom).sort()[0] ?? period.from;

  return {
    calculatedAt: input.now.toISOString(),
    period,
    measures,
    history,
    currentMastery,
    observedRecall: {
      targetIds: recallPopulation.filter((targetId) => periodRecalls.get(targetId)?.success).sort(),
      byConcept,
      notLearned: [...periodRecalls.values()].filter(({ targetId }) => !learnedTarget.has(targetId)).map(outcome).sort((left, right) => left.targetId.localeCompare(right.targetId)),
      earlierRevisions: recalls.filter((recall) => !onEndRevision(recall)),
    },
    retention: { windows: retentionWindows, outsideWindows: { observedDelaysDays: delaysOutsideRetentionWindows(chronology, { from: retentionFrom, to: period.to }) } },
    velocity,
    fsrs: input.fsrs,
  };
}

/**
 * The depth of every concept of a roadmap: the number of concepts on its longest chain of prerequisites, itself included. A prerequisite
 * outside the roadmap adds nothing; a cycle, which an approved roadmap never has, is cut where it closes.
 */
function conceptDepths(roadmap: RoadmapStructure): Map<string, number> {
  const byId = new Map(roadmap.concepts.map((concept) => [concept.id, concept]));
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const depthOf = (conceptId: string): number => {
    const known = depths.get(conceptId);
    if (known !== undefined) return known;
    const concept = byId.get(conceptId);
    if (!concept || visiting.has(conceptId)) return 0;
    visiting.add(conceptId);
    const depth = 1 + Math.max(0, ...concept.prerequisiteIds.map(depthOf));
    visiting.delete(conceptId);
    depths.set(conceptId, depth);
    return depth;
  };
  for (const { id } of roadmap.concepts) depthOf(id);
  return depths;
}

const WEEK_MS = 7 * DAY_MS;
/** The longest period a reading builds its weeks for: ten years. A longer one is a mistake of the request, not a reading. */
const MAX_PERIOD_DAYS = 3660;

/** The period asked for is longer than the reading supports. */
export class UnsupportedPeriodError extends Error {
  constructor(readonly maxDays: number) {
    super(`The period is longer than ${maxDays} days.`);
    this.name = 'UnsupportedPeriodError';
  }
}
/** The Monday (UTC) of the calendar week an instant falls in, as a date. */
function weekStartOf(instant: string): string {
  const date = new Date(instant);
  const sinceMonday = (date.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() - sinceMonday)).toISOString().slice(0, 10);
}
const median = (values: readonly number[]): number | null => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};
/** Verdicts of an answer that was really evaluated: «non so», an empty or off-topic answer and a technical failure are not attempts. */
const REAL_ATTEMPT = new Set(['pass', 'partial', 'fail']);

const TIME_LABEL = 'Tempo di calendario fra due istanti, descrittivo: dal primo tentativo reale alla prima milestone. Non è tempo di studio attivo né tempo di risposta o di sessione.';

/**
 * Learning speed of a period. A real attempt is an answer evaluated as pass, partial or fail whose outcome is still valid: a technical failure,
 * an empty answer and a contested or invalidated outcome are not. The first milestone of a target is its first learned fact, on whatever
 * revision: a reconfirmation is not another one. Targets not learned by the end of the period stay in the sample as «in corso».
 */
function learningSpeed(args: {
  input: ProgressReadingInput; definition: MeasureDefinition; from: string; inForce: readonly VersionInForce[]; periodTargetIds: readonly string[]; assessmentEvidence: ReadonlySet<string>;
  history: { readonly targets: readonly { targetId: string; learnedAt: string; revision: string; origin: 'path' | 'demonstrated' }[]; readonly concepts: readonly { conceptId: string; learnedAt: string }[] };
}): { readonly speed: Omit<VelocityReading, keyof MeasureDeclaration | 'domain'>; readonly counted: readonly ReadingObservation[] } {
  const { input, history, inForce, from } = args;
  const { period } = input;
  if (Date.parse(period.to) - Date.parse(from) > MAX_PERIOD_DAYS * DAY_MS) throw new UnsupportedPeriodError(MAX_PERIOD_DAYS);
  const attemptsByTarget = new Map<string, ReadingObservation[]>();
  for (const observation of [...input.observations].sort((left, right) => left.answeredAt.localeCompare(right.answeredAt))) {
    if (!REAL_ATTEMPT.has(observation.verdict) || observation.validity !== 'active' || observation.answeredAt > period.to) continue;
    attemptsByTarget.set(observation.targetId, [...(attemptsByTarget.get(observation.targetId) ?? []), observation]);
  }
  const firstOf = <T extends { learnedAt: string }>(facts: readonly T[], key: (fact: T) => string) => {
    const first = new Map<string, T>();
    for (const fact of facts) {
      const earlier = first.get(key(fact));
      if (earlier === undefined || fact.learnedAt < earlier.learnedAt) first.set(key(fact), fact);
    }
    return first;
  };
  const targetMilestones = firstOf(history.targets, ({ targetId }) => targetId);
  // What the concession recorded when the milestone was reached: the concept and the required level of that moment, whatever a later patch moved.
  const grantedFacts = firstOf(input.targetLearned.filter(({ grantedAt }) => grantedAt <= period.to).map((fact) => ({ ...fact, learnedAt: fact.grantedAt })), ({ targetId }) => targetId);
  const conceptMilestones = firstOf(history.concepts, ({ conceptId }) => conceptId);
  // The versions in force in the period speak first: a later patch does not move a closed period's case to another concept.
  const versions = [...input.replacedRoadmaps.map(({ roadmap }) => roadmap), input.roadmap];
  const lookup = [...inForce.map(({ roadmap }) => roadmap).reverse(), ...[...versions].reverse()];
  const definitionOf = (targetId: string, revision?: string) => {
    for (const version of lookup) {
      const target = version.targets.find((entry) => entry.id === targetId && (revision === undefined || entry.revision === revision));
      if (target) return target;
    }
    return undefined;
  };
  const days = (later: string, earlier: string) => (Date.parse(later) - Date.parse(earlier)) / DAY_MS;

  const cases: VelocityCase[] = [];
  const counted: ReadingObservation[] = [];
  let unmeasured = 0;
  let firstMilestones = 0;
  let demonstrated = 0;
  for (const [targetId, milestone] of [...targetMilestones].sort(([left], [right]) => left.localeCompare(right))) {
    if (milestone.learnedAt < from) continue;
    firstMilestones += 1;
    if (milestone.origin === 'demonstrated') demonstrated += 1;
    const attempts = (attemptsByTarget.get(targetId) ?? []).filter(({ answeredAt }) => answeredAt <= milestone.learnedAt);
    if (attempts.length === 0) { unmeasured += 1; continue; }
    counted.push(...attempts);
    const fact = grantedFacts.get(targetId);
    cases.push({
      targetId, conceptId: fact?.scope.conceptId ?? definitionOf(targetId, milestone.revision)?.conceptId ?? null, revision: milestone.revision,
      requiredLevel: fact?.requiredLevel ?? definitionOf(targetId, milestone.revision)?.requiredLevel ?? null, origin: milestone.origin,
      firstAttemptAt: attempts[0]!.answeredAt, learnedAt: milestone.learnedAt, attempts: attempts.length, calendarDays: days(milestone.learnedAt, attempts[0]!.answeredAt),
    });
  }
  cases.sort((left, right) => left.learnedAt.localeCompare(right.learnedAt) || left.targetId.localeCompare(right.targetId));
  const path = cases.filter(({ origin }) => origin === 'path');

  const inProgress = args.periodTargetIds.filter((targetId) => !targetMilestones.has(targetId)).map((targetId): VelocityInProgress => {
    const target = [...inForce].reverse().flatMap(({ roadmap }) => roadmap.targets).find(({ id }) => id === targetId)!;
    const attempts = attemptsByTarget.get(targetId) ?? [];
    counted.push(...attempts);
    return {
      targetId, conceptId: target.conceptId, revision: target.revision, requiredLevel: target.requiredLevel, attempts: attempts.length, faced: attempts.length > 0,
      firstAttemptAt: attempts[0]?.answeredAt ?? null, calendarDaysSoFar: attempts.length > 0 ? days(period.to, attempts[0]!.answeredAt) : null,
    };
  });

  const inRange = (at: string) => at >= from && at <= period.to;
  const weekCounts = (facts: ReadonlyMap<string, { learnedAt: string }>) => {
    const counts = new Map<string, number>();
    for (const { learnedAt } of facts.values()) if (inRange(learnedAt)) counts.set(weekStartOf(learnedAt), (counts.get(weekStartOf(learnedAt)) ?? 0) + 1);
    return counts;
  };
  const targetWeeks = weekCounts(targetMilestones);
  const conceptWeeks = weekCounts(conceptMilestones);
  const weeks: { weekStart: string; learnedTargets: number; learnedConcepts: number }[] = [];
  for (let start = Date.parse(weekStartOf(from)); start <= Date.parse(period.to); start += WEEK_MS) {
    const weekStart = new Date(start).toISOString().slice(0, 10);
    weeks.push({ weekStart, learnedTargets: targetWeeks.get(weekStart) ?? 0, learnedConcepts: conceptWeeks.get(weekStart) ?? 0 });
  }

  const first = inForce[0]?.roadmap;
  const last = inForce.at(-1)?.roadmap;
  const targetIdsOf = (roadmap: RoadmapStructure | undefined) => new Set(roadmap?.targets.map(({ id }) => id));
  const conceptIdsOf = (roadmap: RoadmapStructure | undefined) => new Set(roadmap?.concepts.map(({ id }) => id));
  const addedTargetIds = [...targetIdsOf(last)].filter((id) => !targetIdsOf(first).has(id)).sort();
  const removedTargetIds = [...targetIdsOf(first)].filter((id) => !targetIdsOf(last).has(id)).sort();
  const sameStructure = (left: RoadmapStructure | undefined, right: RoadmapStructure | undefined) => [...conceptIdsOf(left)].sort().join() === [...conceptIdsOf(right)].sort().join()
    && JSON.stringify([...(left?.targets ?? [])].map(({ id, conceptId, revision, requiredLevel }) => [id, conceptId, revision, requiredLevel]).sort())
      === JSON.stringify([...(right?.targets ?? [])].map(({ id, conceptId, revision, requiredLevel }) => [id, conceptId, revision, requiredLevel]).sort());
  const directlyComparable = inForce.length <= 1 || inForce.every(({ roadmap }) => sameStructure(roadmap, first));
  const roadmapVersions = [...new Set(inForce.map(({ roadmap }) => roadmap.version))];

  const speed = {
    weeks,
    firstMilestone: {
      completed: {
        sampleSize: path.length, medianAttempts: median(path.map(({ attempts }) => attempts)), medianCalendarDays: median(path.map(({ calendarDays }) => calendarDays)),
        firstMilestones, demonstrated,
        unmeasured: { count: unmeasured, description: 'Prime milestone senza alcun tentativo reale osservato: non misurate, non a zero tentativi.' },
        cases,
      },
      inProgress,
    },
    perimeter: {
      directlyComparable, roadmapVersions, addedTargetIds, removedTargetIds,
      note: directlyComparable
        ? 'Nel periodo i nodi e gli obiettivi della roadmap sono gli stessi: i conteggi sono confrontabili direttamente.'
        : `Nel periodo la roadmap è cambiata (versioni ${roadmapVersions.join(', ')}): obiettivi aggiunti ${addedTargetIds.length}, tolti ${removedTargetIds.length}. Una suddivisione dei nodi o più obiettivi non dimostrano maggiore velocità: i conteggi non sono confrontabili direttamente.`,
    },
    timeLabel: TIME_LABEL,
  };
  return { speed, counted };
}
