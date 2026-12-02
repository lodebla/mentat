'use client';

import { useCallback, useEffect, useState } from 'react';
import type { DataExportView } from '@mentat/contract';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { Badge, Card, Disclosure, type Tone } from './ui';
import { Icon } from './icons';
import { Feedback, failed, ok, type Notice } from './settings-kit';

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

const STATUS_BADGE: Record<DataExportView['status'], { readonly tone: Tone; readonly label: string }> = {
  pending: { tone: 'warning', label: 'In coda' },
  running: { tone: 'warning', label: 'In preparazione' },
  completed: { tone: 'success', label: 'Pronta' },
  expired: { tone: 'neutral', label: 'Scaduta' },
  failed: { tone: 'danger', label: 'Non riuscita' },
};

/**
 * F22 «Esporta i miei dati»: one export at work per account, followed in words while it is prepared; the download link while it lasts.
 * The archive is for reading and keeping, not for moving to another instance.
 */
export function DataExportSettings({ client }: { client: MentatClient }) {
  const [view, setView] = useState<DataExportView | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  const load = useCallback(async () => {
    try {
      setView(await client.getDataExport());
    } catch {
      setNotice(failed('Non è stato possibile leggere lo stato dell\'esportazione.'));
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
    setNotice(null);
    try {
      await client.requestDataExport({ commandId: newCommandId() });
      setNotice(ok('Esportazione richiesta: ti avviseremo qui e, se disponibile, via email quando è pronta.'));
    } catch (error) {
      setNotice(failed(error instanceof MentatApiError && error.status === 409
        ? 'C\'è già un\'esportazione in preparazione: ne è consentita una alla volta.'
        : 'Non è stato possibile richiedere l\'esportazione. Riprova.'));
    } finally {
      setBusy(false);
      await load();
    }
  }

  const badge = view ? STATUS_BADGE[view.status] : null;
  return (
    <Card
      title="Esporta i miei dati"
      label="Esportazione dei dati"
      description="Uno ZIP con i dati del tuo account, anche dei progetti archiviati, leggibile senza Mentat."
      actions={badge && <Badge tone={badge.tone} dot={active}>{badge.label}</Badge>}
    >
      <p role="status" aria-live="polite" className="export-state">{view === undefined ? 'Caricamento dello stato dell\'esportazione…' : statusText(view)}</p>
      {view?.status === 'running' && view.progress.total > 0 && (
        <progress className="export-progress" value={view.progress.done} max={view.progress.total} aria-label="Avanzamento dell’esportazione" />
      )}
      <div className="actions">
        {view?.status === 'completed' && view.downloadUrl && (
          <a className="settings-cta" href={view.downloadUrl} download data-testid="data-export-download"><Icon name="download" />Scarica l&apos;esportazione</a>
        )}
        <button type="button" className={view?.status === 'completed' && view.downloadUrl ? undefined : 'primary'} data-testid="data-export-request"
          onClick={() => void request()} disabled={busy || active || view === undefined} aria-busy={busy || active}>
          {active ? 'Esportazione in preparazione' : 'Esporta i miei dati'}
        </button>
      </div>
      <Feedback notice={notice} />
      <Disclosure summary="Cosa contiene e cosa no">
        <p>Uno ZIP con i dati del prodotto del tuo account, anche dei progetti archiviati, leggibile senza Mentat: JSON documentati, sessioni in Markdown e allegati originali ancora presenti. Non contiene password, token, esercizi mai somministrati, copie inviate alla telemetria né il codice dei repository.</p>
      </Disclosure>
    </Card>
  );
}
