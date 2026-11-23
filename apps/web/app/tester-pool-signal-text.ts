import type { PoolSignalView, TesterPoolDiagnosticsView } from '@mentat/contract';

/**
 * A gap in percentage points, cut (not rounded) to two decimals toward zero: rounding is presentation only, but it must never land on the threshold a gap has not reached,
 * so 49,78 is never read «50». The cleaning to six decimals only removes the noise of the floating-point product.
 */
function cutGapPoints(value: number): number {
  return Math.floor(Number((Math.abs(value) * 100).toFixed(6))) / 100;
}

export function gapPointsText(value: number): string {
  const cut = cutGapPoints(value);
  const sign = value > 0 && cut > 0 ? '+' : value < 0 && cut > 0 ? '−' : '';
  return `${sign}${cut.toLocaleString('it-IT', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} punti`;
}

/** The reading in words, with the thresholds it was compared with: a figure and its sample are always together, and nothing in it is a decision. */
export function signalText(signal: PoolSignalView, thresholds: TesterPoolDiagnosticsView['thresholds']): string[] {
  const gap = signal.passRateGap;
  const threshold = `${thresholds.minGapPoints}`.replace('.', ',');
  // When truncation would contradict the comparison, report just the relation decided by the engine.
  const reading = gap.gapPoints == null ? '' : gapReading(gap.gapPoints, gap.status === 'flagged', thresholds.minGapPoints);
  return [
    gap.status === 'insufficient_evidence' ? `Tasso di superamento non confrontato: ${signal.evidences} ${signal.evidences === 1 ? 'evidenza' : 'evidenze'} su almeno ${thresholds.minEvidence}.`
      : gap.status === 'no_peer_evidence' ? 'Tasso di superamento non confrontato: i pari non hanno evidenze.'
      : gap.status === 'flagged' ? `Segnalazione: scarto${reading} dai pari, almeno la soglia di ${threshold} punti.`
      : `Nessuna segnalazione sul tasso: scarto${reading} dai pari, sotto la soglia di ${threshold} punti.`,
    signal.requestedOpenings.status === 'flagged' ? `Segnalazione: ${signal.requestedOpenings.count} aperture su richiesta successive a errori, soglia ${thresholds.minRequestedOpenings}.`
      : `Aperture su richiesta successive a errori: ${signal.requestedOpenings.count} su almeno ${thresholds.minRequestedOpenings}.`,
  ];
}

function gapReading(value: number, flagged: boolean, threshold: number): string {
  const cut = cutGapPoints(value);
  return (cut >= threshold) === flagged ? ` di ${gapPointsText(value)}` : '';
}
