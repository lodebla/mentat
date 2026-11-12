'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { AccountSecurity, AccountSecurityEvent, Session } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';

const eventLabels: Record<AccountSecurityEvent['eventType'], string> = {
  operator_password_reset: 'Password reimpostata dall’operatore',
  temporary_password_login: 'Accesso eseguito con password temporanea',
  password_reset_by_email: 'Password reimpostata con link email',
  password_changed: 'Password cambiata',
  sessions_revoked: 'Accessi revocati',
  account_deactivated: 'Account disattivato',
  account_reactivated: 'Account riattivato',
};

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

export default function AccountPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [security, setSecurity] = useState<AccountSecurity | null>(null);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void client.getSession().then(async (current) => {
      const details = await client.getAccountSecurity();
      if (!active) return;
      setSession(current);
      setSecurity(details);
    }).catch(() => {
      if (active) setMessage('Accedi per controllare gli accessi e la sicurezza del tuo account.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [client]);

  async function refreshSecurity() {
    const details = await client.getAccountSecurity();
    setSecurity(details);
  }

  async function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('Aggiornamento della password…');
    try {
      const result = await client.changePassword({ currentPassword, newPassword });
      setSession((current) => current ? { ...current, passwordChangeRequired: false } : current);
      setCurrentPassword('');
      setNewPassword('');
      setMessage(result.message);
      await refreshSecurity();
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile aggiornare la password.');
    } finally {
      setBusy(false);
    }
  }

  async function revokeSession(sessionId?: string, current = false) {
    setBusy(true);
    setMessage(sessionId ? 'Chiusura dell’accesso…' : 'Chiusura di tutti gli accessi…');
    try {
      const result = sessionId
        ? await client.revokeSession(sessionId)
        : await client.revokeAllSessions();
      if (!sessionId || current) {
        window.location.assign('/login');
        return;
      }
      setMessage(result.message);
      await refreshSecurity();
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile chiudere gli accessi.');
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <main><h1>Account e accessi</h1><p role="status">Caricamento delle impostazioni…</p></main>;
  if (!session || !security) {
    return (
      <main>
        <h1>Account e accessi</h1>
        <p role="status">{message}</p>
        <a href="/login">Accedi</a>
      </main>
    );
  }

  return (
    <main>
      <h1>Account e accessi</h1>
      <p>Account: {session.email}{session.username ? ` (${session.username})` : ''}.</p>
      {session.passwordChangeRequired && (
        <p role="alert">L’operatore ha reimpostato la password. Scegli una password personale prima di usare Mentat.</p>
      )}
      <h2>Cambia password</h2>
      <p>La modifica chiude tutti gli altri accessi; questo browser resta collegato.</p>
      <form onSubmit={changePassword}>
        <label htmlFor="current-password">Password attuale</label>
        <input
          id="current-password"
          name="currentPassword"
          type="password"
          value={currentPassword}
          onChange={(event) => setCurrentPassword(event.target.value)}
          required
          autoComplete="current-password"
        />
        <label htmlFor="new-password">Nuova password (almeno 12 caratteri)</label>
        <input
          id="new-password"
          name="newPassword"
          type="password"
          value={newPassword}
          onChange={(event) => setNewPassword(event.target.value)}
          required
          minLength={12}
          maxLength={256}
          autoComplete="new-password"
        />
        <button type="submit" disabled={busy}>Aggiorna password</button>
      </form>

      <h2>Accessi attivi</h2>
      <p>Puoi chiudere un accesso singolo o tutti. Chiudere tutti gli accessi comprende il browser che stai usando e richiede un nuovo login.</p>
      {security.sessions.length === 0 ? <p>Nessun accesso attivo.</p> : (
        <ul>
          {security.sessions.map((access) => (
            <li key={access.sessionId}>
              <strong>{access.browser} su {access.device}{access.current ? ' (questo accesso)' : ''}</strong>
              <p>Ultimo utilizzo: {formatDate(access.lastUsedAt)}. Avviato: {formatDate(access.issuedAt)}.</p>
              <button
                type="button"
                disabled={busy}
                onClick={() => void revokeSession(access.sessionId, access.current)}
              >
                Revoca questo accesso
              </button>
            </li>
          ))}
        </ul>
      )}
      <button type="button" disabled={busy} onClick={() => void revokeSession()}>
        Revoca tutti gli accessi
      </button>

      <h2>Attività di sicurezza</h2>
      {security.events.length === 0 ? <p>Nessuna modifica di sicurezza registrata.</p> : (
        <ul>
          {security.events.map((entry) => (
            <li key={entry.eventId}>{eventLabels[entry.eventType]} — {formatDate(entry.occurredAt)}</li>
          ))}
        </ul>
      )}
      <p role="status" aria-live="polite">{message}</p>
      <a href="/">Torna a Mentat</a>
    </main>
  );
}
