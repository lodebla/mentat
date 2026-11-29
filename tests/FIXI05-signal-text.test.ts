// FIXI05: a gap under the threshold is never read as the threshold. The engine decides on exact integers and reports the gap as one division of them; the panel shows the gap cut to
// two decimals toward zero, never rounded up to the figure it has not reached.
import { describe, expect, it } from 'vitest';
import { poolSignal } from '../packages/engine/src/index';
import { gapPointsText, signalText } from '../apps/web/app/tester-pool-signal-text';

const thresholds = { minEvidence: 3, minGapPoints: 50, minRequestedOpenings: 2 };
const item = (passes: number, evidences: number) => ({ evidences, passes, requestedOpenings: 0 });
const views = { calibrated: false as const, ...thresholds };

describe('FIXI05: the gap close to the threshold', () => {
  // 2 of 9 against 18 of 25: 22.2% against 72%, a gap of 49.78 points.
  const below = poolSignal(item(2, 9), [item(18, 25)], thresholds);

  it('keeps 49.78 points under a threshold of 50, in the engine and in the words', () => {
    expect(below.passRateGap.status).toBe('below_threshold');
    expect(below.passRateGap.gapPoints).toBeCloseTo(-49.7777777778, 8);
    const [line] = signalText(below, views);
    expect(line).toContain('−49,77 punti');
    expect(line).toContain('sotto la soglia di 50 punti');
    expect(line).not.toMatch(/−50/);
    expect(line).not.toContain('Segnalazione');
  });

  it('shows a gap that reaches the threshold exactly as the threshold, flagged', () => {
    const exact = poolSignal(item(1, 4), [item(3, 4)], thresholds);
    expect(exact.passRateGap).toEqual({ status: 'flagged', gapPoints: -50 });
    const [line] = signalText(exact, views);
    expect(line).toContain('Segnalazione: scarto di −50 punti');
    expect(line).toContain('almeno la soglia di 50 punti');
  });

  it('does not show a truncated gap on the wrong side of a fractional threshold', () => {
    const flaggedThreshold = { ...thresholds, minGapPoints: 66.665 };
    const flagged = poolSignal(item(2, 3), [item(0, 3)], flaggedThreshold);
    expect(flagged.passRateGap.status).toBe('flagged');
    const [flaggedText] = signalText(flagged, { ...views, ...flaggedThreshold });
    expect(flaggedText).toContain('almeno la soglia di 66,665 punti');
    expect(flaggedText).not.toContain('+66,66 punti');

    const belowThreshold = { ...thresholds, minGapPoints: 0.01 };
    const belowFraction = poolSignal(item(9997, 9998), [item(9997, 9999)], belowThreshold);
    expect(belowFraction.passRateGap.status).toBe('below_threshold');
    const [belowText] = signalText(belowFraction, { ...views, ...belowThreshold });
    expect(belowText).toContain('sotto la soglia di 0,01 punti');
    expect(belowText).not.toContain('+0,01 punti');
  });

  it('never rounds up to the threshold, and keeps a gap that is exactly the threshold on it', () => {
    expect(gapPointsText(-49.999)).toBe('−49,99 punti');
    expect(gapPointsText(49.7777777778)).toBe('+49,77 punti');
    expect(gapPointsText(50)).toBe('+50 punti');
    expect(gapPointsText(-49.78)).toBe('−49,78 punti');
    expect(gapPointsText(0)).toBe('0 punti');
  });
});
