'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { TelemetryDeletionRequestView, TelemetrySentView } from '@mentat/contract';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';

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
      Richiesta {request.requestId} del {instant(request.requestedAt)} ({ORIGIN[request.origin]}): {LOCAL[request.local]}; {REMOTE[request.remote]}.
      {request.copyIds.length > 0 && <> Identificativi: {request.copyIds.join(', ')}.</>}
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
  const [message, setMessage] = useState('Caricamento dei dati inviati…');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setView(await client.getTelemetrySent());
      setMessage('');
    } catch (error) {
      setMessage(error instanceof MentatApiError && error.status === 401 ? 'Accedi per vedere i dati inviati.' : 'I dati inviati non sono disponibili.');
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
    setMessage('Invio della richiesta di cancellazione…');
    try {
      await client.requestTelemetryDeletion({ commandId: newCommandId() });
      setMessage('Richiesta registrata. Lo stato si aggiorna qui sotto.');
      await load();
    } catch {
      setMessage('La richiesta non è stata registrata. Riprova.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Dati inviati</h1>
      <p>
        Qui vedi le copie telemetriche del tuo account, distinte dagli originali, che restano con l’account. Ogni copia scade 90 giorni dopo la
        raccolta. I report Qualità sono aggregati dell’istanza, con i dati di più learner insieme e nessun valore tuo: vedi solo che un report è
        partito in un periodo a cui hai contribuito. Una richiesta di cancellazione non li cancella: i report aggregati già partiti scadono 90
        giorni dopo la raccolta, e i tuoi fatti Qualità non ancora inviati non partono più.
      </p>
      {view && (
        <>
          <p>Il tuo identificativo pseudonimo: {view.subject ?? 'nessuno, nulla è mai stato preparato'}.</p>
          <section aria-labelledby="telemetry-sent-heading">
            <h2 id="telemetry-sent-heading">Inviati</h2>
            <p>{view.sent.length < view.totals.sent ? `I più recenti ${view.sent.length} di ${view.totals.sent}.` : `${view.totals.sent} invii non ancora scaduti.`}</p>
            <ul>
              {view.sent.map((entry) => (
                <li key={entry.copyId ?? entry.reportId}>
                  {LEVEL[entry.level]} {entry.copyId ?? entry.reportId}: inviato il {instant(entry.sentAt)} a {entry.destination ?? 'destinazione non registrata'},
                  periodo {instant(entry.period.from)} – {instant(entry.period.to)}, raccolto il {instant(entry.collectedAt)}, scade il {instant(entry.expiresAt)}
                  {entry.status === 'deletion_requested' ? '; cancellazione chiesta' : ''}.
                </li>
              ))}
            </ul>
          </section>
          <section aria-labelledby="telemetry-not-sent-heading">
            <h2 id="telemetry-not-sent-heading">Preparati o mai inviati</h2>
            <p>{view.notSent.length < view.totals.notSent ? `I più recenti ${view.notSent.length} di ${view.totals.notSent}.` : `${view.totals.notSent} copie non inviate.`}</p>
            <ul>
              {view.notSent.map((entry) => (
                <li key={entry.copyId}>
                  {LEVEL[entry.level]} {entry.copyId}: {NOT_SENT[entry.status]}; raccolto il {instant(entry.collectedAt)}, scade il {instant(entry.expiresAt)}.
                </li>
              ))}
            </ul>
          </section>
          <section aria-labelledby="telemetry-deletions-heading">
            <h2 id="telemetry-deletions-heading">Richieste di cancellazione</h2>
            <p>
              La richiesta rimuove le copie telemetriche Contenuti locali e chiede al servizio di raccolta di cancellare quelle inviate o con esito
              incerto, solo tramite identificativi pseudonimi. Senza un servizio che la confermi, la cancellazione remota resta non confermata.
            </p>
            {view.deletionRequests.length === 0 ? <p>Nessuna richiesta.</p> : (
              <ul>{view.deletionRequests.map((request) => <DeletionRequest key={request.requestId} request={request} />)}</ul>
            )}
            <button type="button" data-testid="telemetry-sent-request-deletion" onClick={() => void requestDeletion()} disabled={busy}>Chiedi la cancellazione</button>
          </section>
        </>
      )}
      <p role="status" aria-live="polite">{message}</p>
      <a href="/telemetry" data-testid="telemetry-sent-preferences">Preferenze telemetriche</a>
    </main>
  );
}
