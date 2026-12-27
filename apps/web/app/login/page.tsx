'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import type { PublicAuthConfiguration } from '@mentat/contract';
import { pruneCapstoneDrafts } from '../capstone-storage';
import { Disclosure, Field } from '../ui';
import { Feedback, failed, ok, type Notice } from '../settings-kit';
import { originMismatch } from '../origin-mismatch';
import { VerificationRequest } from '../verification-request';

export default function LoginPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<'login' | 'cancel' | null>(null);
  const [hydrated, setHydrated] = useState(false);
  const [closing, setClosing] = useState(false);
  const [unverified, setUnverified] = useState(false);
  const [cancelCode, setCancelCode] = useState('');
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
    setBusy('login');
    setNotice(ok('Accesso in corso…'));
    try {
      const session = await client.login({ identifier, password });
      await pruneCapstoneDrafts(session.accountId);
      window.location.assign('/');
    } catch (error) {
      // F23: a pending deletion blocks the login; the learner who asked can cancel it here with the same credentials.
      const pendingDeletion = error instanceof MentatApiError && error.code === 'account_closing';
      setClosing(pendingDeletion);
      const needsVerification = error instanceof MentatApiError && error.code === 'email_not_verified';
      setUnverified(needsVerification);
      setNotice(failed(pendingDeletion
        ? 'La cancellazione di questo account è stata richiesta: l’accesso è bloccato. Puoi annullarla finché non è scaduto il periodo di attesa.'
        : needsVerification ? 'Verifica l’indirizzo email prima di accedere. Se il link è scaduto, richiedine uno nuovo.'
        : error instanceof MentatApiError && error.code === 'invalid_credentials' ? 'Email o password non corretta.'
        // ORIGIN: refused by the origin check: the sentence with both addresses and the remedy, when the page knows them.
        : error instanceof MentatApiError && error.code === 'cross_site_request' ? `Accesso rifiutato dal controllo dell’origine. ${mismatch ?? error.message}`
        : error instanceof MentatApiError ? error.message : 'Impossibile accedere.'));
    } finally {
      setBusy(null);
    }
  }

  // F23: the one-time code of the receipt always cancels the learner's own request (even when the login's limit is used up); without it the
  // password is tried, under the login's limit.
  async function cancelDeletion(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy('cancel');
    try {
      await client.cancelAccountDeletion(cancelCode.trim() ? { identifier, cancelCode: cancelCode.trim() } : { identifier, password });
      setClosing(false);
      setCancelCode('');
      setNotice(ok('Cancellazione annullata: l’account è di nuovo attivo. Ora puoi accedere.'));
    } catch (error) {
      setNotice(failed(error instanceof MentatApiError && error.status === 409
        ? 'Il periodo per annullare è scaduto: l’account viene cancellato.'
        : error instanceof MentatApiError && error.status === 429
          ? 'Troppi tentativi con la password: usa il codice di annullamento.'
          : 'Non è stato possibile annullare la cancellazione: controlla l’email e il codice (o la password). Una cancellazione richiesta dall’amministratore la annulla solo l’amministratore.'));
    } finally {
      setBusy(null);
    }
  }

  const usernameLogin = configuration?.usernameLoginEnabled ?? false;
  const canCancel = hydrated && !!identifier && !!(cancelCode.trim() || (closing && password));
  return (
    <main className="auth-page">
      <header className="auth-head">
        <h1>Accedi a Mentat</h1>
        <p className="auth-lede">Riprendi da dove avevi lasciato.</p>
      </header>
      {mismatch && <p role="alert" data-testid="origin-mismatch">{mismatch}</p>}
      <form method="post" onSubmit={submit}>
        <Field id="identifier" label={usernameLogin ? 'Email o nome utente' : 'Email'}>
          <input
            id="identifier"
            name="identifier"
            type={usernameLogin ? 'text' : 'email'}
            disabled={!hydrated}
            value={identifier}
            onChange={(event) => setIdentifier(event.target.value)}
            required
            maxLength={254}
            autoComplete="username"
            autoFocus
          />
        </Field>
        <Field id="password" label="Password">
          <input id="password" name="password" type="password" disabled={!hydrated} value={password} onChange={(event) => setPassword(event.target.value)} required maxLength={256} autoComplete="current-password" />
        </Field>
        <button type="submit" data-testid="login-submit" disabled={busy !== null || !hydrated} aria-busy={busy === 'login' || !hydrated}>Accedi</button>
      </form>
      {notice ? <Feedback notice={notice} /> : <p role="status" aria-live="polite">{!hydrated ? 'Preparazione dell’accesso…' : ''}</p>}
      {configuration?.emailEnabled && <Disclosure summary="Non hai ricevuto il link di verifica?" defaultOpen={unverified}
        className="auth-disclosure" key={unverified ? 'verify' : 'resend'}>
        <VerificationRequest client={client} initialEmail={identifier.includes('@') ? identifier : ''} />
      </Disclosure>}
      <Disclosure summary="Hai chiesto la cancellazione dell’account?" defaultOpen={closing} className="auth-disclosure" key={closing ? 'closing' : 'idle'}>
        <form onSubmit={(event) => void cancelDeletion(event)}>
          <p className="auth-note">Annullala con l’email qui sopra e il codice di annullamento ricevuto con la richiesta.</p>
          <Field id="cancel-code" label="Codice di annullamento">
            <input id="cancel-code" name="cancelCode" value={cancelCode} onChange={(event) => setCancelCode(event.target.value)} autoComplete="off" maxLength={64} spellCheck={false} />
          </Field>
          <button type="submit" className="secondary" disabled={busy !== null || !canCancel} aria-busy={busy === 'cancel'}>Annulla la cancellazione</button>
        </form>
      </Disclosure>
      <footer className="auth-footer">
        {configuration && !configuration.emailEnabled && (
          <p className="auth-note">Servizi email assenti. Per recuperare la password, chiedi all’amministratore di reimpostarla dalla CLI dell’host.</p>
        )}
        <div className="auth-links">
          {configuration?.emailEnabled && <a href="/forgot-password">Password dimenticata</a>}
          {configuration?.registrationOpen
            ? <a href="/register">Crea un account</a>
            : <a href="/bootstrap">Configura il primo account</a>}
        </div>
      </footer>
    </main>
  );
}
