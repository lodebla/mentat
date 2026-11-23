import type { PoolSignalView, TesterPoolDiagnosticsView } from '@mentat/contract';

/**
 * A gap in percentage points, cut (not rounded) to two decimals toward zero: rounding is presentation only, but it must never land on the threshold a gap has not reached,
 * so 49,78 is never read «50». The cleaning to six decimals only removes the noise of the floating-point product.
 */
export function gapPointsText(value: number): string {
  const cut = Math.floor(Number((Math.abs(value) * 100).toFixed(6))) / 100;
  const sign = value > 0 && cut > 0 ? '+' : value < 0 && cut > 0 ? '−' : '';
  return `${sign}${cut.toLocaleString('it-IT', { minimumFractionDigits: 0, maximumFractionDigits: 2 })} punti`;
}

/** The reading in words, with the thresholds it was compared with: a figure and its sample are always together, and nothing in it is a decision. */
export function signalText(signal: PoolSignalView, thresholds: TesterPoolDiagnosticsView['thresholds']): string[] {
  const gap = signal.passRateGap;
  return [
    gap.status === 'insufficient_evidence' ? `Tasso di superamento non confrontato: ${signal.evidences} ${signal.evidences === 1 ? 'evidenza' : 'evidenze'} su almeno ${thresholds.minEvidence}.`
      : gap.status === 'no_peer_evidence' ? 'Tasso di superamento non confrontato: i pari non hanno evidenze.'
      : gap.status === 'flagged' ? `Segnalazione: scarto di ${gapPointsText(gap.gapPoints!)} dai pari, almeno la soglia di ${thresholds.minGapPoints} punti.`
      : `Nessuna segnalazione sul tasso: scarto di ${gapPointsText(gap.gapPoints!)} dai pari, sotto la soglia di ${thresholds.minGapPoints} punti.`,
    signal.requestedOpenings.status === 'flagged' ? `Segnalazione: ${signal.requestedOpenings.count} aperture su richiesta successive a errori, soglia ${thresholds.minRequestedOpenings}.`
      : `Aperture su richiesta successive a errori: ${signal.requestedOpenings.count} su almeno ${thresholds.minRequestedOpenings}.`,
  ];
}
