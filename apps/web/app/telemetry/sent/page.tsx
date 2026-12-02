'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TelemetryDeletionRequestView, TelemetrySentView } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { Badge, Card, Disclosure, PageHeader, Stat } from '../../ui';
import { Icon } from '../../icons';
import { Feedback, failed, ok, type Notice } from '../../settings-kit';

const LEVEL = { content: 'Contenuti', quality: 'Qualità' } as const;
const ORIGIN = { learner: 'chiesta da te', targeted_erasure: 'cancellazione mirata', account_deletion: 'cancellazione dell’account' } as const;
const LOCAL = { pending: 'rimozione delle copie locali in corso', removed: 'copie locali rimosse' } as const;
const REMOTE = {
  pending: 'richiesta al servizio di raccolta in attesa di consegna',
  delivered_unconfirmed: 'richiesta consegnata al servizio di raccolta, cancellazione non confermata',
  undeliverable: 'richiesta non consegnabile prima della scadenza delle copie',
  not_needed: 'nessuna richiesta al servizio di raccolta: nessuna copia Contenuti era partita',
} as const;
const NOT_SENT = {
  prepared: 'preparato, non ancora inviato',
  never_sent: 'mai inviato, non partirà',
  uncertain: 'esito dell’invio incerto: il servizio di raccolta potrebbe averlo ricevuto',
} as const;

/** An ISO instant as minutes in UTC, without parsing it. */
function instant(iso: string): string {
  return `${iso.slice(0, 16).replace('T', ' ')} UTC`;
}

function DeletionRequest({ request }: { readonly request: TelemetryDeletionRequestView }) {
  return (
    <li>
      <span className="settings-row-icon"><Icon name="trash" /></span>
      <div className="row-main">
        <span className="row-title">Richiesta <code>{request.requestId}</code></span>
        <span className="row-meta">Del {instant(request.requestedAt)} ({ORIGIN[request.origin]}): {LOCAL[request.local]}; {REMOTE[request.remote]}.</span>
        {request.copyIds.length > 0 && <span className="row-meta sent-ids">Identificativi: {request.copyIds.join(', ')}.</span>}
      </div>
      <Badge tone={request.local === 'removed' ? 'success' : 'warning'}>{request.local === 'removed' ? 'Copie locali rimosse' : 'In corso'}</Badge>
    </li>
  );
}

/**
 * I16 «Dati inviati»: what left in telemetry for this account, distinct from what was only prepared or will never leave, and the requests
 * to remove the copies. The originals of the product stay with the account; a remote deletion is never shown as confirmed.
 */
export default function TelemetrySentPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [view, setView] = useState<TelemetrySentView | null>(null);
  const [loadNotice, setLoadNotice] = useState<Notice | null>(ok('Caricamento dei dati inviati…'));
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setView(await client.getTelemetrySent());
      setLoadNotice(null);
    } catch (error) {
      setLoadNotice(failed(error instanceof MentatApiError && error.status === 401 ? 'Accedi per vedere i dati inviati.' : 'I dati inviati non sono disponibili.'));
    }
  }, [client]);

  useEffect(() => { void load(); }, [load]);

  const cursor = view?.cursor;
  useEffect(() => {
    if (cursor === undefined) return;
    const source = new EventSource(`/api/telemetry/sent/events?after=${cursor}`);
    source.addEventListener('telemetry_deletion_updated', () => { void load(); });
    return () => { source.close(); };
  }, [cursor, load]);

  async function requestDeletion() {
    setBusy(true);
    setNotice(null);
    try {
      await client.requestTelemetryDeletion({ commandId: newCommandId() });
      setNotice(ok('Richiesta registrata. Lo stato si aggiorna qui sotto.'));
      await load();
    } catch {
      setNotice(failed('La richiesta non è stata registrata. Riprova.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="telemetry-sent-page">
      <PageHeader
        title="Dati inviati"
        icon="archive"
        description="Le copie telemetriche del tuo account: cosa è partito, cosa no, e le richieste di cancellazione."
        actions={<a className="settings-link" href="/telemetry" data-testid="telemetry-sent-preferences"><Icon name="shield" />Preferenze telemetriche</a>}
      />
      <Disclosure summary="Come leggere questa pagina">
        <p>
          Qui vedi le copie telemetriche del tuo account, distinte dagli originali, che restano con l’account. Ogni copia scade 90 giorni dopo la
          raccolta. I report Qualità sono aggregati dell’istanza, con i dati di più learner insieme e nessun valore tuo: vedi solo che un report è
          partito in un periodo a cui hai contribuito. Una richiesta di cancellazione non li cancella: i report aggregati già partiti scadono 90
          giorni dopo la raccolta, e i tuoi fatti Qualità non ancora inviati non partono più.
        </p>
      </Disclosure>
      {loadNotice?.tone === 'alert' ? <Feedback notice={loadNotice} /> : loadNotice && <p role="status" className="muted">{loadNotice.text}</p>}
      {view && (
        <>
          <div className="stat-grid">
            <Stat label="Inviati, non scaduti" value={view.totals.sent} />
            <Stat label="Non inviati" value={view.totals.notSent} />
            <Stat label="Cancellazioni chieste" value={view.deletionRequests.length} />
          </div>
          <p className="sent-subject">Il tuo identificativo pseudonimo: <code>{view.subject ?? 'nessuno, nulla è mai stato preparato'}</code>.</p>
          <Card title="Inviati" headingId="telemetry-sent-heading"
            description={view.sent.length < view.totals.sent ? `I più recenti ${view.sent.length} di ${view.totals.sent}.` : `${view.totals.sent} invii non ancora scaduti.`}>
            {view.sent.length > 0 && (
              <ul className="list-rows">
                {view.sent.map((entry) => (
                  <li key={entry.copyId ?? entry.reportId}>
                    <div className="row-main">
                      <span className="row-title">{LEVEL[entry.level]} <code>{entry.copyId ?? entry.reportId}</code></span>
                      <span className="row-meta">
                        Inviato il {instant(entry.sentAt)} a {entry.destination ?? 'destinazione non registrata'}, periodo {instant(entry.period.from)} – {instant(entry.period.to)},
                        raccolto il {instant(entry.collectedAt)}, scade il {instant(entry.expiresAt)}.
                      </span>
                    </div>
                    {entry.status === 'deletion_requested' && <Badge tone="warning">Cancellazione chiesta</Badge>}
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card title="Preparati o mai inviati" headingId="telemetry-not-sent-heading"
            description={view.notSent.length < view.totals.notSent ? `I più recenti ${view.notSent.length} di ${view.totals.notSent}.` : `${view.totals.notSent} copie non inviate.`}>
            {view.notSent.length > 0 && (
              <ul className="list-rows">
                {view.notSent.map((entry) => (
                  <li key={entry.copyId}>
                    <div className="row-main">
                      <span className="row-title">{LEVEL[entry.level]} <code>{entry.copyId}</code></span>
                      <span className="row-meta">Raccolto il {instant(entry.collectedAt)}, scade il {instant(entry.expiresAt)}.</span>
                    </div>
                    <Badge tone={entry.status === 'uncertain' ? 'warning' : 'neutral'}>{NOT_SENT[entry.status]}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <Card title="Richieste di cancellazione" headingId="telemetry-deletions-heading"
            description="Rimuove le copie Contenuti locali e chiede al servizio di raccolta di cancellare quelle inviate o incerte."
            actions={(
              <button type="button" className="danger" data-testid="telemetry-sent-request-deletion" onClick={() => void requestDeletion()} disabled={busy} aria-busy={busy}>
                Chiedi la cancellazione
              </button>
            )}>
            <Feedback notice={notice} />
            {view.deletionRequests.length === 0 ? <p className="muted">Nessuna richiesta.</p> : (
              <ul className="list-rows">{view.deletionRequests.map((request) => <DeletionRequest key={request.requestId} request={request} />)}</ul>
            )}
            <p className="field-hint settings-gap">
              La richiesta passa solo tramite identificativi pseudonimi. Senza un servizio che la confermi, la cancellazione remota resta non confermata.
            </p>
          </Card>
        </>
      )}
    </main>
  );
}
