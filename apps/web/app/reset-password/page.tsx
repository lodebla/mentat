'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MentatApiError, MentatClient } from '@mentat/sdk';

export default function ResetPasswordPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [token, setToken] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setToken(new URL(window.location.href).searchParams.get('token') ?? '');
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('Aggiornamento della password…');
    try {
      const result = await client.resetPassword({ token, password });
      setMessage(result.message);
      setPassword('');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Il link non è valido o è scaduto.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Imposta una nuova password</h1>
      <p>Il link è monouso e scade dopo 30 minuti. La nuova password deve avere almeno 12 caratteri.</p>
      <form method="post" onSubmit={submit}>
        <input type="hidden" name="token" value={token} />
        <label htmlFor="password">Nuova password</label>
        <input id="password" name="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required minLength={12} autoComplete="new-password" />
        <button type="submit" disabled={busy || !token}>Aggiorna password</button>
      </form>
      <p role="status" aria-live="polite">{message}</p>
      <a href="/login">Vai all’accesso</a>
    </main>
  );
}
