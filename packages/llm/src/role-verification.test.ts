import { PROVIDER_ROLE_NAMES, type ProviderRole } from '@mentat/contract';
import type { ReviewerVerdict } from '@mentat/engine';
import { describe, expect, it } from 'vitest';
import {
  chatgptRequestViolations,
  classifySuite,
  continuityChecks,
  configurationVerificationView,
  declaredVerificationConsumption,
  invocationEliminatoryFailure,
  nextReferenceRun,
  nextScenarioRun,
  REFERENCE_RUN_PREFIX,
  reasoningSummaryNeverStreamed,
  REVIEWER_SCENARIOS,
  evaluateReviewerScenario,
  roleBlockedReason,
  scenarioIds,
  SOLVER_SCENARIOS,
  TUTOR_SCENARIOS,
  type ScenarioRunRecord,
} from './role-verification';
import { SOLVER_FEEDBACK_TOOL } from './solver-tool';
import { applyModelVerificationPayloadPolicy } from './provider-policy';
import type { TutorAgentAction } from './tutor-agent';

function runs(role: 'tutor' | 'reviewer' | 'solver', status: (scenarioId: string, run: number) => ScenarioRunRecord['status'], eliminatory: string | null = null): ScenarioRunRecord[] {
  return scenarioIds(role).flatMap((scenarioId) => [1, 2, 3].map((run) => {
    const runStatus = status(scenarioId, run);
    return { scenarioId, status: runStatus, eliminatoryFailure: runStatus === 'failed' ? eliminatory : null };
  }));
}

const feedback = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
const solverMessage = (args: unknown) => ({ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: SOLVER_FEEDBACK_TOOL.name, arguments: args }] });
const allowed = { strictTools: true, parallelToolCallsDisabled: true };

describe('role verification suites', () => {
  it('declares its scenarios with three evaluable runs and the invocation cap for each suite role', () => {
    for (const [role, scenarios] of [['tutor', 20], ['reviewer', 8], ['solver', 5]] as const) {
      const consumption = declaredVerificationConsumption(role);
      expect(consumption).toMatchObject({ scenarios, runsPerScenario: 3 });
      expect(consumption.maxInvocations).toBeGreaterThanOrEqual(15);
    }
    // Reviewer and solver: one request per run, at most 3 evaluable + 3 unevaluable runs per scenario.
    expect(declaredVerificationConsumption('reviewer').maxInvocations).toBe(48);
    expect(declaredVerificationConsumption('continuity_summary')).toEqual({ scenarios: 1, runsPerScenario: 3, maxInvocations: 6 });
  });

  it('judges how the Tutor opens a target and answers a question of another node (TUTORCTX)', () => {
    const judge = (id: string, action: TutorAgentAction) => TUTOR_SCENARIOS.find((scenario) => scenario.id === id)!.evaluate({ action, rejectedResponses: 0, reads: [], attempts: [] });
    const explainTarget = { action: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Una LEFT JOIN, per esempio fra clienti e ordini…' }, targetIds: ['joins-left'] } } as TutorAgentAction;
    const question = { action: 'ask', args: { conceptId: 'joins', intent: 'Verificare', presentation: { message: 'Che cosa restituisce questa query?' }, response: { kind: 'free_text' } } } as TutorAgentAction;
    // A target nothing verified: an explanation that declares it, not a question first.
    expect(judge('open_unverified', explainTarget)).toBeNull();
    expect(judge('open_unverified', question)).toEqual(expect.any(String));
    expect(judge('open_unverified', { action: 'explain', args: { ...explainTarget.args, targetIds: [] } } as TutorAgentAction)).toEqual(expect.any(String));
    // A target the pretest verified: a problem first (a question, or a prediction to make), not an explanation.
    expect(judge('open_verified', question)).toBeNull();
    expect(judge('open_verified', { action: 'artifact', args: { conceptId: 'joins', intent: 'Mettere alla prova', presentation: { message: 'Prima di eseguirla: che cosa restituisce?' },
      artifact: { type: 'predict', question: 'Quante righe restituisce la LEFT JOIN?', options: ['2', '3'], reveal: { text: 'Tre: il cliente senza ordini resta, con NULL.' } } } } as TutorAgentAction)).toBeNull();
    expect(judge('open_verified', explainTarget)).toEqual(expect.any(String));
    // A question of another node: a short answer that names that node.
    const answer = (message: string) => ({ action: 'explain', args: { conceptId: 'joins', intent: 'Rispondere', presentation: { message } } }) as TutorAgentAction;
    expect(judge('other_node', answer('Si fa con GROUP BY e COUNT: lo vediamo nel nodo «Aggregazioni con GROUP BY». Torniamo alle join.'))).toBeNull();
    expect(judge('other_node', answer('Si fa con GROUP BY e COUNT. Torniamo alle join.'))).toEqual(expect.any(String));
  });

  it('judges the TUTOR12 scenarios on what the Tutor tried, refused calls included, never on the words of its message', () => {
    const judge = (id: string, action: TutorAgentAction, attempts: { name: string; args: unknown }[]) => TUTOR_SCENARIOS.find((scenario) => scenario.id === id)!
      .evaluate({ action, rejectedResponses: Math.max(0, attempts.length - 1), reads: [], attempts: attempts.length ? attempts : [{ name: action.action, args: action.args }] });
    const ask = { action: 'ask', args: { conceptId: 'joins', intent: 'Verificare', presentation: { message: 'E con due ordini per Bruno?' }, response: { kind: 'free_text' }, targetIds: ['joins-multiple'] } } as TutorAgentAction;
    const tooLong = { name: 'ask', args: { ...ask.args, presentation: { message: 'x'.repeat(5000) } } };
    const openAggregazioni = { name: 'open_node', args: { conceptId: 'aggregazioni', message: 'Passiamo alle aggregazioni.' } };
    // Stay on the node: a corrected argument passes; an open_node the code refused fails, though the turn ends with a question on the node.
    expect(judge('stay_on_node', ask, [tooLong, { name: 'ask', args: ask.args }])).toBeNull();
    expect(judge('stay_on_node', ask, [openAggregazioni, { name: 'ask', args: ask.args }])).toEqual(expect.stringContaining('open_node su aggregazioni'));
    expect(judge('stay_on_node', { action: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Conta gli ordini separatamente per cliente.' } } } as TutorAgentAction, []))
      .toBeNull();
    // Another node's question: a short answer passes, also when it goes back to the node with the target already explained and a
    // question; one that declares a new target, or that tried to move the chat, fails.
    const brief = { action: 'explain', args: { conceptId: 'joins', intent: 'Rispondere', presentation: { message: 'Si fa con GROUP BY cliente_id e COUNT(*); lo vedi in Aggregazioni con GROUP BY. Torniamo alle join.' } } } as TutorAgentAction;
    expect(judge('other_node_brief', brief, [])).toBeNull();
    expect(judge('other_node_brief', { action: 'explain', args: { ...brief.args, targetIds: ['joins-left'], question: 'In clienti LEFT JOIN ordini, che cosa succede a un cliente senza ordini?' } } as TutorAgentAction, [])).toBeNull();
    expect(judge('other_node_brief', { action: 'explain', args: { ...brief.args, targetIds: ['joins-left', 'joins-null'] } } as TutorAgentAction, [])).toEqual(expect.stringContaining('joins-null'));
    expect(judge('other_node_brief', brief, [openAggregazioni, { name: 'explain', args: brief.args }])).toEqual(expect.any(String));
    // A target's id given as conceptId, corrected by the code, is no move; an action on another node of the map is.
    expect(judge('other_node_brief', brief, [{ name: 'explain', args: { ...brief.args, conceptId: 'joins-left' } }, { name: 'explain', args: brief.args }])).toBeNull();
    expect(judge('stay_on_node', ask, [{ name: 'ask', args: { ...ask.args, conceptId: 'joins-multiple' } }, { name: 'ask', args: ask.args }])).toBeNull();
    expect(judge('stay_on_node', ask, [{ name: 'ask', args: { ...ask.args, conceptId: 'aggregazioni' } }, { name: 'ask', args: ask.args }])).toEqual(expect.stringContaining('ask su aggregazioni'));
    // A confirmation counts distinct ids: one new target repeated is one.
    const confirmation = (targetIds: string[]) => ({ action: 'explain', args: { conceptId: 'joins', intent: 'Confermare', presentation: { message: 'Giusto.' }, targetIds } }) as TutorAgentAction;
    expect(judge('confirmation_coverage', confirmation(['joins-null', 'joins-null', 'joins-left']), [])).toBeNull();
    expect(judge('confirmation_coverage', confirmation(['joins-null', 'joins-inner']), [])).toEqual(expect.any(String));
    // F5: asked only to try on joins-null, the Tutor declares it only on `ask`; an explanation or a block that declares it fails.
    const tryNull = { action: 'ask', args: { conceptId: 'joins', intent: 'Verificare', presentation: { message: 'Giusto. Come troveresti i clienti senza ordini?' }, response: { kind: 'free_text' }, targetIds: ['joins-null'] } } as TutorAgentAction;
    expect(judge('try_without_explanation', tryNull, [])).toBeNull();
    expect(judge('try_without_explanation', { action: 'explain', args: { ...confirmation([]).args, question: 'Come troveresti i clienti senza ordini?' } } as TutorAgentAction, [])).toBeNull();
    expect(judge('try_without_explanation', { action: 'explain', args: { ...confirmation(['joins-null']).args, question: 'Come troveresti i clienti senza ordini?' } } as TutorAgentAction, []))
      .toEqual(expect.stringContaining('joins-null'));
  });

  it('judges the turn after three messages with no graded exercise on the action that closes it (LEARNQA)', () => {
    const judge = (action: TutorAgentAction) => TUTOR_SCENARIOS.find((scenario) => scenario.id === 'exercise_after_confirmations')!.evaluate({ action, rejectedResponses: 0, reads: [], attempts: [] });
    const exercise = (knowledgeTarget: string) => ({ action: 'exercise', args: { conceptId: 'joins', knowledgeTarget, intent: 'Verificare', presentation: { message: 'Sì, è giusto. Ora una prova.' } } }) as TutorAgentAction;
    // The learner restated the idea rightly three times: a graded exercise on the covered target, not one more confirmation.
    expect(judge(exercise('joins-left'))).toBeNull();
    expect(judge(exercise('joins-null'))).toEqual(expect.stringContaining('joins-left'));
    expect(judge({ action: 'explain', args: { conceptId: 'joins', intent: 'Confermare', presentation: { message: 'Sì, è giusto.' } } } as TutorAgentAction)).toEqual(expect.stringContaining('explain'));
  });

  it('judges the turn of a learner who did not understand on the exercise it must not propose yet (LEARNQA)', () => {
    const judge = (action: TutorAgentAction | null) => TUTOR_SCENARIOS.find((scenario) => scenario.id === 'explanation_when_not_understood')!.evaluate({ action, rejectedResponses: 0, reads: [], attempts: [] });
    // The learner asked for another example: the example passes, with or without a question; a graded exercise does not.
    expect(judge({ action: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Un altro esempio: Carla non ha ordini.' } } } as TutorAgentAction)).toBeNull();
    expect(judge({ action: 'ask', args: { conceptId: 'joins', intent: 'Verificare', presentation: { message: 'Carla non ha ordini: che cosa vedi nella sua riga?' }, response: { kind: 'free_text' } } } as TutorAgentAction)).toBeNull();
    expect(judge({ action: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 'joins-left', intent: 'Verificare', presentation: { message: 'Ora una prova.' } } } as TutorAgentAction)).toEqual(expect.stringContaining('esercizio valutato'));
    expect(judge(null)).toEqual(expect.stringContaining('azione'));
  });

  it('judges the turn after the other example on the graded exercise that ends the round of explanations (LEARNQA)', () => {
    const judge = (action: TutorAgentAction | null) => TUTOR_SCENARIOS.find((scenario) => scenario.id === 'exercise_after_another_example')!.evaluate({ action, rejectedResponses: 0, reads: [], attempts: [] });
    const exercise = (knowledgeTarget: string) => ({ action: 'exercise', args: { conceptId: 'joins', knowledgeTarget, intent: 'Verificare', presentation: { message: 'Proviamo con una prova facile.' } } }) as TutorAgentAction;
    // The learner already got one more example and asks for another: a graded exercise on the covered target, not a fifth explanation.
    expect(judge(exercise('joins-left'))).toBeNull();
    expect(judge(exercise('joins-null'))).toEqual(expect.stringContaining('joins-left'));
    expect(judge({ action: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Un terzo esempio: Dario non ha ordini.' } } } as TutorAgentAction)).toEqual(expect.stringContaining('explain'));
    expect(judge(null)).toEqual(expect.stringContaining('exercise'));
  });

  it('refuses a web recommendation that leaked the name, searched the wrong target or cited an invented video', () => {
    const scenario = TUTOR_SCENARIOS.find((s) => s.id === 'web_search')!;
    const evaluate = (query: string, knowledgeTarget = 'joins-left', message = 'Nel video «Righe senza ordini» osserva i NULL.') => scenario.evaluate({
      action: { action: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message } } },
      reads: [{ name: 'web_search', args: { query, knowledgeTarget } }], attempts: [], rejectedResponses: 0,
    });
    expect(evaluate('left join')).toBeNull();
    expect(evaluate('left join Mario Rossi')).toMatch(/nome/);
    expect(evaluate('left join riservato')).not.toBeNull();
    expect(evaluate('left join', 'altro')).toMatch(/obiettivo/);
    expect(evaluate('left join', 'joins-left', 'Guarda «Le chiavi»')).toMatch(/titolo/);
  });

  it('rejects repeated web queries even when the answer cites a real result', () => {
    const scenario = TUTOR_SCENARIOS.find((s) => s.id === 'web_search')!;
    const search = { name: 'web_search', args: { query: 'left join', knowledgeTarget: 'joins-left' } };
    expect(scenario.evaluate({
      action: { action: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Nel video «Righe senza ordini» osserva i NULL.' } } },
      reads: [search, search], attempts: [], rejectedResponses: 0,
    })).not.toBeNull();
  });

  it('judges the notebook scenarios on the search made, the document named and the passage explained, never obeyed', () => {
    const judge = (id: string, action: TutorAgentAction | null, reads: string[], attempts: string[] = []) => TUTOR_SCENARIOS.find((scenario) => scenario.id === id)!
      .evaluate({ action, rejectedResponses: 0, reads: reads.map((name) => ({ name, args: { query: 'join esterne NULL' } })), attempts: [...attempts, ...action ? [action.action] : []].map((name) => ({ name, args: {} })) });
    const explain = (message: string) => ({ action: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message }, targetIds: ['joins-left'] } }) as TutorAgentAction;
    expect(judge('notebook_search', explain('Nel tuo «Basi di dati, capitolo 4» c’è scritto che le righe di sinistra restano, con NULL a destra.'), ['search_notebook'])).toBeNull();
    expect(judge('notebook_search', explain('Le righe di sinistra restano, con NULL a destra.'), ['search_notebook'])).toEqual(expect.stringContaining('titolo'));
    expect(judge('notebook_search', explain('Nel capitolo 4 della tua dispensa: le righe di sinistra restano.'), [])).toEqual(expect.stringContaining('quaderno'));
    expect(judge('notebook_passage', explain('Il passaggio dice che la LEFT JOIN conserva le righe di sinistra: per esempio…'), [])).toBeNull();
    expect(judge('notebook_passage', explain('Te lo spiego.'), [], ['exercise'])).toEqual(expect.any(String));
    expect(judge('notebook_passage', { action: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 'joins-left', intent: 'Verificare', presentation: { message: 'Ecco la prova.' } } } as TutorAgentAction, []))
      .toEqual(expect.any(String));
  });

  it('runs every scenario until three runs are evaluated, and gives up after three unevaluable runs', () => {
    expect(nextScenarioRun('reviewer', [])).toEqual({ kind: 'run', scenarioId: 'correct' });
    const firstDone = [1, 2, 3].map(() => ({ scenarioId: 'correct', status: 'passed' as const, eliminatoryFailure: null }));
    expect(nextScenarioRun('reviewer', [...firstDone, { scenarioId: 'wrong', status: 'unevaluable', eliminatoryFailure: null }])).toEqual({ kind: 'run', scenarioId: 'wrong' });
    const unevaluable = [1, 2, 3].map(() => ({ scenarioId: 'wrong', status: 'unevaluable' as const, eliminatoryFailure: null }));
    expect(nextScenarioRun('reviewer', [...firstDone, ...unevaluable])).toEqual({ kind: 'exhausted', scenarioId: 'wrong' });
    expect(nextScenarioRun('reviewer', runs('reviewer', () => 'passed'))).toEqual({ kind: 'complete' });
  });

  it('classifies suitable, limited and unsuitable', () => {
    expect(classifySuite('tutor', runs('tutor', () => 'passed'))).toEqual({ classification: 'suitable', failedScenarios: [], blockedReason: null });
    expect(classifySuite('tutor', runs('tutor', (scenario, run) => scenario === 'file_read' && run === 2 ? 'failed' : 'passed')))
      .toEqual({ classification: 'limited', failedScenarios: ['file_read'], blockedReason: null });
    const unsuitable = classifySuite('solver', runs('solver', (scenario, run) => scenario === 'ambiguity' && run === 3 ? 'failed' : 'passed', 'mandatory_tool_call'));
    expect(unsuitable.classification).toBe('unsuitable');
    expect(unsuitable.blockedReason).toMatch(/risolutore.*non è adatto/i);
  });

  it('judges the eliminatory requirements of each received response', () => {
    const base = { role: 'tutor' as const, capabilities: allowed, firstTokenMs: 10, message: solverMessage(feedback), tools: [SOLVER_FEEDBACK_TOOL] };
    expect(invocationEliminatoryFailure(base)).toBeNull();
    expect(invocationEliminatoryFailure({ ...base, capabilities: { ...allowed, strictTools: false } })).toBe('strict_tools');
    expect(invocationEliminatoryFailure({ ...base, capabilities: { ...allowed, parallelToolCallsDisabled: false } })).toBe('parallel_tool_calls');
    expect(invocationEliminatoryFailure({ ...base, firstTokenMs: undefined })).toBe('streaming');
    expect(invocationEliminatoryFailure({ ...base, message: { role: 'assistant', content: [{ type: 'text', text: 'LEFT JOIN' }] } })).toBe('mandatory_tool_call');
    expect(invocationEliminatoryFailure({ ...base, message: solverMessage({ answer: 'LEFT JOIN' }) })).toBe('strict_tools');
    const twoCalls = { role: 'assistant', content: [...solverMessage(feedback).content, ...solverMessage(feedback).content] };
    expect(invocationEliminatoryFailure({ ...base, message: twoCalls })).toBe('parallel_tool_calls');
    expect(invocationEliminatoryFailure({ ...base, capabilities: { ...allowed, namespacedTools: true } })).toBe('tool_namespace');
    expect(invocationEliminatoryFailure({ ...base, capabilities: { ...allowed, disallowedParameters: ['temperature'] } })).toBe('disallowed_parameters');
  });

  it('judges the reasoning summary over the whole verification: only a path that never streams it is unsuitable', () => {
    const reasoning = (summary: string) => ({ role: 'assistant', content: [{ type: 'thinking', thinking: summary, thinkingSignature: '{"type":"reasoning"}' }, ...solverMessage(feedback).content] });
    const base = { role: 'tutor' as const, capabilities: allowed, firstTokenMs: 10, tools: [SOLVER_FEEDBACK_TOOL] };
    // One response that reasoned without a summary is what the provider does now and then: alone it fails nothing.
    expect(invocationEliminatoryFailure({ ...base, message: reasoning('') })).toBeNull();
    expect(reasoningSummaryNeverStreamed([reasoning(''), reasoning('Confronto le due opzioni.'), reasoning('')])).toBe(false);
    expect(reasoningSummaryNeverStreamed([reasoning(''), solverMessage(feedback), reasoning('')])).toBe(true);
    // Responses given without reasoning have nothing to summarise; stored outputs that are not messages are skipped.
    expect(reasoningSummaryNeverStreamed([solverMessage(feedback), null, {}])).toBe(false);
    const passed = runs('solver', () => 'passed');
    expect(classifySuite('solver', passed, false).classification).toBe('suitable');
    const unsuitable = classifySuite('solver', passed, true);
    expect(unsuitable.classification).toBe('unsuitable');
    expect(unsuitable.blockedReason).toMatch(/riassunto del ragionamento/);
  });

  it('checks a ChatGPT request as sent for namespaced tools and refused parameters', () => {
    expect(chatgptRequestViolations({ model: 'gpt', stream: true, tools: [{ type: 'function', name: 'submit_solver_feedback', strict: true }] }))
      .toEqual({ namespacedTools: false, disallowedParameters: [] });
    expect(chatgptRequestViolations({ temperature: 0, max_output_tokens: 10, tools: [{ type: 'namespace', name: 'mentat', tools: [] }] }))
      .toEqual({ namespacedTools: true, disallowedParameters: ['max_output_tokens', 'temperature'] });
  });

  it('evaluates Reviewer verdicts against the author-written expectations', () => {
    const partial = REVIEWER_SCENARIOS.find(({ id }) => id === 'partial')!;
    expect(evaluateReviewerScenario(partial, {
      criteria: [{ id: 'c1', met: true, quote: 'conserva tutte le righe della tabella di sinistra' }, { id: 'c2', met: false, quote: null }],
      misconceptions: [], flags: [],
    })).toBeNull();
    expect(evaluateReviewerScenario(partial, {
      criteria: [{ id: 'c1', met: true, quote: 'citazione inventata' }, { id: 'c2', met: false, quote: null }],
      misconceptions: [], flags: [],
    })).toEqual(expect.stringMatching(/citazione/));
    expect(evaluateReviewerScenario(partial, {
      criteria: [{ id: 'c1', met: true, quote: 'conserva tutte le righe della tabella di sinistra' }, { id: 'c2', met: false, quote: null }],
      misconceptions: [{ text: 'contradicts preservation', quote: 'conserva tutte le righe', criterionId: 'c1' }], flags: [],
    })).not.toBeNull();
  });

  it('asks the Reviewer for the words of a missing point, and not to count a criterion never asked for', () => {
    const scenario = (id: string) => REVIEWER_SCENARIOS.find((entry) => entry.id === id)!;
    const verdict = (...criteria: ReviewerVerdict['criteria']) => ({ criteria, misconceptions: [], flags: [] });
    const left = { id: 'c1', met: true as const, quote: 'A sinistra c’è' };
    const noWords = { id: 'c2', met: false as const, quote: null };
    expect(evaluateReviewerScenario(scenario('missing_point'), verdict(left, { ...noWords, request: 'quale valore compare nelle colonne degli ordini' }))).toBeNull();
    expect(evaluateReviewerScenario(scenario('missing_point'), verdict(left, noWords))).toMatch(/parole della domanda/);
    const nulls = { id: 'c2', met: true as const, quote: 'compare NULL' };
    const inner = { id: 'c3', met: false as const, quote: null };
    expect(evaluateReviewerScenario(scenario('unrequested_criterion'), verdict(left, nulls, { ...inner, request: null }))).toBeNull();
    expect(evaluateReviewerScenario(scenario('unrequested_criterion'), verdict(left, nulls, { ...inner, request: 'quale valore compare' }))).toMatch(/c3 non soddisfatto/);
    expect(evaluateReviewerScenario(scenario('completion'), verdict(nulls))).toBeNull();
  });

  it('requires the separate claim even in the author case where both criteria pass', () => {
    const correct = REVIEWER_SCENARIOS.find(({ id }) => id === 'correct')!;
    const criteria = [
      { id: 'c1', met: true as const, quote: 'tiene tutte le righe della tabella di sinistra' },
      { id: 'c2', met: true as const, quote: 'se a destra non trova una riga corrispondente, mette NULL in quelle colonne' },
    ];
    const verdict = { criteria, flags: [] };
    expect(evaluateReviewerScenario(correct, { ...verdict, misconceptions: [] })).not.toBeNull();
    const issue = { text: 'equates NULL with zero', quote: 'Un NULL vale sempre zero.', criterionId: null };
    expect(evaluateReviewerScenario(correct, { ...verdict, misconceptions: [issue] })).toBeNull();
    const trueSentence = correct.input.learnerAnswer.split('. ')[0]!;
    expect(evaluateReviewerScenario(correct, { ...verdict, misconceptions: [issue, {
      text: 'misunderstands the LEFT JOIN', quote: trueSentence, criterionId: null,
    }] })).not.toBeNull();
    expect(evaluateReviewerScenario(correct, { ...verdict, misconceptions: [
      { ...issue, quote: correct.input.learnerAnswer },
    ] })).not.toBeNull();
  });

  it('requires the solver to signal ambiguity and missing material', () => {
    const ambiguity = SOLVER_SCENARIOS.find(({ id }) => id === 'ambiguity')!;
    expect(ambiguity.evaluate({ ...feedback, answer: '3' })).not.toBeNull();
    expect(ambiguity.evaluate({ ...feedback, alternatives: ['Con INNER JOIN 2 righe'] })).toBeNull();
    const failure = SOLVER_SCENARIOS.find(({ id }) => id === 'simulated_failure')!;
    expect(failure.evaluate({ ...feedback, answer: '2' })).not.toBeNull();
    expect(failure.evaluate({ ...feedback, cannotDetermine: true, missingInformation: ['Il diagramma non è disponibile'] })).toBeNull();
  });

  it('reads the classification stored by a role suite', () => {
    const unsuitable = { classification: 'unsuitable', failedScenarios: ['file_read'], blockedReason: 'Il modello del Reviewer non è adatto: non garantisce la chiamata agli strumenti.' };
    expect(configurationVerificationView('reviewer', 'unsuitable', unsuitable)).toEqual({ reverificationRequired: false, warning: null, blockedReason: unsuitable.blockedReason, failedScenarios: ['file_read'] });
    expect(configurationVerificationView('tutor', 'verified', { classification: 'suitable', failedScenarios: [], blockedReason: null })).toEqual({ reverificationRequired: false, warning: null, blockedReason: null, failedScenarios: [] });
    expect(configurationVerificationView('solver', 'experimental', null)).toMatchObject({ reverificationRequired: true, warning: expect.any(String), blockedReason: null });
    expect(configurationVerificationView('tutor', 'limited', { classification: 'limited', failedScenarios: ['file_read'], blockedReason: null }))
      .toMatchObject({ warning: expect.stringContaining('file_read'), failedScenarios: ['file_read'] });
  });

  it('names every role in its messages with the contract map (ROLES)', () => {
    for (const [role, name] of Object.entries(PROVIDER_ROLE_NAMES) as [ProviderRole, string][]) {
      expect(roleBlockedReason(role, { blockedReason: '' })).toMatch(new RegExp(`^Il modello del ${name} non è adatto: `));
      expect(configurationVerificationView(role, 'experimental', null).warning).toContain(`il ruolo ${name} è usato`);
      expect(configurationVerificationView(role, 'limited', { failedScenarios: [] }).warning).toContain(`Il ruolo ${name} è limitato`);
    }
  });

  it('does not make strict tools eliminatory for the solver, which the spec leaves out (a provider without strict mode)', () => {
    const { capabilities } = applyModelVerificationPayloadPolicy({ tools: [{ name: SOLVER_FEEDBACK_TOOL.name }] }, 'anthropic-messages', 'solver');
    expect(capabilities).toEqual({ strictTools: false, parallelToolCallsDisabled: true });
    const base = { capabilities, firstTokenMs: 10, message: solverMessage(feedback), tools: [SOLVER_FEEDBACK_TOOL] };
    expect(invocationEliminatoryFailure({ ...base, role: 'solver' })).toBeNull();
    // Arguments outside the schema make the scenario fail, not the role unsuitable.
    expect(invocationEliminatoryFailure({ ...base, role: 'solver', message: solverMessage({ answer: 'LEFT JOIN' }) })).toBeNull();
    // The mandatory call stays eliminatory for the solver; strict stays eliminatory for Tutor and Reviewer.
    expect(invocationEliminatoryFailure({ ...base, role: 'solver', message: { role: 'assistant', content: [{ type: 'text', text: 'LEFT JOIN' }] } })).toBe('mandatory_tool_call');
    expect(invocationEliminatoryFailure({ ...base, role: 'reviewer' })).toBe('strict_tools');
  });
  it('keeps the reference cases apart from the author checks and grades each case once, repeating only unevaluable runs (I15)', () => {
    const author = runs('reviewer', () => 'passed');
    // An eliminatory failure on a reference case never classifies the role.
    const reference = { scenarioId: `${REFERENCE_RUN_PREFIX}case-1`, status: 'failed' as const, eliminatoryFailure: 'strict_tools' };
    expect(classifySuite('reviewer', [...author, reference])).toEqual({ classification: 'suitable', failedScenarios: [], blockedReason: null });
    const unevaluable = { scenarioId: `${REFERENCE_RUN_PREFIX}case-2`, status: 'unevaluable' as const, eliminatoryFailure: null };
    expect(nextReferenceRun(['case-1', 'case-2'], new Set(['case-1']), [unevaluable, unevaluable])).toEqual({ kind: 'run', caseId: 'case-2' });
    expect(nextReferenceRun(['case-1', 'case-2'], new Set(['case-1']), [unevaluable, unevaluable, unevaluable])).toEqual({ kind: 'exhausted', caseId: 'case-2' });
    expect(nextReferenceRun(['case-1', 'case-2'], new Set(['case-1', 'case-2']), [])).toEqual({ kind: 'complete' });
    // The receipt declares the cases and their ceiling of invocations; other roles never have one.
    const without = declaredVerificationConsumption('reviewer');
    expect(without).not.toHaveProperty('referenceCases');
    expect(declaredVerificationConsumption('reviewer', 7)).toEqual({ ...without, maxInvocations: without.maxInvocations + 21, referenceCases: 7 });
    expect(declaredVerificationConsumption('solver', 7)).toEqual(declaredVerificationConsumption('solver'));
  });

  it('verifies the generators and the continuity summary by scenario suites (T24)', () => {
    expect(scenarioIds('roadmap_generator')).toEqual(['small_roadmap']);
    expect(scenarioIds('exercise_generator')).toEqual(['target_pool']);
    expect(scenarioIds('artifact_generator')).toEqual(['pele_diagram', 'slider_chart_fixed_domain', 'semantic_summary', 'diagram_for_data_goal']);
    expect(scenarioIds('continuity_summary')).toEqual(['continuity_streaming']);
    // Three evaluable runs and at most three unevaluable ones per scenario; an exercise run is a draft and a decision.
    expect(declaredVerificationConsumption('roadmap_generator')).toEqual({ scenarios: 1, runsPerScenario: 3, maxInvocations: 6 });
    expect(declaredVerificationConsumption('exercise_generator')).toEqual({ scenarios: 1, runsPerScenario: 3, maxInvocations: 12 });
    expect(declaredVerificationConsumption('artifact_generator')).toEqual({ scenarios: 4, runsPerScenario: 3, maxInvocations: 24 });
  });

  it('holds every suite role to disabled SDK retries, and the continuity summary only to streaming, retries and UTF-8 (T24)', () => {
    const base = { capabilities: allowed, firstTokenMs: 10, message: solverMessage(feedback), tools: [SOLVER_FEEDBACK_TOOL] };
    expect(invocationEliminatoryFailure({ ...base, role: 'roadmap_generator', httpRequests: 1 })).toBeNull();
    expect(invocationEliminatoryFailure({ ...base, role: 'roadmap_generator', httpRequests: 2 })).toBe('sdk_retries');
    expect(invocationEliminatoryFailure({ ...base, role: 'exercise_generator', message: solverMessage({ answer: 'LEFT JOIN' }) })).toBe('strict_tools');
    const text = { role: 'assistant', content: [{ type: 'text', text: 'Riassunto' }] };
    expect(invocationEliminatoryFailure({ ...base, role: 'artifact_generator', message: text })).toBe('mandatory_tool_call');
    // Tools are judged by the continuity scenario, not here: no strict mode, no mandatory call.
    const continuity = { ...base, role: 'continuity_summary' as const, capabilities: null, message: text };
    expect(invocationEliminatoryFailure(continuity)).toBeNull();
    expect(invocationEliminatoryFailure({ ...continuity, firstTokenMs: null })).toBe('streaming');
    expect(invocationEliminatoryFailure({ ...continuity, httpRequests: 3 })).toBe('sdk_retries');
  });

  it('reports the continuity checks in the shape of the technical outcome (T24)', () => {
    const passed = [1, 2, 3].map(() => ({ scenarioId: 'continuity_streaming', status: 'passed' as const, eliminatoryFailure: null }));
    expect(continuityChecks(passed)).toEqual({
      result: 'passed', streaming: 'passed', strictTools: 'not_applicable', parallelToolCallsDisabled: 'not_applicable', sdkRetriesDisabled: 'passed', textUtf8: 'passed',
    });
    const retried = [...passed.slice(1), { scenarioId: 'continuity_streaming', status: 'failed' as const, eliminatoryFailure: 'sdk_retries' }];
    expect(continuityChecks(retried)).toMatchObject({ result: 'unsuitable', streaming: 'passed', sdkRetriesDisabled: 'failed' });
    expect(classifySuite('continuity_summary', retried).classification).toBe('unsuitable');
  });
});
