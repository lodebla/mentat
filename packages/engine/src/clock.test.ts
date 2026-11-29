import { describe, expect, it } from 'vitest';
import { fixedClock } from './clock.js';

describe('fixedClock', () => {
  it('returns independent Date objects at the injected instant', () => {
    const clock = fixedClock(new Date('2026-04-05T06:07:08.000Z'));
    const first = clock.now();
    first.setUTCFullYear(2000);
    expect(clock.now().toISOString()).toBe('2026-04-05T06:07:08.000Z');
  });
});
