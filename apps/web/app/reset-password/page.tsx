'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { Callout } from '../ui';
import { ConfirmPasswordField, Feedback, NewPasswordField, failed, ok, type Notice } from '../settings-kit';

export default function ResetPasswordPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [token, setToken] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setToken(new URL(window.location.href).searchParams.get('token') ?? '');
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!token) return;
    setBusy(true);
    setNotice(ok('Aggiornamento della password…'));
    try {
      const result = await client.resetPassword({ token, password });
      setNotice(ok(result.message));
      setPassword('');
      setConfirmation('');
    } catch (error) {
      setNotice(failed(error instanceof MentatApiError ? error.message : 'Il link non è valido o è scaduto.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="auth-page">
      <header className="auth-head">
        <h1>Imposta una nuova password</h1>
        <p className="auth-lede">Il link è monouso e scade dopo 30 minuti.</p>
      </header>
      {token === '' && (
        <Callout tone="warning"><p>Questo indirizzo non contiene il link di recupero: apri la pagina dal messaggio ricevuto via email.</p></Callout>
      )}
      <form method="post" onSubmit={submit}>
        <input type="hidden" name="token" value={token ?? ''} />
        <NewPasswordField id="password" name="password" label="Nuova password" value={password} onChange={setPassword} />
        <ConfirmPasswordField id="password-confirm" label="Ripeti la nuova password" password={password} value={confirmation} onChange={setConfirmation} />
        <button type="submit" disabled={busy || !token} aria-busy={busy}>Aggiorna password</button>
      </form>
      <Feedback notice={notice} />
      <footer className="auth-footer">
        <div className="auth-links"><a href="/login">Vai all’accesso</a></div>
      </footer>
    </main>
  );
}
