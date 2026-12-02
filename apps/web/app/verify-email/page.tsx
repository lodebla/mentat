'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { Callout } from '../ui';
import { Feedback, failed, ok, type Notice } from '../settings-kit';

export default function VerifyEmailPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [token, setToken] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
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
      const result = await client.verifyEmail({ token });
      setNotice(ok(result.message));
    } catch (error) {
      setNotice(failed(error instanceof MentatApiError ? error.message : 'Il link non è valido o è scaduto.'));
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
      {token === '' && (
        <Callout tone="warning"><p>Questo indirizzo non contiene il link di verifica: apri la pagina dal messaggio ricevuto via email.</p></Callout>
      )}
      <form method="post" onSubmit={submit}>
        <input type="hidden" name="token" value={token ?? ''} />
        <button type="submit" disabled={busy || !token} aria-busy={busy}>Verifica email</button>
      </form>
      <Feedback notice={notice} />
      <footer className="auth-footer">
        <div className="auth-links"><a href="/login">Vai all’accesso</a></div>
      </footer>
    </main>
  );
}
