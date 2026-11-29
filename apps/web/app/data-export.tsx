'use client';

import { useCallback, useEffect, useState } from 'react';
import type { DataExportView } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';

function statusText(view: DataExportView | null): string {
  if (!view) return 'Nessuna esportazione richiesta.';
  switch (view.status) {
    case 'pending':
      return 'Esportazione in coda: la prepariamo in background, puoi continuare a usare Mentat.';
    case 'running':
      return `Esportazione in preparazione: ${view.progress.done} passi completati su ${view.progress.total}.`;
    case 'completed':
      return `Esportazione pronta. Il link vale fino al ${new Date(view.expiresAt!).toLocaleString('it-IT')}, poi il file viene cancellato.`;
    case 'expired':
      return 'L\'ultima esportazione è scaduta e il file è stato cancellato. Puoi richiederne una nuova.';
    case 'failed':
      return 'L\'ultima esportazione non è riuscita. Puoi richiederne una nuova.';
  }
}

/**
 * F22 «Esporta i miei dati»: one export at work per account, followed in words while it is prepared; the download link while it lasts.
 * The archive is for reading and keeping, not for moving to another instance.
 */
export function DataExportSettings({ client }: { client: MentatClient }) {
  const [view, setView] = useState<DataExportView | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    try {
      setView(await client.getDataExport());
    } catch {
      setMessage('Non è stato possibile leggere lo stato dell\'esportazione.');
    }
  }, [client]);

  useEffect(() => { void load(); }, [load]);
  const active = view?.status === 'pending' || view?.status === 'running';
  useEffect(() => {
    if (!active) return undefined;
    const timer = setInterval(() => { void load(); }, 3_000);
    return () => clearInterval(timer);
  }, [active, load]);

  async function request() {
    setBusy(true);
    setMessage('');
    try {
      await client.requestDataExport({ commandId: newCommandId() });
      setMessage('Esportazione richiesta: ti avviseremo qui e, se disponibile, via email quando è pronta.');
    } catch (error) {
      setMessage(error instanceof MentatApiError && error.status === 409
        ? 'C\'è già un\'esportazione in preparazione: ne è consentita una alla volta.'
        : 'Non è stato possibile richiedere l\'esportazione. Riprova.');
    } finally {
      setBusy(false);
      await load();
    }
  }

  return (
    <>
      <h2>Esporta i miei dati</h2>
      <section aria-label="Esportazione dei dati">
        <p>Uno ZIP con i dati del prodotto del tuo account, anche dei progetti archiviati, leggibile senza Mentat: JSON documentati, sessioni in Markdown e allegati originali ancora presenti. Non contiene password, token, esercizi mai somministrati, copie inviate alla telemetria né il codice dei repository.</p>
        <p role="status" aria-live="polite">{view === undefined ? 'Caricamento dello stato dell\'esportazione…' : statusText(view)}</p>
        {view?.status === 'completed' && view.downloadUrl && <p><a href={view.downloadUrl} download data-testid="data-export-download">Scarica l&apos;esportazione</a></p>}
        <button type="button" data-testid="data-export-request" onClick={() => void request()} disabled={busy || active || view === undefined}>
          {active ? 'Esportazione in preparazione' : 'Esporta i miei dati'}
        </button>
        {message && <p role="alert">{message}</p>}
      </section>
    </>
  );
}
