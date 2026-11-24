import { describe, expect, it } from 'vitest';
import { artifactCheckOf, operationalCode, summariseLatency } from './operations';

describe('summariseLatency', () => {
  it('reads the median and the nearest-rank p95 of the observed waits, with their size', () => {
    expect(summariseLatency([30, 10, 20])).toEqual({ median: 20, p95: 30, sampleSize: 3 });
    expect(summariseLatency([4, 1, 3, 2])).toEqual({ median: 2.5, p95: 4, sampleSize: 4 });
    const hundred = Array.from({ length: 100 }, (_, index) => index + 1);
    expect(summariseLatency(hundred)).toEqual({ median: 50.5, p95: 95, sampleSize: 100 });
  });

  it('has no median and no p95 without observations, never a zero', () => {
    expect(summariseLatency([])).toEqual({ median: null, p95: null, sampleSize: 0 });
  });

  it('ignores values that are not measured waits', () => {
    expect(summariseLatency([Number.NaN, -1, 5])).toEqual({ median: 5, p95: 5, sampleSize: 1 });
  });
});

describe('operationalCode', () => {
  it('keeps a technical code and never a free text, which could quote a provider or a learner', () => {
    expect(operationalCode('quota_exhausted')).toBe('quota_exhausted');
    expect(operationalCode('configuration_error: misconfigured')).toBe('configuration_error');
    expect(operationalCode('Il repository supera il limite di contenuto.')).toBe('technical_error');
    expect(operationalCode(null)).toBeNull();
  });
});

describe('artifactCheckOf', () => {
  it('reads a refused check with its rule, its size, states and phase times', () => {
    expect(artifactCheckOf({ type: 'diagram', bytes: 120, states: 0, parseMs: 0, renderMs: 0, validationMs: 3, totalMs: 4, attempt: 1, outcome: 'refused', rule: 'click' }, 'diagram')).toEqual({
      attempt: 1, type: 'diagram', dataBytes: 120, stateCount: 0, phaseMs: { parse: 0, render: 0, validation: 3 }, totalMs: 4, outcome: 'discarded', discardRule: 'click',
    });
  });

  it('reads an accepted check without a rule, with every measured phase', () => {
    expect(artifactCheckOf({ type: 'interactive_chart', bytes: 900, states: 6, compileMs: 2, parseMs: 1, statesMs: 7, renderMs: 5, validationMs: 15, totalMs: 20, attempt: 2, outcome: 'accepted', rule: 'accepted' }, 'interactive_chart'))
      .toMatchObject({ outcome: 'accepted', discardRule: null, stateCount: 6, phaseMs: { compile: 2, parse: 1, states: 7, render: 5, validation: 15 } });
  });

  it('is not a check when no output reached the controls (a provider failure)', () => {
    expect(artifactCheckOf({ type: 'diagram', checked: false, bytes: 0, states: 0, parseMs: 0, renderMs: 0, validationMs: 0, totalMs: 3, attempt: 1, outcome: 'refused', rule: 'provider_busy' }, 'diagram')).toBeNull();
    expect(artifactCheckOf('garbage', 'diagram')).toBeNull();
  });

  it('is a check when an output was discarded before any measured phase (a forbidden `click` line)', () => {
    expect(artifactCheckOf({ type: 'diagram', checked: true, bytes: 0, states: 0, parseMs: 0, renderMs: 0, validationMs: 0, totalMs: 1, attempt: 1, outcome: 'refused', rule: 'click' }, 'diagram'))
      .toMatchObject({ outcome: 'discarded', discardRule: 'click', dataBytes: 0 });
  });

  it('names the first rule a source broke when it broke several at once, and never a text', () => {
    expect(artifactCheckOf({ type: 'diagram', checked: true, bytes: 0, validationMs: 0, totalMs: 1, attempt: 1, outcome: 'refused', rule: 'click, link' }, 'diagram')!.discardRule).toBe('click');
    expect(artifactCheckOf({ type: 'diagram', checked: true, bytes: 0, validationMs: 0, totalMs: 1, attempt: 1, outcome: 'refused', rule: 'Il diagramma è vuoto' }, 'diagram')!.discardRule).toBe('technical_error');
  });

  it('reads a measurement written before I12, without `checked`, by its data or validation time', () => {
    expect(artifactCheckOf({ type: 'diagram', bytes: 0, states: 0, parseMs: 0, renderMs: 0, validationMs: 0, totalMs: 3, attempt: 1, outcome: 'refused', rule: 'provider_busy' }, 'diagram')).toBeNull();
    expect(artifactCheckOf({ type: 'diagram', bytes: 80, validationMs: 2, totalMs: 3, attempt: 1, outcome: 'refused', rule: 'click' }, 'diagram')).toMatchObject({ outcome: 'discarded', discardRule: 'click' });
  });
});
