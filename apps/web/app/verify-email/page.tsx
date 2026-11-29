'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MentatApiError, MentatClient } from '@mentat/sdk';

export default function VerifyEmailPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [token, setToken] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setToken(new URL(window.location.href).searchParams.get('token') ?? '');
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('Verifica in corso…');
    try {
      const result = await client.verifyEmail({ token });
      setMessage(result.message);
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Il link non è valido o è scaduto.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Verifica l’indirizzo email</h1>
      <p>Il link è monouso e scade dopo 30 minuti.</p>
      <form method="post" onSubmit={submit}>
        <input type="hidden" name="token" value={token} />
        <button type="submit" disabled={busy || !token}>Verifica email</button>
      </form>
      <p role="status" aria-live="polite">{message}</p>
      <a href="/login">Vai all’accesso</a>
    </main>
  );
}
