import { describe, expect, it } from 'vitest';
import { diagnosticMeasurement } from './diagnostics';

describe('Diagnostics closed technical vocabulary', () => {
  it('admits only finite technical measurements, never text or identifying dimensions', () => {
    expect(diagnosticMeasurement({ metric: 'tutor.duration', value: 120 })).toEqual({ metric: 'tutor.duration', value: 120 });
    for (const input of [
      { metric: 'tutor.duration', value: 'private learner text' },
      { metric: 'learner.outcome', value: 1 },
      { metric: 'someone@example.test', value: 1 },
      { metric: 'tutor.duration', value: 1, email: 'someone@example.test' },
      { metric: 'tutor.duration', value: 1, username: 'Ada' },
      { metric: 'tutor.duration', value: 1, secret: 'sk-private' },
      { metric: 'tutor.duration', value: 1, text: 'private Tutor text' },
      { metric: 'tutor.duration', value: Infinity },
      { metric: 'tutor.duration', value: NaN },
      { metric: 'tutor.duration', value: -1 },
      { metric: 'tutor.duration', value: 1, model: 'private arbitrary model name' },
    ]) expect(diagnosticMeasurement(input)).toBeNull();
  });
});
