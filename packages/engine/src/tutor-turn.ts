import { STUDY_STRATEGIES, type Technique } from './study-coach';

/**
 * Rules the code applies to a Tutor turn before any effect (Tutor spec, «Regole applicate
 * dal codice» and «Correzioni e guasti del turno»). The model proposes; these functions
 * decide whether a call runs, closes the turn, or goes back to the Tutor with a reason.
 */

/** `open_node` (ONECHAT, D13): the Tutor opens another node of the map; the chat moves there. */
export type PedagogicalAction = 'ask' | 'explain' | 'artifact' | 'exercise' | 'next' | 'open_node';

/**
 * `study`: ordinary activity on a node. `clarification`: a «La domanda non è chiara» round on
 * an open administration. `review`: conversation between the trials of a review plan.
 * `explain_again`: the answer to «Spiegami di nuovo questo» of a pretest or test-out, explanatory only.
 * `exercise_comment`: the outcome of an exercise requested in chat, before handing the floor back to the learner.
 * `preparation`: a message written while the project is being prepared (competenze, roadmap): no node, explanatory only.
 */
export type TutorTurnMode = 'study' | 'clarification' | 'review' | 'explain_again' | 'exercise_comment' | 'preparation' | { readonly activity: Technique };

export const INTERNAL_READ_LIMIT = 5;
export const INTERNAL_READ_LIMIT_WITH_REPOSITORY = 15;
export const REJECTED_RESPONSE_LIMIT = 3;

export interface TutorTurnLimits {
  readonly internalReads: number;
  readonly internalReadsWithRepository: number;
  readonly rejectedResponses: number;
}

export const DEFAULT_TUTOR_TURN_LIMITS: TutorTurnLimits = {
  internalReads: INTERNAL_READ_LIMIT,
  internalReadsWithRepository: INTERNAL_READ_LIMIT_WITH_REPOSITORY,
  rejectedResponses: REJECTED_RESPONSE_LIMIT,
};

export interface TutorTurnState {
  readonly mode: TutorTurnMode;
  /** The turn answers a «Riformula» request. */
  readonly rephrase: boolean;
  /** Internal tools already run in this turn. */
  readonly internalReads: number;
  /** The project has an imported repository; attachments alone do not count. */
  readonly hasRepository: boolean;
  /** Responses already refused in this turn. */
  readonly rejectedResponses: number;
  /** The learner actually asked to move on in the event that started this turn. */
  readonly learnerRequestedNext: boolean;
}

export type TutorToolCall =
  | { readonly kind: 'internal'; readonly name: string; readonly argumentError?: string }
  | {
      readonly kind: 'pedagogical';
      readonly action: PedagogicalAction;
      readonly argumentError?: string;
      /** An explicit question attached to an explanation or a block. */
      readonly asksQuestion?: true;
      /** A `predict` block: the learner chooses before seeing the result. */
      readonly predicts?: true;
      /** Only for `next`. */
      readonly reason?: 'objective_met' | 'stuck' | 'learner_request';
    }
  | { readonly kind: 'unknown'; readonly name: string };

export type TutorRejectionReason =
  | 'no_action'
  | 'multiple_calls'
  | 'unknown_tool'
  | 'invalid_arguments'
  | 'blocked_in_clarification'
  | 'blocked_in_activity'
  | 'blocked_in_review'
  | 'blocked_in_explain_again'
  | 'blocked_in_exercise_comment'
  | 'blocked_in_preparation'
  | 'blocked_in_rephrase'
  | 'read_limit'
  | 'next_without_request';

export type TutorTurnDecision =
  /** Run the read-only tool and give its result back to the model; not a correction. */
  | { readonly decision: 'run_internal_tool'; readonly name: string; readonly internalReads: number }
  /** Valid and allowed: commit the action and close the turn. */
  | { readonly decision: 'confirm_action'; readonly action: PedagogicalAction }
  /** Refused before any effect. `feedback` goes back to the Tutor unless the turn has failed. */
  | {
      readonly decision: 'reject';
      readonly reason: TutorRejectionReason;
      readonly feedback: string;
      readonly rejectedResponses: number;
      /** The correction budget is spent: «Il Tutor non è riuscito a rispondere» with «Riprova». */
      readonly turnFailed: boolean;
    };

export const REPHRASE_LABELS = {
  shorter: 'più breve', example: 'con un esempio', diagram: 'con un diagramma', detailed: 'più dettagliata', contrast: 'confronta due casi',
  challenge: 'applica il principio a un caso nuovo', simplify: 'più semplice', code: 'mostrami il codice',
} as const;
export type RephraseChoice = keyof typeof REPHRASE_LABELS;

function blockedAction(state: TutorTurnState, call: Extract<TutorToolCall, { kind: 'pedagogical' }>): { reason: TutorRejectionReason; feedback: string } | undefined {
  if (typeof state.mode === 'object') {
    const { demonstration } = STUDY_STRATEGIES[state.mode.activity];
    const allowed = demonstration ? call.action === 'explain' || call.action === 'artifact' : call.action === 'ask' || (state.mode.activity === 'prediction' && call.predicts === true);
    return allowed ? undefined : { reason: 'blocked_in_activity', feedback: demonstration
      ? 'Mostra la tecnica scelta sul nodo attivo con `explain` o `artifact`, senza prova valutata.'
      : state.mode.activity === 'prediction' ? 'Usa `artifact` con un blocco `predict`, oppure `ask`, sul nodo attivo. Aspetta la scelta prima di spiegare, senza prova valutata.'
      : 'Usa `ask` sul nodo attivo. Aspetta il tentativo prima di spiegare, senza prova valutata.' };
  }
  if (state.mode === 'clarification') {
    // The only admitted action of a clarification round.
    return call.action === 'explain'
      ? undefined
      : { reason: 'blocked_in_clarification', feedback: 'Durante un chiarimento è ammesso soltanto un `explain` che chiarisce la domanda dell’esercizio, senza aiutare a risolverlo.' };
  }
  if (state.mode === 'explain_again') {
    // The learner explicitly asked to hear the target again: only an explanation answers.
    return call.action === 'explain' || call.action === 'artifact'
      ? undefined
      : { reason: 'blocked_in_explain_again', feedback: 'Il learner ha chiesto di rispiegare un obiettivo dopo due prove non riuscite: rispondi soltanto con `explain` o `artifact`, senza `ask`, `exercise` o `next`.' };
  }
  if (state.mode === 'exercise_comment' && (call.asksQuestion || (call.action !== 'explain' && call.action !== 'artifact'))) {
    return { reason: 'blocked_in_exercise_comment', feedback: 'La prova richiesta è già conclusa. Commenta il suo esito con `explain` o `artifact`, senza `question` o `predict`. Non aprire un’altra attività.' };
  }
  if (state.mode === 'preparation') {
    // No node is in study yet: the Tutor answers and points to the step of the preparation; the steps themselves are the learner's commands.
    return call.action === 'explain'
      ? undefined
      : { reason: 'blocked_in_preparation', feedback: 'Il progetto è ancora in preparazione: rispondi soltanto con `explain`, senza `ask`, `artifact`, `exercise` o `next`.' };
  }
  if (state.rephrase && (call.action !== 'explain' || call.asksQuestion)) {
    // The learner chose a form of the same explanation: only an `explain` is that.
    return { reason: 'blocked_in_rephrase', feedback: 'Il learner ha chiesto di riformulare un tuo messaggio: rispondi soltanto con `explain`, nella forma scelta, senza `question`, `ask`, `artifact`, `exercise` o `next`.' };
  }
  if (state.mode === 'review' && (call.action === 'exercise' || call.action === 'next' || call.action === 'open_node')) {
    return { reason: 'blocked_in_review', feedback: 'Durante una review le prove e l’avanzamento li decide il piano: usa `ask`, `explain` o `artifact`.' };
  }
  if (call.action === 'next' && call.reason === 'learner_request' && !state.learnerRequestedNext) {
    return { reason: 'next_without_request', feedback: 'Il learner non ha chiesto di passare oltre: scegli un altro motivo o un’altra azione.' };
  }
  return undefined;
}

/**
 * Judges one model response of a Tutor turn. Exactly one tool call is expected: a response
 * with none or with several is refused as a whole, so no partial effect can happen.
 */
export function judgeTutorResponse(state: TutorTurnState, calls: readonly TutorToolCall[], limits: TutorTurnLimits = DEFAULT_TUTOR_TURN_LIMITS): TutorTurnDecision {
  const reject = (reason: TutorRejectionReason, feedback: string): TutorTurnDecision => {
    const rejectedResponses = state.rejectedResponses + 1;
    return { decision: 'reject', reason, feedback, rejectedResponses, turnFailed: rejectedResponses >= limits.rejectedResponses };
  };

  const [call, ...others] = calls;
  if (!call) return reject('no_action', 'Ogni risposta deve chiamare uno strumento: chiudi il turno con una sola azione fra `ask`, `explain`, `artifact`, `exercise` e `next`.');
  if (others.length > 0) return reject('multiple_calls', 'Una sola chiamata per risposta: nessuna delle chiamate è stata eseguita.');
  if (call.kind === 'unknown') return reject('unknown_tool', `Lo strumento «${call.name}» non esiste.`);
  if (call.argumentError !== undefined) return reject('invalid_arguments', `Argomenti non validi: ${call.argumentError}`);

  if (call.kind === 'internal') {
    const limit = state.hasRepository ? limits.internalReadsWithRepository : limits.internalReads;
    if (state.internalReads >= limit) {
      return reject('read_limit', `Hai già fatto ${limit} letture in questo turno: ora serve un’azione pedagogica.`);
    }
    return { decision: 'run_internal_tool', name: call.name, internalReads: state.internalReads + 1 };
  }

  const blocked = blockedAction(state, call);
  if (blocked) return reject(blocked.reason, blocked.feedback);
  return { decision: 'confirm_action', action: call.action };
}
