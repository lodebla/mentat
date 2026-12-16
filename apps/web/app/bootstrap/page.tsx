'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { PublicAuthConfiguration } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { Field } from '../ui';
import { VerificationRequest } from '../verification-request';
import { Feedback, NewPasswordField, failed, ok, type Notice } from '../settings-kit';
import { originMismatch } from '../origin-mismatch';

export default function BootstrapPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [birthYear, setBirthYear] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [mismatch, setMismatch] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    void client.getAuthConfiguration().then((result) => {
      if (active) {
        setConfiguration(result);
        setMismatch(originMismatch(result.origin, window.location.origin));
      }
    }).catch(() => {
      if (active) setNotice(failed('La configurazione dell’istanza non è disponibile.'));
    }).finally(() => {
      if (active) setHydrated(true);
    });
    return () => { active = false; };
  }, [client]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setNotice(ok('Creazione dell’account…'));
    try {
      const result = await client.bootstrap({
        code,
        email,
        ...(configuration?.usernameLoginEnabled && username ? { username } : {}),
        password,
        birthYear: Number(birthYear),
      });
      if ('message' in result) {
        setCreated(true);
        setNotice(ok('Account creato. Apri il link ricevuto via email entro 30 minuti per poter accedere.'));
      } else {
        window.location.assign('/');
      }
    } catch (error) {
      if (error instanceof MentatApiError && error.code === 'email_delivery_failed') {
        setCreated(true);
        setNotice(failed('Account creato, ma l’email non è partita. Richiedi un nuovo link senza ripetere la creazione.'));
        return;
      }
      setNotice(failed(error instanceof MentatApiError
        // ORIGIN: refused by the origin check: the sentence with both addresses and the remedy, when the page knows them.
        ? error.code === 'cross_site_request' ? `Creazione rifiutata dal controllo dell’origine. ${mismatch ?? error.message}` : error.message
        : 'Impossibile creare il primo account.'));
    } finally {
      setBusy(false);
    }
  }

  if (created) return <main className="auth-page">
    <header className="auth-head"><h1>Verifica la tua email</h1></header>
    <Feedback notice={notice} />
    <VerificationRequest client={client} initialEmail={email} />
    <footer className="auth-footer"><a href="/login">Vai all’accesso</a></footer>
  </main>;

  return (
    <main className="auth-page">
      <header className="auth-head">
        <h1>Configura il primo account</h1>
        <p className="auth-lede">Il primo account diventa amministratore dell’istanza e learner.</p>
      </header>
      {mismatch && <p role="alert" data-testid="origin-mismatch">{mismatch}</p>}
      <form method="post" onSubmit={submit}>
        <Field id="bootstrap-code" label="Codice monouso">
          <input id="bootstrap-code" name="code" value={code} onChange={(event) => setCode(event.target.value)} required minLength={32} maxLength={128}
            autoComplete="one-time-code" spellCheck={false} className="auth-code" />
        </Field>
        <Field id="email" label="Email">
          <input id="email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required maxLength={254} autoComplete="email" />
        </Field>
        {configuration?.usernameLoginEnabled && (
          <Field id="username" label="Nome utente (opzionale)" hint="Da 3 a 32 caratteri: lettere, numeri e . _ - (non all’inizio).">
            <input id="username" name="username" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" minLength={3} maxLength={32}
              pattern="[A-Za-z0-9][A-Za-z0-9_.-]{2,31}" aria-describedby="username-hint" spellCheck={false} />
          </Field>
        )}
        <Field id="bootstrap-birth-year" label="Anno di nascita (raccogliamo solo l’anno)">
          <input
            id="bootstrap-birth-year"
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
        <button type="submit" data-testid="bootstrap-submit" disabled={busy || !hydrated || !configuration} aria-busy={busy || !hydrated}>Crea account</button>
      </form>
      {notice ? <Feedback notice={notice} /> : <p role="status" aria-live="polite">{!hydrated ? 'Preparazione del modulo…' : ''}</p>}
      <footer className="auth-footer">
        {configuration && (
          <p className="auth-note">
            {configuration.emailEnabled
              ? 'Prima dell’accesso dovrai verificare l’indirizzo con il link inviato via email.'
              : 'Servizi email assenti: l’indirizzo resterà non verificato. Per recuperare la password, chiedi all’amministratore di reimpostarla dalla CLI dell’host.'}
          </p>
        )}
        <div className="auth-links"><a href="/login">Vai all’accesso</a></div>
      </footer>
    </main>
  );
}
