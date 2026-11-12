'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { AccountSecurity, AccountSecurityEvent, CredentialMetadata, Session } from '@mentat/contract';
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
  const [personalCredentials, setPersonalCredentials] = useState<readonly CredentialMetadata[]>([]);
  const [gitCredentials, setGitCredentials] = useState<readonly CredentialMetadata[]>([]);
  const [oauthProvider, setOauthProvider] = useState('openai');
  const [accessToken, setAccessToken] = useState('');
  const [refreshToken, setRefreshToken] = useState('');
  const [gitSourceId, setGitSourceId] = useState('');
  const [gitOrigin, setGitOrigin] = useState('');
  const [gitToken, setGitToken] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let active = true;
    void client.getSession().then(async (current) => {
      const details = await client.getAccountSecurity();
      const credentials = current.passwordChangeRequired ? [] : await client.getPersonalCredentials();
      const git = current.passwordChangeRequired ? [] : await client.getGitCredentials();
      if (!active) return;
      setSession(current);
      setSecurity(details);
      setPersonalCredentials(credentials);
      setGitCredentials(git);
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

  async function refreshCredentials() {
    const [credentials, git] = await Promise.all([client.getPersonalCredentials(), client.getGitCredentials()]);
    setPersonalCredentials(credentials);
    setGitCredentials(git);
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
      await Promise.all([refreshSecurity(), refreshCredentials()]);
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

  async function savePersonalCredential(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    try {
      await client.savePersonalOAuthCredential({
        provider: oauthProvider,
        accessToken,
        ...(refreshToken ? { refreshToken } : {}),
      });
      setAccessToken('');
      setRefreshToken('');
      await refreshCredentials();
      setMessage('OAuth collegato. I token non vengono mostrati di nuovo.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile collegare il token OAuth.');
    } finally {
      setBusy(false);
    }
  }

  async function disconnectPersonalCredential(credentialId: string) {
    setBusy(true);
    try {
      const result = await client.disconnectPersonalCredential(credentialId);
      await refreshCredentials();
      setMessage(result.message);
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile scollegare l’OAuth.');
    } finally {
      setBusy(false);
    }
  }

  async function saveGitCredential(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    try {
      await client.saveGitCredential({ sourceId: gitSourceId, origin: gitOrigin, token: gitToken });
      setGitToken('');
      await refreshCredentials();
      setMessage('Token Git collegato alla fonte e all’origine HTTPS indicata. Il valore non viene mostrato di nuovo.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile collegare il token Git.');
    } finally {
      setBusy(false);
    }
  }

  async function disconnectGitCredential(sourceId: string) {
    setBusy(true);
    try {
      const result = await client.disconnectGitCredential(sourceId);
      await refreshCredentials();
      setMessage(result.message);
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile scollegare il token Git.');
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

      <h2>Credenziali personali</h2>
      {session.passwordChangeRequired ? (
        <p>Prima di gestire credenziali, scegli una password personale.</p>
      ) : (
        <>
          <section aria-label="OAuth personale">
            <h3>OAuth del tuo account</h3>
            <p>Questi token sono disponibili soltanto per le chiamate del tuo account. Non vengono mostrati dopo il salvataggio.</p>
            <form onSubmit={savePersonalCredential}>
              <label htmlFor="oauth-provider">Provider</label>
              <input id="oauth-provider" value={oauthProvider} onChange={(event) => setOauthProvider(event.target.value)} required maxLength={64} disabled={busy} />
              <label htmlFor="oauth-access-token">Token di accesso</label>
              <input id="oauth-access-token" type="password" autoComplete="new-password" value={accessToken} onChange={(event) => setAccessToken(event.target.value)} required disabled={busy} />
              <label htmlFor="oauth-refresh-token">Token di rinnovo (opzionale)</label>
              <input id="oauth-refresh-token" type="password" autoComplete="new-password" value={refreshToken} onChange={(event) => setRefreshToken(event.target.value)} disabled={busy} />
              <button type="submit" disabled={busy}>Collega OAuth</button>
            </form>
            {personalCredentials.length === 0 ? <p>Nessun OAuth collegato.</p> : (
              <ul>
                {personalCredentials.map((credential) => (
                  <li key={credential.credentialId}>
                    {credential.provider} — ultime cifre: {credential.lastFour ?? 'non disponibili'} — collegato il {formatDate(credential.linkedAt)}
                    {' — '}<button type="button" disabled={busy} onClick={() => void disconnectPersonalCredential(credential.credentialId)}>Scollega OAuth</button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section aria-label="Token Git personali">
            <h3>Token Git per fonte</h3>
            <p>Il token è cifrato e legato all’ID della fonte e all’origine HTTPS esatta. Scollegarlo lo elimina subito; revocalo anche sul servizio Git.</p>
            <form onSubmit={saveGitCredential}>
              <label htmlFor="git-source-id">ID della fonte</label>
              <input id="git-source-id" value={gitSourceId} onChange={(event) => setGitSourceId(event.target.value)} required pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" disabled={busy} />
              <label htmlFor="git-origin">Origine HTTPS autorizzata</label>
              <input id="git-origin" type="url" value={gitOrigin} onChange={(event) => setGitOrigin(event.target.value)} required placeholder="https://git.example.test" disabled={busy} />
              <label htmlFor="git-token">Token Git in sola lettura</label>
              <input id="git-token" type="password" autoComplete="new-password" value={gitToken} onChange={(event) => setGitToken(event.target.value)} required disabled={busy} />
              <button type="submit" disabled={busy}>Collega token Git</button>
            </form>
            {gitCredentials.length === 0 ? <p>Nessun token Git collegato.</p> : (
              <ul>
                {gitCredentials.map((credential) => (
                  <li key={credential.credentialId}>
                    Fonte {credential.sourceId} — {credential.origin} — ultime cifre: {credential.lastFour ?? 'non disponibili'} — collegato il {formatDate(credential.linkedAt)}
                    {' — '}<button type="button" disabled={busy} onClick={() => void disconnectGitCredential(credential.sourceId ?? '')}>Scollega token Git</button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}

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
