'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import type { PublicAuthConfiguration } from '@mentat/contract';

export default function LoginPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    let active = true;
    void client.getAuthConfiguration().then((result) => {
      if (active) setConfiguration(result);
    }).catch(() => {
      if (active) setMessage('La configurazione dell’istanza non è disponibile.');
    }).finally(() => {
      if (active) setHydrated(true);
    });
    return () => { active = false; };
  }, [client]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('Accesso in corso…');
    try {
      await client.login({ identifier, password });
      window.location.assign('/');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile accedere.');
    } finally {
      setBusy(false);
    }
  }

  const usernameLogin = configuration?.usernameLoginEnabled ?? false;
  return (
    <main>
      <h1>Accedi a Mentat</h1>
      {configuration && !configuration.emailEnabled && (
        <p>Servizi email assenti. Per recuperare la password, chiedi all’amministratore di reimpostarla dalla CLI dell’host.</p>
      )}
      <form method="post" onSubmit={submit}>
        <label htmlFor="identifier">{usernameLogin ? 'Email o nome utente' : 'Email'}</label>
        <input
          id="identifier"
          name="identifier"
          type={usernameLogin ? 'text' : 'email'}
          value={identifier}
          onChange={(event) => setIdentifier(event.target.value)}
          required
          autoComplete="username"
        />
        <label htmlFor="password">Password</label>
        <input id="password" name="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required autoComplete="current-password" />
        <button type="submit" data-testid="login-submit" disabled={busy || !hydrated}>Accedi</button>
      </form>
      <p role="status" aria-live="polite">{message || (!hydrated ? 'Preparazione dell’accesso…' : '')}</p>
      {configuration?.emailEnabled && <p><a href="/forgot-password">Password dimenticata</a></p>}
      {configuration?.registrationOpen
        ? <a href="/register">Crea un account</a>
        : <a href="/bootstrap">Configura il primo account</a>}
    </main>
  );
}
