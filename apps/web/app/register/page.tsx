'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { PublicAuthConfiguration } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';

export default function RegisterPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [birthYear, setBirthYear] = useState('');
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
      const result = await client.register({ email, password, birthYear: Number(birthYear) });
      setMessage(result.message);
      setPassword('');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile completare la registrazione.');
    } finally {
      setBusy(false);
    }
  }

  if (configuration && !configuration.registrationOpen) {
    return <main><h1>Registrazione non disponibile</h1><p>Questa istanza self-hosted richiede l’invito dell’amministratore.</p><a href="/login">Vai all’accesso</a></main>;
  }

  return (
    <main>
      <h1>Crea un account</h1>
      <p>Prima di accedere verifica l’indirizzo usando il link monouso inviato via email.</p>
      <form method="post" onSubmit={submit}>
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="email" />
        <label htmlFor="registration-birth-year">Anno di nascita (raccogliamo solo l’anno)</label>
        <input
          id="registration-birth-year"
          name="birthYear"
          type="number"
          min={1900}
          max={new Date().getUTCFullYear()}
          step={1}
          value={birthYear}
          onChange={(event) => setBirthYear(event.target.value)}
          required
        />
        <label htmlFor="password">Password (almeno 12 caratteri)</label>
        <input id="password" name="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required minLength={12} autoComplete="new-password" />
        <button type="submit" disabled={busy || !configuration?.registrationOpen}>Registrati</button>
      </form>
      <p role="status" aria-live="polite">{message}</p>
      <a href="/login">Vai all’accesso</a>
    </main>
  );
}
