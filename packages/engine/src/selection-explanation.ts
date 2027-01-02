import type { ExerciseDifficultyBand } from './exercises';

/** The audit fields of a stored selection decision (or of the decision of a block): the only thing the historical reasons are read from. */
export interface SelectionExplainable {
  readonly policyVersion: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: 1 | 2 | 3;
  readonly recentEvidenceIds: readonly string[];
  readonly learnerRequest:
    | { readonly status: 'none' }
    | { readonly status: 'verified'; readonly kind: string; readonly quote: string }
    | { readonly status: 'ignored'; readonly kind: string; readonly quote: string; readonly reason: 'quote_not_found' };
  readonly requestedBand: ExerciseDifficultyBand | null;
  /** Absent in decisions of the first policy version. */
  readonly availability?: 'requested_band' | 'band_unavailable' | 'no_new_item' | 'no_eligible_item' | 'verification_unavailable' | null;
  readonly ruleApplied: string;
  readonly notes: readonly string[];
  readonly candidateItemId?: string | undefined;
  readonly candidatePoolItemVersion?: string | undefined;
  readonly selectedBand?: ExerciseDifficultyBand | undefined;
  /** Whether the memory review of the target was due when the choice was made; absent when the policy did not record it. */
  readonly recallDue?: boolean | undefined;
  /** Whether no hard item the learner has never seen was eligible; absent when the policy did not record it. */
  readonly hardCeiling?: boolean | undefined;
  /** The band of the last valid trial, where the band rules start from; absent when the policy did not record it. */
  readonly baseBand?: ExerciseDifficultyBand | undefined;
  /** Whether the last two valid trials were both not passed; absent when the policy did not record it. */
  readonly persistentError?: boolean | undefined;
  /** Set on the decision of a block, which has no candidate. */
  readonly blockedReason?: 'persistent_error' | 'history_item_missing' | 'no_new_item' | 'verification_unavailable' | undefined;
}

export type SelectionStepKind =
  | 'recent_window' | 'learner_request' | 'persistent_error' | 'band' | 'recall' | 'fixed' | 'hard_ceiling' | 'availability' | 'candidate';

export interface SelectionStep {
  readonly kind: SelectionStepKind;
  /** The rule the step is about: the applied band rule itself for `band`. */
  readonly rule: string;
  /** Whether the step moved the choice (a rule that was looked at and did nothing is `false`, and still shown). */
  readonly applied: boolean;
  readonly text: string;
}

export interface SelectionExplanation {
  readonly policyVersion: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: 1 | 2 | 3;
  readonly ruleApplied: string;
  readonly requestedBand: ExerciseDifficultyBand | null;
  readonly selectedBand?: ExerciseDifficultyBand;
  readonly availability?: NonNullable<SelectionExplainable['availability']>;
  readonly candidateItemId?: string;
  readonly blockedReason?: NonNullable<SelectionExplainable['blockedReason']>;
  /** The request as the tester reads it: the words of a quote that was not verified are the model's and are not published. */
  readonly learnerRequest:
    | { readonly status: 'none' }
    | { readonly status: 'verified'; readonly kind: string; readonly quote: string }
    /** The words of an unverified quote are the model's: the previous tester client still requires a string here, so it is the empty redaction. */
    | { readonly status: 'ignored'; readonly kind: string; readonly quote: ''; readonly reason: 'quote_not_found' };
  readonly notes: readonly string[];
  readonly steps: readonly SelectionStep[];
}

/** The quote an erasure replaced: the words of the message are gone. */
const ERASED_QUOTE = 'cancellato su richiesta';

const bandName: Record<ExerciseDifficultyBand, string> = { easy: 'facile', intermediate: 'intermedia', hard: 'difficile' };
const band = (value: ExerciseDifficultyBand | null | undefined) => value ? bandName[value] : 'nessuna';
const requestWords: Record<string, string> = { more_challenge: 'più sfida', consolidate: 'consolidare', less_load: 'meno carico' };

/** What a one-step shift did: it moved, or the band was already at that edge of the scale and stayed (an older decision does not say which). */
function shifted(e: SelectionExplainable, direction: 1 | -1): string {
  const up = direction === 1;
  if (e.baseBand === undefined) return `la fascia si sposta di un gradino ${up ? 'verso l’alto' : 'verso il basso'}, fermandosi al limite della scala (richiesta: ${band(e.requestedBand)}).`;
  if (e.baseBand === e.requestedBand) return `la fascia è già ${band(e.baseBand)}, il limite della scala: non può ${up ? 'salire' : 'scendere'} e resta ${band(e.requestedBand)}.`;
  return `la fascia ${up ? 'sale' : 'scende'} di un gradino, da ${band(e.baseBand)} a ${band(e.requestedBand)}.`;
}

/** One sentence for each band rule of the policy. */
const ruleText: Record<string, (explained: SelectionExplainable) => string> = {
  initial_intermediate: () => 'Nessuna prova nella finestra recente: si parte dalla fascia intermedia.',
  initial_easy_pretest: () => 'Domanda del pretest senza prove nella finestra recente: si parte dalla fascia facile, con una domanda breve.',
  easy_pass_increases_band: (e) => `L’ultima prova è stata superata e dichiarata facile: ${shifted(e, 1)}`,
  pass_keeps_band: (e) => `L’ultima prova è stata superata senza dichiararla facile: la fascia resta la stessa (${band(e.requestedBand)}).`,
  non_pass_keeps_band: (e) => `L’ultima prova non è stata superata: la fascia non scende da sola, resta ${band(e.requestedBand)}.`,
  completes_missing_points: () => 'L’ultima risposta era giusta in parte: si chiede di nuovo la stessa domanda, solo per i punti che mancano. Gli altri restano validi.',
  learner_more_challenge: (e) => `Richiesta verificata del learner («più sfida»): ${shifted(e, 1)}`,
  learner_consolidate: (e) => `Richiesta verificata del learner («consolidare»): ${shifted(e, -1)}`,
  learner_less_load: (e) => `Richiesta verificata del learner («meno carico»): ${shifted(e, -1)}`,
  persistent_error_after_help_keeps_band: (e) => `Due prove di fila non superate, ma dopo un aiuto del Tutor si riparte dalla stessa fascia (${band(e.requestedBand)}).`,
  persistent_error_blocked: () => 'Due prove di fila non superate e nessun aiuto del Tutor né richiesta verificata dopo: nessun altro esercizio finché qualcosa cambia.',
  history_item_missing: () => 'L’item dell’ultima prova non è più nel pool alla stessa versione: la scelta non può partire da lì e non si somministra nulla.',
};

/**
 * The reasons of a selection in words, in the order the policy applied its rules: the window of evidence, the learner's request, the persistent
 * error, the band, the memory review, the fixed constraints, the hard ceiling, the availability of the band, the item chosen. Read from the decision
 * stored with the administration (or with the block) only: a function of it and of nothing that has happened since, so it reads the same
 * before and after the outcome. Elo is never a criterion of the band, and the stored observed rating is not read here.
 */
export function explainSelection(decision: SelectionExplainable): SelectionExplanation {
  const { learnerRequest, notes } = decision;
  const has = (note: string) => notes.includes(note);
  const steps: SelectionStep[] = [];

  const window = decision.recentEvidenceIds.length;
  steps.push({
    kind: 'recent_window', rule: 'recent_window', applied: window > 0,
    text: window > 0
      ? `Finestra recente: le ultime ${window} prove valide di ${decision.targetId} (revisione ${decision.targetRevision}, livello ${decision.level}), in qualsiasi sessione; contestate, invalidate, dopo un chiarimento o per guasto tecnico non contano.`
      : `Finestra recente: nessuna prova valida di ${decision.targetId} (revisione ${decision.targetRevision}, livello ${decision.level}).`,
  });

  if (learnerRequest.status === 'verified') {
    const words = learnerRequest.quote === ERASED_QUOTE ? 'la citazione è stata cancellata su richiesta' : `«${learnerRequest.quote}»`;
    steps.push({ kind: 'learner_request', rule: 'learner_request', applied: true, text: `Richiesta del learner verificata (${requestWords[learnerRequest.kind] ?? learnerRequest.kind}): ${words}, scritta dopo l’ultimo esercizio.` });
  } else if (learnerRequest.status === 'ignored') {
    steps.push({ kind: 'learner_request', rule: 'learner_request', applied: false, text: `Richiesta del learner ignorata (${requestWords[learnerRequest.kind] ?? learnerRequest.kind}): citazione non trovata tra i messaggi scritti dopo l’ultimo esercizio; la scelta resta quella della policy.` });
  } else {
    steps.push({ kind: 'learner_request', rule: 'learner_request', applied: false, text: 'Nessuna richiesta del learner citata per questa scelta.' });
  }

  const clearedByHelp = has('persistent_error_cleared_by_help');
  const clearedByRequest = has('persistent_error_cleared_by_request');
  const blockedByError = decision.ruleApplied === 'persistent_error_blocked';
  steps.push({
    kind: 'persistent_error', rule: 'persistent_error', applied: clearedByHelp || clearedByRequest || blockedByError,
    text: clearedByHelp ? 'Errore persistente (due prove di fila non superate) superato da un aiuto del Tutor sul punto: si riparte dalla stessa fascia.'
      : clearedByRequest ? 'Errore persistente (due prove di fila non superate) superato da una richiesta verificata del learner.'
        : blockedByError ? 'Errore persistente: due prove di fila non superate, senza aiuto né richiesta verificata dopo.'
          : decision.persistentError === true ? 'Errore persistente (due prove di fila non superate) presente, ma il blocco vale solo durante lo studio guidato: questa scelta non è stata fermata.'
            : decision.persistentError === false ? 'Nessun errore persistente: le ultime due prove della finestra non sono entrambe non superate.'
              : 'Nessun blocco per errore persistente su questa scelta.',
  });

  steps.push({ kind: 'band', rule: decision.ruleApplied, applied: true, text: (ruleText[decision.ruleApplied] ?? ((e: SelectionExplainable) => `Regola ${e.ruleApplied}: fascia richiesta ${band(e.requestedBand)}.`))(decision) });

  // The fixed constraints decide which items the recall filter can see: they come first. A block before the pool was read never ran them.
  if (decision.ruleApplied !== 'persistent_error_blocked' && decision.ruleApplied !== 'history_item_missing' && decision.ruleApplied !== 'completes_missing_points') {
    steps.push({ kind: 'fixed', rule: 'fixed_constraints', applied: true, text: `Vincoli fissi: solo item validati di ${decision.targetId} (revisione ${decision.targetRevision}) al livello ${decision.level}, non ritirati e diversi dall’ultimo somministrato.` });
  }

  if (decision.recallDue !== undefined || has('recall_not_measured') || has('recall_due_ignored_for_level')) {
    const due = decision.recallDue === true || has('recall_not_measured') || has('recall_due_ignored_for_level');
    const ignored = has('recall_due_ignored_for_level');
    const unmeasured = has('recall_not_measured');
    steps.push({
      kind: 'recall', rule: 'recall_due', applied: due && !ignored && !unmeasured,
      text: !due ? 'Richiamo: il ripasso del target non è ancora in scadenza.'
        : ignored ? 'Richiamo in scadenza, ma solo il livello 2 misura il richiamo: a questo livello non cambia la scelta.'
          : unmeasured ? `Richiamo in scadenza, ma nel pool non c’è un item che lo misuri: richiamo non misurato${decision.candidateItemId ? ', si somministra un item ordinario' : ''}.`
            : 'Richiamo in scadenza (secondo la pianificazione FSRS): si scelgono solo item che misurano il richiamo, prima della fascia.',
    });
  }


  if (decision.hardCeiling !== undefined) {
    steps.push({
      kind: 'hard_ceiling', rule: 'hard_ceiling', applied: decision.hardCeiling,
      text: decision.hardCeiling ? 'Tetto difficile: non c’è un item difficile mai visto; gli item difficili già visti non tornano.' : 'Tetto difficile non raggiunto: la scelta non è limitata dagli item difficili già visti.',
    });
  }

  const availability = decision.availability;
  if (availability) {
    const fellBack = decision.selectedBand !== undefined && decision.requestedBand !== null && decision.selectedBand !== decision.requestedBand;
    steps.push({
      kind: 'availability', rule: 'band_availability', applied: availability !== 'requested_band',
      text: availability === 'requested_band' ? `Fascia ${band(decision.requestedBand)} disponibile nel pool.`
        : availability === 'band_unavailable' ? `Fascia ${band(decision.requestedBand)} non disponibile${fellBack ? `: si usa la più vicina (${band(decision.selectedBand)})` : ''}${has('verification_unavailable') ? ' e non se ne può preparare un’altra ora (verifica non disponibile)' : '; se ne chiede una nuova in background'}.`
          : availability === 'no_new_item' ? `Nessun nuovo esercizio: il target ha già le evidenze richieste a questo livello e non si genera nulla${fellBack ? `; la scelta passa alla fascia ${band(decision.selectedBand)}` : ''}.`
            : availability === 'no_eligible_item' ? 'Nessun item idoneo nel pool: se ne prepara uno e lo si somministra appena pronto.'
              : 'Verifica non disponibile: la preparazione non è disponibile ora e non viene riprovata da sola.',
    });
  }
  if (has('first_recall_outside_band')) {
    steps.push({ kind: 'recall', rule: 'first_recall', applied: true, text: `Primo richiamo: il target non ha ancora una misura del richiamo e nella fascia ${band(decision.requestedBand)} non c’è un item mai visto che la dia; si usa quello della fascia ${band(decision.selectedBand)}.` });
  }

  if (decision.candidateItemId) {
    steps.push({ kind: 'candidate', rule: 'candidate_choice', applied: true, text: `Candidato scelto: ${decision.candidateItemId}${decision.candidatePoolItemVersion ? ` (versione ${decision.candidatePoolItemVersion})` : ''}, nella fascia ${band(decision.selectedBand)}: tra gli idonei, quello mai mostrato o usato meno di recente.` });
  }

  return {
    policyVersion: decision.policyVersion, targetId: decision.targetId, targetRevision: decision.targetRevision, level: decision.level,
    ruleApplied: decision.ruleApplied, requestedBand: decision.requestedBand,
    ...(decision.selectedBand ? { selectedBand: decision.selectedBand } : {}),
    ...(availability ? { availability } : {}),
    ...(decision.candidateItemId ? { candidateItemId: decision.candidateItemId } : {}),
    ...(decision.blockedReason ? { blockedReason: decision.blockedReason } : {}),
    learnerRequest: learnerRequest.status === 'ignored' ? { status: 'ignored', kind: learnerRequest.kind, quote: '', reason: learnerRequest.reason } : learnerRequest, notes, steps,
  };
}

/**
 * A decision as stored, whatever the policy version that stored it. The first version kept the whole decision: the chosen item nested under
 * `candidate` and the band fallback only as a note, with no `availability`. Only what was stored is projected: the identifier and band of the
 * item it chose, and the fallback its note recorded. Nothing is read from the pool as it is now, and no signal the version did not record is invented.
 */
export function normalizeStoredSelection(stored: unknown): SelectionExplainable {
  const { candidate, ...rest } = stored as SelectionExplainable & { candidate?: { itemId?: unknown; difficultyBand?: ExerciseDifficultyBand } };
  return {
    ...rest,
    ...(rest.candidateItemId === undefined && typeof candidate?.itemId === 'string' ? { candidateItemId: candidate.itemId } : {}),
    ...(rest.selectedBand === undefined && candidate?.difficultyBand ? { selectedBand: candidate.difficultyBand } : {}),
    ...(rest.availability === undefined && rest.notes.includes('difficulty_band_unavailable') ? { availability: 'band_unavailable' as const } : {}),
  };
}
