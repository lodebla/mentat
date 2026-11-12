'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MentatApiError, MentatClient } from '@mentat/sdk';

export default function LoginPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('Accesso in corso…');
    try {
      await client.login({ email, password });
      window.location.assign('/');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile accedere.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Accedi a Mentat</h1>
      <form method="post" onSubmit={submit}>
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="email" />
        <label htmlFor="password">Password</label>
        <input id="password" name="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required autoComplete="current-password" />
        <button type="submit" data-testid="login-submit" disabled={busy || !hydrated}>Accedi</button>
      </form>
      <p role="status" aria-live="polite">{message || (!hydrated ? 'Preparazione dell’accesso…' : '')}</p>
      <a href="/bootstrap">Configura il primo account</a>
    </main>
  );
}
