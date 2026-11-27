'use client';

import { useCallback, useEffect, useState } from 'react';
import { describeOperationalStatus, type OperationalStatus } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';

/**
 * F25: the operational status of the instance for the administrator. Every state is said in words (the same as `mentat status`), never
 * by colour alone; the view holds aggregates only.
 */
export function OperationalStatusPanel({ client }: { readonly client: MentatClient }) {
  const [status, setStatus] = useState<OperationalStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Counts the readings: each refresh is announced, even when no state changed.
  const [readings, setReadings] = useState(0);

  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      setStatus(await client.getOperationalStatus());
      setError('');
      setReadings((count) => count + 1);
    } catch {
      setError('Stato operativo non disponibile: riprova. I dati sotto sono della lettura precedente.');
    } finally {
      setBusy(false);
    }
  }, [client]);

  useEffect(() => { void refresh(); }, [refresh]);

  const description = status ? describeOperationalStatus(status) : null;
  const worker = description?.entries.find(({ label }) => label === 'Worker');
  return (
    <section aria-labelledby="operational-status-title">
      <h2 id="operational-status-title">Stato operativo</h2>
      <button type="button" data-testid="operational-status-refresh" onClick={() => { if (!busy) void refresh(); }} aria-disabled={busy}>Aggiorna lo stato</button>
      <p role="status" aria-live="polite">
        {error || (description ? `Stato aggiornato (lettura ${readings}). Stato complessivo: ${description.overall}. Worker: ${worker?.summary ?? ''}.` : 'Lettura dello stato…')}
      </p>
      {description && (
        <ul>
          {description.entries.map((entry, index) => (
            <li key={entry.label} aria-labelledby={`operational-status-${index}`}>
              <strong id={`operational-status-${index}`}>{entry.label}</strong>: {entry.summary}
              {entry.details.length > 0 && (
                <ul>
                  {entry.details.map((detail, detailIndex) => <li key={detailIndex}>{detail}</li>)}
                </ul>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
