'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';

/**
 * F23 «Cancella l’account»: the export proposed first, then password and confirmation. A request blocks the account at once (this session
 * ends) and deletes it after the grace period, cancellable from the login with the one-time code shown here once (and sent by email when
 * the instance has SMTP); «Cancella subito» deletes it at once, without a way back.
 */
export function AccountDeletionSettings({ client }: { client: MentatClient }) {
  const [graceDays, setGraceDays] = useState<number | null>(null);
  const [password, setPassword] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [state, setState] = useState('Nessuna cancellazione richiesta.');
  const [message, setMessage] = useState('');
  const [cancelCode, setCancelCode] = useState<string | null>(null);

  useEffect(() => {
    void client.getAccountDeletion().then((status) => setGraceDays(status.graceDays)).catch(() => undefined);
  }, [client]);

  async function submit(immediate: boolean) {
    setBusy(true);
    setMessage('');
    try {
      const receipt = await client.requestAccountDeletion({ commandId: newCommandId(), password, confirm: true, ...(immediate ? { immediate: true } : {}) });
      setPassword('');
      setCancelCode(receipt.cancelCode);
      setState(receipt.deleteAfter
        ? `Cancellazione richiesta: l’account è bloccato e sarà cancellato il ${new Date(receipt.deleteAfter).toLocaleString('it-IT')}. Fino ad allora puoi annullarla dalla pagina di accesso.`
        : 'Cancellazione in corso: l’account è bloccato e i suoi dati vengono cancellati ora.');
      // The code is shown only here: the page stays until the learner leaves it.
      if (!receipt.cancelCode) window.setTimeout(() => window.location.assign('/login'), 4_000);
    } catch (error) {
      setMessage(error instanceof MentatApiError && error.status === 403
        ? 'La password non è corretta.'
        : error instanceof MentatApiError && error.status === 409
          ? 'La cancellazione di questo account è già stata richiesta.'
          : 'Non è stato possibile richiedere la cancellazione. Riprova.');
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submit(false);
  }

  const ready = confirmed && password.length > 0 && !busy;
  return (
    <section aria-labelledby="account-deletion-heading">
      <h2 id="account-deletion-heading">Cancella l’account</h2>
      <p>Prima di cancellare, esporta i tuoi dati con «Esporta i miei dati»: dopo la cancellazione non si possono più recuperare.</p>
      <p>
        La richiesta blocca subito l’account: tutte le sessioni si chiudono e nessun lavoro continua.
        {graceDays !== null && ` I dati vengono cancellati dopo ${graceDays} giorni; fino ad allora puoi annullare dalla pagina di accesso con il codice di annullamento che ricevi qui.`}
        {' '}«Cancella subito» cancella tutto ora, senza possibilità di annullare.
      </p>
      <p role="status" aria-live="polite">{state}</p>
      {cancelCode && (
        <p>
          Codice di annullamento: <code data-testid="account-deletion-cancel-code">{cancelCode}</code>. Conservalo: serve per annullare la
          cancellazione dalla pagina di accesso e viene mostrato una sola volta. <a href="/login">Vai alla pagina di accesso</a>
        </p>
      )}
      <form onSubmit={onSubmit}>
        <label>
          Password
          <input type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
        </label>
        <label>
          <input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
          Confermo di voler cancellare l’account e tutti i suoi dati
        </label>
        <button type="submit" disabled={!ready}>Richiedi la cancellazione</button>
        <button type="button" disabled={!ready} onClick={() => void submit(true)}>Cancella subito</button>
      </form>
      {message && <p role="alert">{message}</p>}
    </section>
  );
}
