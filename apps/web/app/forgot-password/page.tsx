'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { PublicAuthConfiguration } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';

export default function ForgotPasswordPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void client.getAuthConfiguration().then(setConfiguration).catch(() => {
      setMessage('La configurazione dell’istanza non è disponibile.');
    });
  }, [client]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('Invio della richiesta…');
    try {
      const result = await client.requestPasswordReset({ email });
      setMessage(result.message);
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile completare la richiesta.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Recupera la password</h1>
      {!configuration?.emailEnabled ? (
        <p>Questa istanza non ha servizi email. Chiedi all’amministratore di reimpostare la password dalla CLI dell’host; non verrà inviato alcun messaggio.</p>
      ) : (
        <>
          <p>Se l’indirizzo può essere recuperato, riceverai un link monouso che scade dopo 30 minuti.</p>
          <form method="post" onSubmit={submit}>
            <label htmlFor="email">Email</label>
            <input id="email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="email" />
            <button type="submit" disabled={busy}>Invia il link di recupero</button>
          </form>
          <p role="status" aria-live="polite">{message}</p>
        </>
      )}
      <a href="/login">Vai all’accesso</a>
    </main>
  );
}
