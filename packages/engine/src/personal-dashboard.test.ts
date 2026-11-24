import { describe, expect, it } from 'vitest';
import { artifactValidity, codeReferenceValidities, evaluationFailureKind } from './personal-dashboard';

describe('evaluationFailureKind', () => {
  it('is a Reviewer error when the Reviewer answered something that is not a usable verdict', () => {
    expect(evaluationFailureKind({ attemptClass: 'received', cause: null, validation: 'refused' })).toBe('reviewer_error');
    expect(evaluationFailureKind({ attemptClass: 'failed', cause: 'invalid_output', validation: null })).toBe('reviewer_error');
  });

  it('is a technical failure when no answer came back, whatever the reason', () => {
    expect(evaluationFailureKind({ attemptClass: 'failed', cause: 'provider_fault', validation: null })).toBe('technical');
    expect(evaluationFailureKind({ attemptClass: 'uncertain', cause: null, validation: null })).toBe('technical');
    expect(evaluationFailureKind({ attemptClass: 'received', cause: null, validation: 'pending' })).toBe('technical');
    expect(evaluationFailureKind(null)).toBe('technical');
  });

  it('lets the last invocation decide: a refused answer followed only by rejections of a busy provider ended for the provider', () => {
    expect(evaluationFailureKind({ attemptClass: 'rejected', cause: 'provider_busy', validation: null })).toBe('technical');
  });

  it('tells an item the closed scorer could not apply to apart, as a problem of the content', () => {
    expect(evaluationFailureKind(null, 'invalid_item')).toBe('invalid_item');
    expect(evaluationFailureKind(null, 'limit_reached')).toBe('technical');
  });
});

describe('artifactValidity', () => {
  it('reads the latest outcome before the status, and retirement before everything', () => {
    expect(artifactValidity({ status: 'ready', retired: false, outcome: null })).toBe('valid');
    expect(artifactValidity({ status: 'ready', retired: false, outcome: 'report' })).toBe('reported');
    expect(artifactValidity({ status: 'ready', retired: false, outcome: 'browser_failure' })).toBe('broken');
    expect(artifactValidity({ status: 'ready', retired: true, outcome: 'report' })).toBe('retired');
    expect(artifactValidity({ status: 'fallback', retired: false, outcome: null })).toBe('not_prepared');
    expect(artifactValidity({ status: 'pending', retired: false, outcome: null })).toBe('pending');
  });
});

describe('codeReferenceValidities', () => {
  it('says what the comparison of the current copy found for each reference, once, and keeps the deleted ones the roadmap dropped', () => {
    const references = [
      { path: 'src/a.ts', startLine: 1, endLine: 4 },
      { path: 'src/new.ts', startLine: 10, endLine: 12 },
      { path: 'src/c.ts', startLine: 5, endLine: 5 },
      { path: 'src/a.ts', startLine: 1, endLine: 4 },
      { path: 'README.md' },
    ];
    expect(codeReferenceValidities(references, [
      { reference: { path: 'src/old.ts', startLine: 10, endLine: 12 }, status: 'renamed', updatedReference: { path: 'src/new.ts', startLine: 10, endLine: 12 } },
      { reference: { path: 'src/c.ts', startLine: 5, endLine: 5 }, status: 'changed' },
      { reference: { path: 'src/gone.ts', startLine: 2 }, status: 'deleted' },
    ])).toEqual([
      { reference: 'src/a.ts:1-4', validity: 'valid' },
      { reference: 'src/new.ts:10-12', validity: 'renamed' },
      { reference: 'src/c.ts:5', validity: 'changed' },
      { reference: 'README.md', validity: 'valid' },
      { reference: 'src/gone.ts:2', validity: 'deleted' },
    ]);
  });

  it('has no case without references', () => {
    expect(codeReferenceValidities([], [])).toEqual([]);
  });
});
