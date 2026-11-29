'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { PublicAuthConfiguration } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';

export default function BootstrapPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [birthYear, setBirthYear] = useState('');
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
    setMessage('Creazione dell’account…');
    try {
      const result = await client.bootstrap({
        code,
        email,
        ...(configuration?.usernameLoginEnabled && username ? { username } : {}),
        password,
        birthYear: Number(birthYear),
      });
      if ('message' in result) {
        setMessage(result.message);
      } else {
        window.location.assign('/');
      }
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
      {configuration?.emailEnabled
        ? <p>Prima dell’accesso dovrai verificare l’indirizzo con il link inviato via email.</p>
        : <p>Servizi email assenti: l’indirizzo resterà non verificato. Per recuperare la password, chiedi all’amministratore di reimpostarla dalla CLI dell’host.</p>}
      <form method="post" onSubmit={submit}>
        <label htmlFor="bootstrap-code">Codice monouso</label>
        <input id="bootstrap-code" name="code" value={code} onChange={(event) => setCode(event.target.value)} required autoComplete="one-time-code" />
        <label htmlFor="email">Email</label>
        <input id="email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="email" />
        {configuration?.usernameLoginEnabled && (
          <>
            <label htmlFor="username">Nome utente (opzionale)</label>
            <input id="username" name="username" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_.-]{2,31}" />
          </>
        )}
        <label htmlFor="bootstrap-birth-year">Anno di nascita (raccogliamo solo l’anno)</label>
        <input
          id="bootstrap-birth-year"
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
        <button type="submit" data-testid="bootstrap-submit" disabled={busy || !hydrated || !configuration}>Crea account</button>
      </form>
      <p role="status" aria-live="polite">{message || (!hydrated ? 'Preparazione del modulo…' : '')}</p>
      <a href="/login">Vai all’accesso</a>
    </main>
  );
}
