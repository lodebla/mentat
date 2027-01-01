/**
 * §15.8 study coach: a pure, deterministic choice of the next pedagogical move for one concept, from aggregates of prefiltered trials and the
 * counters of the current session. It diagnoses the current bottleneck (§15.8.1) as a dynamic, observable state, never as a profile of the
 * learner. It never grades an answer again, never reads learner text and returns none: reasons and instructions are built from counts only.
 */

export type Technique = 'retrieval' | 'spacing' | 'self_explanation' | 'contrast' | 'prediction' | 'example' | 'analogy' | 'diagram' | 'application' | 'interleaving';

type Strategy = { label: string; strength: 'strong' | 'conditional'; condition: string; source: string; instruction: string; demonstration?: true };

/** §15.8.14 registry. `instruction` is the Italian system instruction the Tutor receives; sources are the established references, not Mentat data. */
export const STUDY_STRATEGIES: Record<Technique, Strategy> = {
  retrieval: {
    label: 'Richiamo attivo', strength: 'strong',
    condition: 'Chiudi gli appunti e prova a ricordare. Poi controlla quale passaggio ti è sfuggito.',
    source: 'Roediger & Karpicke 2006; Dunlosky et al. 2013',
    instruction: 'Chiedi di richiamare il punto a memoria, senza materiale davanti, poi dai un riscontro breve.',
  },
  spacing: {
    label: 'Ripasso distanziato', strength: 'strong',
    condition: 'Se ora la risposta ti viene subito, riprova dopo una pausa per vedere cosa ricordi a distanza.',
    source: 'Cepeda et al. 2006',
    instruction: 'Chiudi il punto con un richiamo breve e proponi di riprenderlo in una sessione successiva invece di ripeterlo ora.',
  },
  self_explanation: {
    label: 'Spiegazione con parole proprie', strength: 'strong',
    condition: 'Spiega il passaggio a parole tue. Dove ti fermi, cerca il collegamento che manca.',
    source: 'Chi et al. 1994; Bisra et al. 2018',
    instruction: 'Chiedi di spiegare con parole proprie perché funziona e come si collega a un concetto già noto.',
  },
  contrast: {
    label: 'Confronto', strength: 'conditional',
    condition: 'Se due casi ti sembrano uguali, cerca il dettaglio che cambia la risposta.',
    source: 'Alfieri, Nokes-Malach & Schunn 2013',
    instruction: 'Presenta due casi concreti e chiedi qual è la differenza decisiva.',
  },
  prediction: {
    label: 'Previsione prima della spiegazione', strength: 'conditional',
    condition: 'Fai una previsione. Quando leggi la spiegazione, cerca il passaggio che la conferma o la smentisce.',
    source: 'Richland, Kornell & Kao 2009; spec §15.8.4',
    instruction: 'Usa un blocco predict su un caso mirato. Prima della conferma mostra solo domanda e opzioni. In reveal scrivi il risultato e il passaggio che lo spiega. Non dare un voto e non dedurre la comprensione dalla scelta.',
  },
  example: {
    label: 'Esempio svolto', strength: 'conditional', demonstration: true,
    condition: 'Se non sai come iniziare, segui un esempio passo per passo. Poi prova un caso simile senza aiuto.',
    source: 'Sweller & Cooper 1985; Kalyuga et al. 2003',
    instruction: 'Mostra un esempio svolto breve, passo per passo, poi chiedi di completare un caso simile.',
  },
  analogy: {
    label: 'Analogia', strength: 'conditional', demonstration: true,
    condition: 'Parti da un caso familiare. Per non farti ingannare dalla somiglianza, cerca dove il confronto non regge.',
    source: 'Gentner 1983; Richland & Simms 2015',
    instruction: "Proponi un'analogia familiare, indica dove non regge e chiedi di applicarla al caso.",
  },
  diagram: {
    label: 'Diagramma', strength: 'conditional', demonstration: true,
    condition: 'Se perdi il filo tra i passaggi, segui i collegamenti nello schema e prova a spiegarne uno.',
    source: 'Mayer 2009; Pashler et al. 2008',
    instruction: 'Disegna un diagramma minimo delle relazioni e chiedi di completare o spiegare un collegamento.',
  },
  application: {
    label: 'Applicazione a un problema nuovo', strength: 'conditional',
    condition: 'Un caso diverso ti aiuta a capire se riconosci quando usare la regola, non solo se ricordi i passaggi.',
    source: 'Barnett & Ceci 2002',
    instruction: 'Proponi un problema nuovo in un contesto diverso, mai un esercizio già visto, e chiedi come lo affronterebbe.',
  },
  interleaving: {
    label: 'Alternanza fra casi', strength: 'conditional',
    condition: 'Quando conosci già le regole, alterna casi simili e scegli ogni volta quale regola applicare.',
    source: 'Rohrer & Taylor 2007; Brunmair & Richter 2019',
    instruction: 'Alterna tipi di problemi simili. Presenta un caso e chiedi quale regola applicare prima di risolverlo.',
  },
};

export type StudyTrial = {
  id: string; conceptId: string; targetId: string; targetRevision: string; answeredAt: string; answerSequence: number; level: 1 | 2 | 3;
  verdict: 'pass' | 'partial' | 'fail' | 'dont_know' | 'empty' | 'off_topic';
  delayDays: number | null; confidence: number | null; technique: Technique | null; format: string; transfer: boolean;
  difficulty: 'easy' | 'effortful' | 'very_hard' | null;
};

export type StudyCoachInput = {
  trials: readonly StudyTrial[]; conceptId: string; relatedConceptIds: readonly string[]; minutes: 5 | 15 | 30;
  consecutiveExplanations: number; interruptions: number; requestedHelp: number; priorAttempts: number; hintLevel: 0 | 1 | 2 | 3 | 4 | 5;
  technique: Technique | null; experiment: Technique | null; predictedDifficulty: 1 | 2 | 3 | null; reflection: 'clear' | 'uncertain' | 'stuck' | null;
  confusedWith: string | null;
  activity?: Technique;
};

type Bottleneck = 'retrieval' | 'connection' | 'regulation' | 'struggle' | 'return' | 'calibration' | 'unmeasured';
type Certainty = 'none' | 'low' | 'medium' | 'high';
type HintLevel = 0 | 1 | 2 | 3 | 4 | 5;

const TECHNIQUES = Object.keys(STUDY_STRATEGIES) as Technique[];
/** Answers that say something about knowledge; an empty or off-topic answer is not measured, never a failure. */
const MEASURED = new Set<StudyTrial['verdict']>(['pass', 'partial', 'fail', 'dont_know']);
const SCORE: Record<string, number> = { pass: 100, partial: 50, fail: 0, dont_know: 0 };
/** Initial thresholds, not calibrated. */
const MIN_SAMPLE = 3;
const RECENT_LIMIT = 20;
const MASTERY_WINDOW = 8;
const STRUGGLE_BUDGET = 4;
const CALIBRATION_MIN = 4;
const CALIBRATION_GAP = 20;
const LIKE_MIN = 2;
const LIKE_MARGIN = 25;
const INTAKE: Record<5 | 15 | 30, number> = { 5: 1, 15: 2, 30: 3 };
const ORDER: Bottleneck[] = ['struggle', 'retrieval', 'connection', 'regulation', 'calibration', 'return'];

type Signal = { bottleneck: Bottleneck; certainty: Certainty; reasons: string[] };

const rate = (successes: number, count: number): number | null => (count === 0 ? null : Math.round((100 * successes) / count));
const passes = (trials: readonly StudyTrial[]): number => trials.filter((trial) => trial.verdict === 'pass').length;
const share = (trials: readonly StudyTrial[]): string => `${passes(trials)} riuscite su ${trials.length}`;
const time = (trial: StudyTrial): number => { const value = Date.parse(trial.answeredAt); return Number.isNaN(value) ? -Infinity : value; };
const isDelayed = (trial: StudyTrial): boolean => trial.delayDays !== null && trial.delayDays >= 1;
const sizeCertainty = (n: number): Certainty => (n >= 12 ? 'high' : n >= 6 ? 'medium' : 'low');
const RANK: Record<Certainty, number> = { none: 0, low: 1, medium: 2, high: 3 };
const capped = (certainty: Certainty, cap: Certainty): Certainty => (RANK[certainty] > RANK[cap] ? cap : certainty);
const label = (technique: Technique): string => `«${STUDY_STRATEGIES[technique].label}»`;

// Related concepts can inform a suggestion. They cannot establish a result on this concept.
function firstApplications(history: readonly StudyTrial[], conceptId: string) {
  let count = 0;
  let successes = 0;
  let partials = 0;
  for (const trial of history) {
    if (!trial.transfer || trial.conceptId !== conceptId || !MEASURED.has(trial.verdict)) continue;
    if (trial.verdict === 'pass') successes++;
    if (trial.verdict === 'partial') partials++;
    count++;
    if (count === RECENT_LIMIT) break;
  }
  return { count, successes, partials, rate: rate(successes, count) };
}

/** Weighted like-for-like gap of `a` over `b`: only strata (level, format, transfer, delay) where both have enough trials; delayed strata first. */
function likeForLike(trials: readonly StudyTrial[], a: Technique, b: Technique): { gap: number; n: number } | null {
  const strata = new Map<string, { a: StudyTrial[]; b: StudyTrial[]; delayed: boolean }>();
  for (const trial of trials) {
    if (trial.technique !== a && trial.technique !== b) continue;
    const key = `${trial.level}|${trial.format}|${trial.transfer}|${isDelayed(trial)}`;
    const stratum = strata.get(key) ?? { a: [], b: [], delayed: isDelayed(trial) };
    (trial.technique === a ? stratum.a : stratum.b).push(trial);
    strata.set(key, stratum);
  }
  const matched = [...strata.values()].filter((stratum) => stratum.a.length >= LIKE_MIN && stratum.b.length >= LIKE_MIN);
  const used = matched.some((stratum) => stratum.delayed) ? matched.filter((stratum) => stratum.delayed) : matched;
  if (used.length === 0) return null;
  let weighted = 0;
  let n = 0;
  for (const stratum of used) {
    const weight = Math.min(stratum.a.length, stratum.b.length);
    weighted += weight * ((rate(passes(stratum.a), stratum.a.length) ?? 0) - (rate(passes(stratum.b), stratum.b.length) ?? 0));
    n += stratum.a.length + stratum.b.length;
  }
  return { gap: Math.round(weighted / used.reduce((sum, stratum) => sum + Math.min(stratum.a.length, stratum.b.length), 0)), n };
}

/** The alternative in `allowed` that beats `current` like-for-like by the margin, the largest gap first. */
function betterThan(trials: readonly StudyTrial[], current: Technique, allowed: readonly Technique[]): { technique: Technique; gap: number; n: number } | null {
  let best: { technique: Technique; gap: number; n: number } | null = null;
  for (const technique of allowed) {
    if (technique === current) continue;
    const comparison = likeForLike(trials, technique, current);
    if (comparison && comparison.gap >= LIKE_MARGIN && (!best || comparison.gap > best.gap)) best = { technique, ...comparison };
  }
  return best;
}

type TechniqueChoice = { technique: Technique; techniqueSource: 'activity' | 'preference' | 'experiment' | 'recommendation' };

function chooseTechnique(input: StudyCoachInput, recommendation: Technique, allowExperiment: boolean): TechniqueChoice {
  if (input.activity) return { technique: input.activity, techniqueSource: 'activity' };
  if (input.technique) return { technique: input.technique, techniqueSource: 'preference' };
  if (input.experiment && allowExperiment) return { technique: input.experiment, techniqueSource: 'experiment' };
  return { technique: recommendation, techniqueSource: 'recommendation' };
}

export function studyCoach(input: StudyCoachInput): TechniqueChoice & {
  bottleneck: Bottleneck; certainty: Certainty; reasons: string[]; recommendation: { technique: Technique; reason: string };
  support: 'worked' | 'partial' | 'guided' | 'independent';
  hintLevel: HintLevel; intakeRemaining: number; tutorInstruction: string; learnerSuggestion: string;
  calibration: { count: number; expected: number | null; observed: number | null; signedGap: number | null };
  transfer: ReturnType<typeof firstApplications>;
  outcomes: { technique: Technique; count: number; successes: number; delayedCount: number; delayedSuccesses: number }[];
} {
  // Scope: this node; the supplied related nodes only as a fallback when this node has too few measured answers. No other ID is read.
  const related = new Set(input.relatedConceptIds.filter((id) => id !== input.conceptId));
  const ownMeasured = input.trials.filter((trial) => trial.conceptId === input.conceptId && MEASURED.has(trial.verdict)).length;
  const fallback = ownMeasured < MIN_SAMPLE && input.trials.some((trial) => related.has(trial.conceptId) && MEASURED.has(trial.verdict));
  const history = input.trials
    .filter((trial) => trial.conceptId === input.conceptId || (fallback && related.has(trial.conceptId)))
    .sort((a, b) => time(b) - time(a) || b.answerSequence - a.answerSequence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const scoped = history.slice(0, RECENT_LIMIT);
  const measured = scoped.filter((trial) => MEASURED.has(trial.verdict));
  const unmeasured = scoped.length - measured.length;
  const cap: Certainty = fallback ? 'low' : 'high';
  const recent = measured.slice(0, MASTERY_WINDOW);
  const recentRate = rate(passes(recent), recent.length);
  const scopeReason = measured.length === 0
    ? 'Su questo concetto non ci sono ancora risposte misurate. Un primo tentativo serve a capire da dove partire.'
    : `${share(recent)} fra le risposte recenti.`;
  const reasons: string[] = [scopeReason];
  if (unmeasured > 0) reasons.push(`${unmeasured} risposte vuote o fuori tema non sono contate.`);

  const signals: Signal[] = [];
  // Struggle (§15.8.5, §15.8.10): persistent effort past the budget, a declared block, or help asked before any attempt.
  const persistent = input.priorAttempts >= STRUGGLE_BUDGET || (input.reflection === 'stuck' && input.priorAttempts >= 2);
  const lastFive = measured.slice(0, 5);
  const dontKnow = lastFive.filter((trial) => trial.verdict === 'dont_know').length;
  const veryHardFails = lastFive.filter((trial) => trial.difficulty === 'very_hard' && trial.verdict !== 'pass').length;
  const avoidance = (input.requestedHelp >= 2 && input.priorAttempts === 0) || dontKnow >= 2;
  if (persistent) signals.push({ bottleneck: 'struggle', certainty: 'medium', reasons: [`Dopo ${input.priorAttempts} tentativi sullo stesso punto, puoi vedere i passaggi prima di riprovare.`] });
  else if (input.reflection === 'stuck' || avoidance || veryHardFails >= 2) {
    const why: string[] = [];
    if (input.reflection === 'stuck') why.push('Blocco dichiarato nella riflessione.');
    if (input.requestedHelp >= 2 && input.priorAttempts === 0) why.push(`${input.requestedHelp} richieste di aiuto prima di un tentativo.`);
    if (dontKnow >= 2) why.push(`${dontKnow} «non so» nelle ultime ${lastFive.length} risposte.`);
    if (veryHardFails >= 2) why.push(`${veryHardFails} risposte non riuscite percepite come molto difficili nelle ultime ${lastFive.length}.`);
    signals.push({ bottleneck: 'struggle', certainty: 'low', reasons: why });
  }
  // Retrieval (§15.8.1): strong in session, weak at a distance.
  const delayed = measured.filter(isDelayed);
  const immediate = measured.filter((trial) => !isDelayed(trial));
  const delayedRate = rate(passes(delayed), delayed.length);
  const immediateRate = rate(passes(immediate), immediate.length);
  if (delayed.length >= 2 && immediate.length >= 2 && delayedRate !== null && immediateRate !== null && delayedRate <= 50 && immediateRate >= 70) {
    signals.push({ bottleneck: 'retrieval', certainty: capped(sizeCertainty(delayed.length + immediate.length), cap),
      reasons: [`Richiamo a distanza: ${share(delayed)}; nella sessione: ${share(immediate)}.`] });
  }
  // Connection (§15.8.2): basic recall holds, deeper levels or new applications do not; or a declared confusion with a supplied related node.
  const confusion = input.confusedWith !== null && related.has(input.confusedWith) ? input.confusedWith : null;
  const basic = measured.filter((trial) => trial.level === 1 && !trial.transfer);
  const advanced = measured.filter((trial) => trial.level > 1 || trial.transfer);
  const basicRate = rate(passes(basic), basic.length);
  const advancedRate = rate(passes(advanced), advanced.length);
  const shallow = basic.length >= 2 && advanced.length >= 2 && basicRate !== null && advancedRate !== null && basicRate >= 70 && advancedRate <= 50;
  if (shallow || confusion) {
    const why: string[] = [];
    if (shallow) why.push(`Livello base: ${share(basic)}; livelli avanzati o problemi nuovi: ${share(advanced)}.`);
    if (confusion) why.push('Confusione dichiarata con un concetto collegato.');
    signals.push({ bottleneck: 'connection', certainty: shallow ? capped(sizeCertainty(basic.length + advanced.length), cap) : 'low', reasons: why });
  }
  // Regulation (§15.8.3): the same technique keeps failing.
  const repeated = measured[0]?.technique ?? null;
  let repeatedFails = 0;
  for (const trial of measured) { if (repeated === null || trial.technique !== repeated || trial.verdict === 'pass') break; repeatedFails++; }
  if (repeated !== null && repeatedFails >= 3) {
    signals.push({ bottleneck: 'regulation', certainty: capped(sizeCertainty(repeatedFails), cap),
      reasons: [`Le ultime ${repeatedFails} risposte con ${label(repeated)} non sono riuscite.`] });
  }
  // Calibration (§15.8.9): declared confidence against measured results; positive gap = more confidence than results.
  const rated = measured.filter((trial) => trial.confidence !== null);
  const expected = rated.length === 0 ? null : Math.round(rated.reduce((sum, trial) => sum + Math.min(100, Math.max(0, trial.confidence ?? 0)), 0) / rated.length);
  const observed = rated.length === 0 ? null : Math.round(rated.reduce((sum, trial) => sum + (SCORE[trial.verdict] ?? 0), 0) / rated.length);
  const signedGap = expected === null || observed === null ? null : expected - observed;
  if (signedGap !== null && rated.length >= CALIBRATION_MIN && Math.abs(signedGap) >= CALIBRATION_GAP) {
    signals.push({ bottleneck: 'calibration', certainty: capped(sizeCertainty(rated.length), cap),
      reasons: [`Sicurezza media ${expected}%, risultato medio ${observed}% su ${rated.length} risposte: ${signedGap > 0 ? 'sicurezza più alta dei risultati' : 'risultati più alti della sicurezza'}.`] });
  } else if (recent.length >= MIN_SAMPLE && recentRate !== null && ((input.predictedDifficulty === 1 && recentRate <= 40) || (input.predictedDifficulty === 3 && recentRate >= 80))) {
    signals.push({ bottleneck: 'calibration', certainty: 'low',
      reasons: [`Difficoltà prevista ${input.predictedDifficulty === 1 ? 'bassa' : 'alta'}, ma ${share(recent)} recenti.`] });
  }
  // Return (§15.8.12): interrupted sessions.
  if (input.interruptions >= 2) {
    signals.push({ bottleneck: 'return', certainty: input.interruptions >= 4 ? 'medium' : 'low', reasons: [`${input.interruptions} interruzioni recenti.`] });
  }

  signals.sort((a, b) => ORDER.indexOf(a.bottleneck) - ORDER.indexOf(b.bottleneck));
  const primary = signals[0] ?? null;
  for (const signal of signals) reasons.push(...signal.reasons);
  if (!primary) reasons.push(measured.length < MIN_SAMPLE ? `Meno di ${MIN_SAMPLE} risposte misurate. Il consiglio è un punto di partenza.` : 'Le risposte non indicano una difficoltà precisa.');
  const bottleneck: Bottleneck = primary?.bottleneck ?? 'unmeasured';
  const certainty: Certainty = primary?.certainty ?? 'none';
  const struggling = bottleneck === 'struggle';

  const transfer = firstApplications(history, input.conceptId);
  const outcomes = TECHNIQUES.map((technique) => {
    const own = measured.filter((trial) => trial.technique === technique);
    const late = own.filter(isDelayed);
    return { technique, count: own.length, successes: passes(own), delayedCount: late.length, delayedSuccesses: passes(late) };
  }).filter((outcome) => outcome.count > 0);

  // Support fades with demonstrated success (§15.8.6); the struggle budget brings back the worked example.
  const advancedPass = transfer.count >= 2 && (transfer.rate ?? 0) >= 70;
  let support: 'worked' | 'partial' | 'guided' | 'independent' =
    persistent ? 'worked'
      : recentRate === null ? 'partial'
        : recentRate < 40 ? 'worked'
          : recentRate < 70 ? 'partial'
            : recent.length >= MIN_SAMPLE && (recentRate >= 85 || (advancedPass && recentRate >= 75)) ? 'independent' : 'guided';
  if (fallback && support === 'independent') support = 'guided';

  // Hint ladder (§15.8.5): one rung per request, in order; past the struggle budget, the explained solution.
  const hintLevel: HintLevel = input.activity ? 0 : persistent ? 5 : input.requestedHelp > 0 ? (Math.min(5, input.hintLevel + 1) as HintLevel) : input.hintLevel;
  // Information intake budget (§15.8.11).
  const budget = Math.max(1, INTAKE[input.minutes] - (input.interruptions >= 2 || struggling ? 1 : 0));
  const intakeRemaining = Math.max(0, budget - Math.max(0, input.consecutiveExplanations));
  const intakeReason = `Dopo ${input.consecutiveExplanations} spiegazioni di fila, prova a ricostruire il passaggio senza guardare.`;
  if (intakeRemaining === 0) reasons.push(intakeReason);

  const interleavable = confusion !== null && recentRate !== null && recentRate >= 50
    && input.trials.some((trial) => trial.conceptId === confusion && MEASURED.has(trial.verdict));
  const allowed: Record<Bottleneck, Technique[]> = {
    struggle: [], retrieval: ['retrieval', 'spacing', 'self_explanation', 'application'],
    connection: ['self_explanation', 'contrast', 'analogy', 'diagram', 'example', ...(interleavable ? ['interleaving' as const] : [])],
    regulation: TECHNIQUES.filter((technique) => technique !== repeated && technique !== 'interleaving'),
    calibration: ['retrieval', 'prediction', 'self_explanation'], return: ['spacing', 'retrieval'],
    unmeasured: TECHNIQUES.filter((technique) => technique !== 'interleaving'),
  };
  let evidenceTechnique: Technique;
  if (bottleneck === 'struggle') evidenceTechnique = avoidance && !persistent && input.reflection !== 'stuck' ? 'prediction' : 'example';
  else if (bottleneck === 'retrieval' || bottleneck === 'calibration') evidenceTechnique = 'retrieval';
  else if (bottleneck === 'connection') evidenceTechnique = interleavable ? 'interleaving' : confusion ? 'contrast' : 'self_explanation';
  else if (bottleneck === 'regulation') evidenceTechnique = (['self_explanation', 'retrieval', 'example', 'diagram'] as const).find((technique) => technique !== repeated) ?? 'retrieval';
  else if (bottleneck === 'return') evidenceTechnique = 'spacing';
  else if (ownMeasured === 0 && !fallback) evidenceTechnique = 'prediction';
  else if (recent.length < MIN_SAMPLE || recentRate === null) evidenceTechnique = 'retrieval';
  else evidenceTechnique = recentRate >= 80 ? 'application' : recentRate >= 50 ? 'retrieval' : 'example';
  let reason = primary ? primary.reasons.join(' ') : scopeReason;
  if (!struggling) {
    const better = betterThan(measured, evidenceTechnique, allowed[bottleneck]);
    if (better) {
      reason = `A parità di livello e formato, hai ottenuto ${better.gap} punti percentuali in più con ${label(better.technique)} rispetto a ${label(evidenceTechnique)} su ${better.n} risposte. Il confronto non dimostra quale metodo funzioni meglio.`;
      reasons.push(reason);
      evidenceTechnique = better.technique;
    }
    if (intakeRemaining === 0 && STUDY_STRATEGIES[evidenceTechnique].demonstration) {
      evidenceTechnique = measured.length > 0 ? 'retrieval' : 'prediction';
      reason = intakeReason;
    }
  }
  if (fallback) {
    const limit = 'Ci sono pochi dati su questo punto. Il confronto include anche argomenti collegati.';
    reason += ` ${limit}`;
    reasons.push(limit);
  } else if (measured.length > 0 && measured.length < MIN_SAMPLE && !primary) {
    reason += ' Sono poche per scegliere un metodo con sicurezza.';
  }
  const recommendation = { technique: evidenceTechnique, reason };

  const { technique, techniqueSource } = chooseTechnique(input, evidenceTechnique,
    !struggling && RANK[certainty] <= RANK.low && (input.experiment !== 'interleaving' || related.size > 0));
  let alternative: Technique | null = null;
  if (techniqueSource === 'activity') {
    reasons.push(`Tecnica scelta per questa attività: ${label(technique)}.`);
  } else if (techniqueSource === 'preference') {
    reasons.push(`Strategia preferita per il progetto: ${label(technique)}.`);
    if (evidenceTechnique !== technique && (RANK[certainty] >= RANK.medium || (repeated === technique && bottleneck === 'regulation'))) alternative = evidenceTechnique;
  } else if (techniqueSource === 'experiment') {
    reasons.push(`Esperimento personale con ${label(technique)}: nessuna evidenza più forte lo sostituisce.`);
  } else if (input.experiment !== null) {
    reasons.push(`Esperimento personale con ${label(input.experiment)} sospeso: le evidenze attuali indicano ${label(technique)}.`);
  }

  // Tutor instruction: one bounded action, built from the registry and the counters only.
  const strategy = STUDY_STRATEGIES[technique];
  const relatedId = confusion && /^[a-zA-Z0-9_.-]{1,64}$/.test(confusion) ? confusion : null;
  // Help the learner asked for, or an exhausted effort budget, comes before a prediction: the suggestion must not ask for one.
  const prediction = technique !== 'prediction' ? null : input.activity ? 'predict' : persistent ? 'solution' : input.requestedHelp > 0 ? 'help' : 'predict';
  const lines: string[] = [];
  if (prediction ? prediction === 'predict' : !input.requestedHelp || input.activity) {
    if (input.activity) lines.push(`Per questa sola attività la richiesta esplicita è ${label(technique)}. Prevale su partenza, grado di guida e messaggiSenzaProva.`);
    lines.push(strategy.instruction);
    if (technique === 'contrast' || technique === 'interleaving') {
      lines.push(relatedId ? `Distingui il caso attivo da quello del concetto ${relatedId}.` : 'Usa due casi di questo stesso concetto, senza introdurre un altro nodo.');
    }
  }
  if (input.activity) {
    lines.push(strategy.demonstration
      ? 'Usa explain o artifact. Scegli dati diversi da quelli della domanda aperta, senza risolverla.'
      : prediction ? 'Usa artifact con predict, oppure ask se non si possono scrivere opzioni distinte. Attendi la scelta. Non anticipare la risposta o la soluzione.'
      : 'Usa ask e attendi il tentativo. Non anticipare la risposta o la soluzione.');
    lines.push('Non valutare messaggi precedenti. Resta sul nodo attivo, senza esercizi valutati.');
  } else {
    if (!prediction && !input.requestedHelp && !persistent) {
      if (technique !== 'retrieval' && intakeRemaining > 0) lines.push({
        worked: 'Dai un esempio svolto completo prima di chiedere un tentativo.',
        partial: 'Dai un esempio con alcuni passaggi da completare.',
        guided: 'Proponi un problema con una domanda guida, senza svolgerlo.',
        independent: 'Proponi un problema da risolvere in autonomia, senza aiuti iniziali.',
      }[support]);
      if (intakeRemaining === 0) lines.push('Non aggiungere spiegazioni: chiedi subito una previsione, un richiamo o un\'applicazione.');
      else lines.push(`Al massimo ${intakeRemaining} ${intakeRemaining === 1 ? 'breve spiegazione' : 'brevi spiegazioni'} prima di chiedere un'azione.`);
    }
    if (persistent) lines.push('Il budget di fatica è esaurito: smetti di aumentare lo sforzo e passa alla soluzione spiegata.');
    else if (input.requestedHelp > 0) lines.push(`Dai solo l'aiuto di livello ${hintLevel} su 5 (${['nessuno', 'richiamo al concetto', 'domanda guida', 'suggerimento esplicito', 'passo intermedio', 'soluzione spiegata'][hintLevel]}).`);
    if (!prediction && measured[0] && measured[0].verdict !== 'pass') lines.push("Tratta l'ultimo errore come informazione: chiedi in una riga se è mancato il concetto, un passaggio o l'attenzione, senza giudizi.");
    if (!prediction && bottleneck === 'calibration') lines.push('Chiedi la sicurezza da 0 a 100 prima del riscontro.');
  }
  lines.push('Una sola azione alla volta. Gli aiuti valgono solo per le domande della chat: negli esercizi valutati non dare indizi né la soluzione.');

  // Learner suggestion: a concrete next step, a practical return objective and a one-line reflection.
  const action: Record<Technique, string> = {
    retrieval: 'Prova a ricostruire il punto a memoria, senza guardare gli appunti.',
    spacing: 'Fermati qui con un richiamo breve e riprendi il punto in una prossima sessione.',
    self_explanation: 'Spiega con parole tue perché funziona e a cosa si collega.',
    contrast: relatedId ? 'Confronta i due concetti su un caso concreto. Qual è la differenza decisiva?' : 'Confronta due casi dello stesso concetto. Qual è la differenza decisiva?',
    prediction: 'Scegli e conferma la tua previsione. Poi confrontala con il risultato. Non è un voto.',
    example: 'Segui un esempio svolto, poi completa da solo un caso simile.',
    analogy: "Usa un'analogia familiare e cerca dove smette di funzionare.",
    diagram: 'Disegna le relazioni principali in uno schema minimo.',
    application: 'Prova il concetto su un problema nuovo, in un contesto diverso.',
    interleaving: 'Alterna tipi di problemi simili. Prima di risolverli, scegli quale regola applicare.',
  };
  const suggestion = [prediction === 'help' ? 'Usa l\'aiuto che hai chiesto, un passaggio alla volta.' : prediction === 'solution' ? 'Segui la soluzione spiegata, un passaggio alla volta.' : action[technique]];
  if (!prediction && alternative) suggestion.push(`In base ai tuoi risultati potresti provare anche: ${STUDY_STRATEGIES[alternative].label.toLowerCase()}.`);
  if (!prediction && bottleneck === 'calibration' && signedGap !== null && Math.abs(signedGap) >= CALIBRATION_GAP) {
    suggestion.push(signedGap > 0 ? 'Prima dell\'esito indica quanto sei sicuro: finora la sicurezza ha superato i risultati.' : 'Finora i risultati hanno superato la sicurezza indicata: continua a indicarla prima dell\'esito per vedere se la distanza resta.');
  }
  if (!prediction && struggling && !persistent && !strategy.demonstration) suggestion.push('Prova prima tu. È una domanda della chat, non una prova valutata.');
  if (input.interruptions >= 2 || bottleneck === 'retrieval') suggestion.push('Obiettivo di ritorno: domani 5 minuti per un richiamo su questo punto.');
  else suggestion.push(`Obiettivo per questa sessione: ${input.minutes === 5 ? 'una domanda' : input.minutes === 15 ? 'due o tre domande' : 'un problema completo'} su questo punto.`);
  if (input.reflection === 'uncertain') suggestion.push('Scrivi quale passaggio non è chiaro: si riparte da lì.');
  else if (input.reflection === null) suggestion.push('Alla fine, in una riga: cosa è chiaro e cosa no?');

  return {
    bottleneck, certainty, reasons, recommendation, technique, techniqueSource, support, hintLevel, intakeRemaining,
    tutorInstruction: lines.join(' '), learnerSuggestion: suggestion.join(' '),
    calibration: { count: rated.length, expected, observed, signedGap }, transfer, outcomes,
  };
}
