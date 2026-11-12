'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MentatApiError, MentatClient } from '@mentat/sdk';

export default function BootstrapPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('Creazione dell’account…');
    try {
      await client.bootstrap({ code, email, password });
      window.location.assign('/');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile creare il primo account.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main>
      <h1>Configura il primo account</h1>
      <p>Il primo account diventa amministratore dell’istanza e learner.</p>
      <form method="post" onSubmit={submit}>
        <label htmlFor="bootstrap-code">Codice monouso</label>
        <input id="bootstrap-code" name="code" value={code} onChange={(event) => setCode(event.target.value)} required autoComplete="one-time-code" />
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="email" />
        <label htmlFor="password">Password (almeno 12 caratteri)</label>
        <input id="password" name="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required minLength={12} autoComplete="new-password" />
        <button type="submit" data-testid="bootstrap-submit" disabled={busy || !hydrated}>Crea account</button>
      </form>
      <p role="status" aria-live="polite">{message || (!hydrated ? 'Preparazione del modulo…' : '')}</p>
      <a href="/login">Vai all’accesso</a>
    </main>
  );
}
