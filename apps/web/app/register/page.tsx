'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { PublicAuthConfiguration } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { Field } from '../ui';
import { Feedback, NewPasswordField, failed, ok, type Notice } from '../settings-kit';

export default function RegisterPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [birthYear, setBirthYear] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void client.getAuthConfiguration().then(setConfiguration).catch(() => {
      setNotice(failed('La configurazione dell’istanza non è disponibile.'));
    });
  }, [client]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setNotice(ok('Invio della richiesta…'));
    try {
      const result = await client.register({ email, password, birthYear: Number(birthYear) });
      setNotice(ok(result.message));
      setPassword('');
    } catch (error) {
      setNotice(failed(error instanceof MentatApiError ? error.message : 'Impossibile completare la registrazione.'));
    } finally {
      setBusy(false);
    }
  }

  if (configuration && !configuration.registrationOpen) {
    return (
      <main className="auth-page">
        <header className="auth-head">
          <h1>Registrazione non disponibile</h1>
          <p className="auth-lede">Questa istanza self-hosted richiede l’invito dell’amministratore.</p>
        </header>
        <footer className="auth-footer"><div className="auth-links"><a href="/login">Vai all’accesso</a></div></footer>
      </main>
    );
  }

  return (
    <main className="auth-page">
      <header className="auth-head">
        <h1>Crea un account</h1>
        <p className="auth-lede">Prima di accedere verifica l’indirizzo usando il link monouso inviato via email.</p>
      </header>
      <form method="post" onSubmit={submit}>
        <Field id="email" label="Email">
          <input id="email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required maxLength={254} autoComplete="email" />
        </Field>
        <Field id="registration-birth-year" label="Anno di nascita (raccogliamo solo l’anno)">
          <input
            id="registration-birth-year"
            name="birthYear"
            type="number"
            inputMode="numeric"
            min={1900}
            max={new Date().getUTCFullYear()}
            step={1}
            value={birthYear}
            onChange={(event) => setBirthYear(event.target.value)}
            required
          />
        </Field>
        <NewPasswordField id="password" name="password" label="Password (almeno 12 caratteri)" value={password} onChange={setPassword} />
        <button type="submit" disabled={busy || !configuration?.registrationOpen} aria-busy={busy}>Registrati</button>
      </form>
      <Feedback notice={notice} />
      <footer className="auth-footer">
        <div className="auth-links"><span className="muted">Hai già un account?</span><a href="/login">Vai all’accesso</a></div>
      </footer>
    </main>
  );
}
