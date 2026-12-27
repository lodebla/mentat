import { describe, expect, it } from 'vitest';
import type { ExerciseView } from '../packages/contract/src/index';
import { scoreReviewerVerdict } from '../packages/engine/src/index';
import { REVIEWER_VERDICT_TOOL } from '../packages/llm/src/reviewer-tool';
import { dropStrictNulls } from '../packages/llm/src/strict-schema';
import { checkForReturn } from '../apps/web/src/lib/exercise-check';
import { offCriterionQuotes } from '../apps/web/src/lib/exercise-focus';
import { exerciseReturnFact } from '../apps/web/src/lib/tutor-context';

const claim = '3 minuti è la varianza';
const text = `√9 = 3. Ottengo 3 minuti. ${claim}.`;
const when = '2026-01-02T03:04:05.000Z';
const remark = { text: 'confuses variance with standard deviation', quote: claim, criterionId: null };
const turn = { trigger: 'outcome', hasQuestion: false } as const;

function review(first: boolean, last: 'unit' | 'meaning', flags: string[] = []) {
  const criteria = [
    { id: last, met: last === 'unit', quote: last === 'unit' ? 'Ottengo 3 minuti' : null },
    { id: 'root', met: first, quote: first ? '√9 = 3' : null },
  ];
  const observations = [{ ...remark, criterionId: last === 'unit' ? null : last }];
  const supplied = dropStrictNulls(REVIEWER_VERDICT_TOOL.parameters, { criteria, misconceptions: observations, flags });
  const response = first ? text : `Ottengo 3 minuti. ${claim}.`;
  const result = scoreReviewerVerdict(['root', last], response, supplied);
  if (result.status !== 'scored') throw new Error(result.errors.join(', '));
  return {
    phase: 'evaluated', exerciseId: 'ex', projectId: 'p', targetId: 't', targetRevision: '1', version: 1,
    answeredAt: when, workId: 'w', evaluationRunId: 'r', difficulty: { status: 'skipped', reason: 'cannot_say', reportedAt: when },
    answer: { kind: 'answer', response: { type: 'open_short', text: response } },
    evidence: { evidenceId: 'ev', outcome: result.outcome, criteria: [...result.criteria], detail: { ...result.detail } },
  } satisfies ExerciseView;
}

describe('D05: what a correct computation does and does not establish', () => {
  it('uses the rubric rather than the words or the final grade to decide what to correct separately', () => {
    const computation = review(true, 'unit');
    const interpretation = review(true, 'meaning');
    expect(computation.answer).toEqual(interpretation.answer);
    expect(computation.evidence.outcome).toBe('pass');
    expect(offCriterionQuotes(computation)).toEqual([claim]);
    expect(exerciseReturnFact(computation, 'outcome')).toMatchObject({ fuoriCriterio: 1, esito: { dettaglio: { misconceptions: [remark] } } });
    expect(checkForReturn(computation, turn)).toBeUndefined();
    expect(interpretation.evidence.outcome).toBe('partial');
    expect(offCriterionQuotes(interpretation)).toEqual([]);
    expect(exerciseReturnFact(interpretation, 'outcome')?.guida).toEqual({ kind: 'criterion', criterionId: 'meaning' });
    expect(exerciseReturnFact(interpretation, 'outcome')?.fuoriCriterio).toBeUndefined();
  });

  it('keeps the first missing step and the correction distinct, and never leaks them into a failed return', () => {
    const mixed = review(false, 'unit');
    expect(mixed.evidence.outcome).toBe('partial');
    expect(exerciseReturnFact(mixed, 'outcome')).toMatchObject({ guida: { kind: 'criterion', criterionId: 'root' }, fuoriCriterio: 1 });
    expect(checkForReturn(mixed, turn)).toBe('gap');
    expect(exerciseReturnFact(mixed, 'failure')).toEqual({ tipo: 'valutazione_non_riuscita', stato: 'non valutato', targetId: 't' });
    const flagged = review(true, 'unit', ['instruction_attempt']);
    expect(exerciseReturnFact(flagged, 'outcome')?.fuoriCriterio).toBeUndefined();
    expect(offCriterionQuotes(flagged)).toEqual([]);
  });
});
