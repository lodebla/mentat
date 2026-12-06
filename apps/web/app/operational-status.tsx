'use client';

import { useCallback, useEffect, useState } from 'react';
import { describeOperationalStatus, type OperationalStatus, type OperationalStatusEntry } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';
import { Badge, Disclosure, Stat, type Tone } from './ui';

const OVERALL_BADGES: Record<OperationalStatus['overall'], { tone: Tone; text: string }> = {
  ready: { tone: 'success', text: 'Pronto' },
  degraded: { tone: 'warning', text: 'Degradato' },
  not_ready: { tone: 'danger', text: 'Non pronto' },
};

const TONE_WORDS: Record<Tone, string> = { success: 'OK', warning: 'Attenzione', danger: 'Guasto', neutral: 'Info', info: 'Info', accent: 'Info' };

/** The tone of one area, read from the raw status: the words stay those of `describeOperationalStatus`, the badge only summarises them. */
function entryTone(label: OperationalStatusEntry['label'], status: OperationalStatus): Tone {
  switch (label) {
    case 'Database':
      return !status.database.reachable ? 'danger' : status.database.schema.state === 'compatible' ? 'success' : 'warning';
    case 'Worker':
      return !status.workers ? 'danger' : status.workers.state === 'running' ? 'success' : 'danger';
    case 'Code':
      return !status.jobs ? 'danger' : status.jobs.failed > 0 || status.jobs.uncertain > 0 ? 'warning' : 'success';
    case 'Provider':
      if (!status.providers) return 'danger';
      if (status.providers.some(({ state }) => state === 'degraded')) return 'warning';
      return status.providers.some(({ state }) => state === 'ok') ? 'success' : 'neutral';
    case 'Chiave master':
      return !status.secrets ? 'danger' : status.secrets.keyState === 'ready' ? 'success' : 'danger';
    case 'Build':
      return 'neutral';
    case 'Capacità':
      return Object.values(status.capabilities).every(({ available }) => available) ? 'success' : 'warning';
    case 'Modalità di test':
      return 'warning';
  }
}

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
  const overall = status ? OVERALL_BADGES[status.overall] : null;
  const waiting = status?.queues?.reduce((total, queue) => total + queue.waiting, 0);
  const providersOk = status?.providers ? `${status.providers.filter(({ state }) => state === 'ok').length} di ${status.providers.length}` : '—';
  return (
    <section aria-labelledby="operational-status-title" className="card admin-health">
      <header className="card-header">
        <div className="card-heading">
          <h2 id="operational-status-title">Stato operativo</h2>
          <p className="card-description">
            {readings > 0 ? `Aggregati dell’istanza, lettura ${readings}.` : 'Lettura dello stato in corso.'}
          </p>
        </div>
        <div className="card-actions">
          {overall && description && <Badge tone={overall.tone} dot title={`Stato complessivo: ${description.overall}`}>{overall.text}</Badge>}
          <button type="button" className="small" data-testid="operational-status-refresh" onClick={() => { if (!busy) void refresh(); }} aria-disabled={busy} aria-busy={busy}>Aggiorna lo stato</button>
        </div>
      </header>
      <p role="status" aria-live="polite" className="visually-hidden">
        {error ? '' : description ? `Stato aggiornato (lettura ${readings}). Stato complessivo: ${description.overall}. Worker: ${worker?.summary ?? ''}.` : 'Lettura dello stato…'}
      </p>
      {error && <p role="alert">{error}</p>}
      {status && description && (
        <>
          {status.overall !== 'ready' && <p className="admin-health-overall">Stato complessivo: {description.overall}.</p>}
          <div className="stat-grid">
            <Stat label="Lavori in attesa" value={waiting ?? '—'} />
            <Stat label="Lavori falliti" value={status.jobs?.failed ?? '—'} hint={status.jobs ? `${status.jobs.uncertain} dall’esito incerto` : undefined} />
            <Stat label="Ruoli funzionanti" value={providersOk} />
            <Stat label="Credenziali cifrate" value={status.secrets?.credentialCount ?? '—'} />
          </div>
          <ul className="list-rows admin-health-list">
            {description.entries.map((entry, index) => {
              const tone = entryTone(entry.label, status);
              return (
                <li key={entry.label} aria-labelledby={`operational-status-${index}`}>
                  <div className="row-main">
                    <strong id={`operational-status-${index}`} className="row-title">{entry.label}</strong>
                    <span className="row-meta">{entry.summary}</span>
                    {entry.details.length > 0 && (
                      <Disclosure summary={`Dettagli (${entry.details.length})`} className="admin-row-disclosure">
                        <ul>
                          {entry.details.map((detail, detailIndex) => <li key={detailIndex}>{detail}</li>)}
                        </ul>
                      </Disclosure>
                    )}
                  </div>
                  <Badge tone={tone} dot>{TONE_WORDS[tone]}</Badge>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}
