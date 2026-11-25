import { describe, expect, it } from 'vitest';
import { referenceResultsSnapshot, type ReferenceResult } from './provider-snapshot';

const result = (caseId: string, status: ReferenceResult['status'], extra: Partial<ReferenceResult> = {}): ReferenceResult => ({
  caseId, category: 'paraphrase', humanOutcome: 'pass', reviewerOutcome: status === 'evaluated' ? 'pass' : null, status, ...extra,
});

describe('reference results of a Reviewer verification (I15)', () => {
  it('tells a case erased before its run from one the verification never ran, and keeps the reason of an unavailable one', () => {
    const results = [
      result('a', 'evaluated'),
      result('b', 'unavailable', { reason: 'no_authorization' }),
      result('c', 'pending'),
    ];
    // Concluded: the case still in the set without a result was not run; the one missing from the set was erased.
    expect(referenceResultsSnapshot({ caseCount: 4, concluded: true }, results)).toMatchObject({
      caseCount: 4, evaluatedCases: 1, matchingOutcomes: 1, unavailableCases: 1, notRunCases: 1, erasedCases: 1,
      cases: [
        { caseId: 'a', status: 'evaluated' },
        { caseId: 'b', status: 'unavailable', reason: 'no_authorization' },
        { caseId: 'c', status: 'not_run' },
      ],
    });
    // Running: nothing is counted as erased or not run yet.
    expect(referenceResultsSnapshot({ caseCount: 4, concluded: false }, results)).toMatchObject({
      notRunCases: 0, erasedCases: 0, cases: expect.arrayContaining([{ caseId: 'c', category: 'paraphrase', humanOutcome: 'pass', reviewerOutcome: null, status: 'pending' }]),
    });
  });
});
