'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { PublicAuthConfiguration } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { Callout, Field } from '../ui';
import { Feedback, failed, ok, type Notice } from '../settings-kit';

export default function ForgotPasswordPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [email, setEmail] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void client.getAuthConfiguration().then(setConfiguration).catch(() => {
      setNotice(failed('La configurazione dell’istanza non è disponibile.'));
    });
  }, [client]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setNotice(ok('Invio della richiesta…'));
    try {
      const result = await client.requestPasswordReset({ email });
      setNotice(ok(result.message));
    } catch (error) {
      setNotice(failed(error instanceof MentatApiError ? error.message : 'Impossibile completare la richiesta.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <header className="auth-head">
        <h1>Recupera la password</h1>
        {configuration?.emailEnabled && <p className="auth-lede">Se l’indirizzo può essere recuperato, riceverai un link monouso che scade dopo 30 minuti.</p>}
      </header>
      {configuration === null && notice === null ? (
        <p className="muted">Caricamento…</p>
      ) : !configuration?.emailEnabled ? (
        <Callout tone="neutral" icon="lock">
          <p>Questa istanza non ha servizi email. Chiedi all’amministratore di reimpostare la password dalla CLI dell’host; non verrà inviato alcun messaggio.</p>
        </Callout>
      ) : (
        <form method="post" onSubmit={submit}>
          <Field id="email" label="Email">
            <input id="email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required maxLength={254} autoComplete="email" />
          </Field>
          <button type="submit" disabled={busy} aria-busy={busy}>Invia il link di recupero</button>
        </form>
      )}
      <Feedback notice={notice} />
      <footer className="auth-footer">
        <div className="auth-links"><a href="/login">Vai all’accesso</a></div>
      </footer>
    </main>
  );
}
