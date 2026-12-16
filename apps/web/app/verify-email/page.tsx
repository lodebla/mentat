'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { VerificationRequest } from '../verification-request';
import { Callout } from '../ui';
import { Feedback, failed, ok, type Notice } from '../settings-kit';

export default function VerifyEmailPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [token, setToken] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [verified, setVerified] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setToken(new URL(window.location.href).searchParams.get('token') ?? '');
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token) return;
    setBusy(true);
    setNotice(ok('Verifica in corso…'));
    try {
      await client.verifyEmail({ token });
      setVerified(true);
      setNotice(ok('Indirizzo verificato. Ora puoi accedere a Mentat.'));
    } catch (error) {
      if (error instanceof MentatApiError && error.status === 400) {
        setToken('');
        setNotice(failed('Link non valido, scaduto o già usato. Se hai già verificato l’indirizzo, vai all’accesso.'));
      } else setNotice(failed('Verifica non riuscita. Riprova tra poco.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <header className="auth-head">
        <h1>Verifica l’indirizzo email</h1>
        <p className="auth-lede">Il link è monouso e scade dopo 30 minuti.</p>
      </header>
      {token === '' && !notice && (
        <Callout tone="warning"><p>Questo indirizzo non contiene il link di verifica: apri la pagina dal messaggio ricevuto via email.</p></Callout>
      )}
      {token && !verified && <form method="post" onSubmit={submit}>
        <input type="hidden" name="token" value={token ?? ''} />
        <button type="submit" disabled={busy || !token} aria-busy={busy}>Verifica email</button>
      </form>}
      <Feedback notice={notice} />
      {token === '' && notice && <VerificationRequest client={client} />}
      <footer className="auth-footer">
        <div className="auth-links"><a href="/login">Vai all’accesso</a></div>
      </footer>
    </main>
  );
}
