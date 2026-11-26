'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { AccountSecurity, AccountSecurityEvent, CredentialMetadata, PersonalProviderStatus, ProviderDisclosure, ProviderRole, Session } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { ReminderSettings } from '../reminder-settings';
import { ReturnPlanSettings } from '../return-plan';
import { DataExportSettings } from '../data-export';
import { AccountDeletionSettings } from '../account-deletion';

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

const providerStateLabels: Record<PersonalProviderStatus['state'], string> = {
  not_connected: 'Nessun account ChatGPT collegato.',
  unknown: 'Stato del provider non noto.',
  available: 'L’ultimo tentativo del provider è riuscito.',
  provider_busy: 'Il provider ha segnalato occupazione o un limite temporaneo.',
  quota_exhausted: 'Il provider ha segnalato una quota esaurita.',
  reconnect_required: 'Il provider richiede di ricollegare ChatGPT.',
  key_missing: 'La chiave principale dell’istanza non è disponibile. Contatta l’amministratore.',
  key_unreadable: 'La chiave principale dell’istanza non è leggibile. Contatta l’amministratore.',
  key_wrong: 'La chiave principale dell’istanza non è corretta. Contatta l’amministratore.',
  key_check_missing: 'Il controllo della chiave principale non è disponibile. Contatta l’amministratore.',
  secret_corrupt: 'La credenziale salvata è danneggiata. Contatta l’amministratore.',
};

const providerRoleLabels: Record<ProviderRole, string> = {
  tutor: 'Tutor',
  reviewer: 'Reviewer',
  solver: 'Solver',
  exercise_generator: 'Generatore di esercizi',
  roadmap_generator: 'Generatore di roadmap',
  artifact_generator: 'Generatore di artefatti',
  continuity_summary: 'Riassunto di continuità',
};

const roleDataCategories: Record<ProviderRole, string> = {
  tutor: 'messaggi dell’apprendente e contesto necessario alla conversazione',
  reviewer: 'risposta dell’apprendente, esercizio, risposta di riferimento e criteri di valutazione',
  solver: 'problema, risposta e codice pertinente',
  exercise_generator: 'obiettivi di apprendimento, esercizi e contesto richiesto',
  roadmap_generator: 'obiettivi e progressi di apprendimento necessari alla roadmap',
  artifact_generator: 'richiesta, estratti del repository e codice pertinente',
  continuity_summary: 'testo delle sessioni precedenti necessario al riassunto',
};

export default function AccountPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [security, setSecurity] = useState<AccountSecurity | null>(null);
  const [personalCredentials, setPersonalCredentials] = useState<readonly CredentialMetadata[]>([]);
  const [providerStatus, setProviderStatus] = useState<PersonalProviderStatus | null>(null);
  const [providerDisclosures, setProviderDisclosures] = useState<readonly ProviderDisclosure[] | null>(null);
  const [gitCredentials, setGitCredentials] = useState<readonly CredentialMetadata[]>([]);
  const [chatGptLoginId, setChatGptLoginId] = useState<string | null>(null);
  const [chatGptAuthorizationUrl, setChatGptAuthorizationUrl] = useState<string | null>(null);
  const [chatGptLoginStatus, setChatGptLoginStatus] = useState<'pending' | 'connected' | 'failed' | null>(null);
  const [chatGptCallbackUrl, setChatGptCallbackUrl] = useState('');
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
      const provider = current.passwordChangeRequired ? null : await client.getPersonalProviderStatus().catch(() => null);
      const disclosures = current.passwordChangeRequired ? [] : await client.getProviderDisclosures().catch(() => null);
      if (!active) return;
      setSession(current);
      setSecurity(details);
      setPersonalCredentials(credentials);
      setGitCredentials(git);
      setProviderDisclosures(disclosures);
      setProviderStatus(provider);
    }).catch(() => {
      if (active) setMessage('Accedi per controllare gli accessi e la sicurezza del tuo account.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [client]);

  useEffect(() => {
    if (!chatGptLoginId || chatGptLoginStatus !== 'pending') return;

    let active = true;
    let timeout: number | undefined;
    const poll = async () => {
      try {
        const login = await client.getChatGPTOAuthLogin(chatGptLoginId);
        if (!active) return;
        if (login.status === 'pending') {
          timeout = window.setTimeout(() => void poll(), 1500);
          return;
        }

        if (login.status === 'connected') {
          let connectionMessage = 'ChatGPT collegato.';
          let credentials: readonly CredentialMetadata[] | null = null;
          try {
            credentials = await client.getPersonalCredentials();
          } catch (error) {
            connectionMessage = error instanceof MentatApiError
              ? `ChatGPT collegato, ma non è stato possibile aggiornare l’elenco delle credenziali: ${error.message}`
              : 'ChatGPT collegato, ma non è stato possibile aggiornare l’elenco delle credenziali.';
          }
          if (!active) return;
          if (credentials) setPersonalCredentials(credentials);
          setChatGptLoginStatus('connected');
          setChatGptAuthorizationUrl(null);
          setMessage(connectionMessage);
          return;
        }

        setChatGptLoginStatus('failed');
        setChatGptAuthorizationUrl(null);
        setMessage('La connessione ChatGPT non è riuscita. Avvia una nuova procedura per riprovare.');
      } catch (error) {
        if (!active) return;
        setMessage(error instanceof MentatApiError ? error.message : 'Impossibile controllare lo stato della connessione ChatGPT.');
        timeout = window.setTimeout(() => void poll(), 3000);
      }
    };

    timeout = window.setTimeout(() => void poll(), 1000);
    return () => {
      active = false;
      if (timeout !== undefined) window.clearTimeout(timeout);
    };
  }, [client, chatGptLoginId, chatGptLoginStatus]);

  const chatGptConnected = personalCredentials.some(
    (credential) => credential.kind === 'provider_oauth' && credential.provider.toLowerCase() === 'openai',
  );

  async function refreshSecurity() {
    const details = await client.getAccountSecurity();
    setSecurity(details);
  }

  async function refreshCredentials() {
    const [credentials, git, provider] = await Promise.all([
      client.getPersonalCredentials(),
      client.getGitCredentials(),
      client.getPersonalProviderStatus(),
    ]);
    setPersonalCredentials(credentials);
    setGitCredentials(git);
    setProviderStatus(provider);
  }

  async function refreshProviderDisclosures() {
    try {
      setProviderDisclosures(await client.getProviderDisclosures());
    } catch {
      setProviderDisclosures(null);
    }
  }

  async function acknowledgeProviderDisclosure(disclosure: ProviderDisclosure) {
    setBusy(true);
    try {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      await refreshProviderDisclosures();
      setMessage(`Informativa per ${providerRoleLabels[disclosure.role]} presa visione. Non è una scelta di consenso alla telemetria.`);
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile salvare la presa visione dell’informativa provider.');
    } finally {
      setBusy(false);
    }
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
      await Promise.all([refreshSecurity(), refreshCredentials(), refreshProviderDisclosures()]);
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

  async function startChatGPTOAuth() {
    setBusy(true);
    setMessage('Avvio della connessione ChatGPT…');
    try {
      const login = await client.beginChatGPTOAuthLogin();
      setChatGptLoginId(login.loginId);
      setChatGptAuthorizationUrl(login.authorizationUrl);
      setChatGptCallbackUrl('');
      setChatGptLoginStatus('pending');
      setMessage('Apri ChatGPT per autorizzare la connessione, poi inserisci qui l’URL di reindirizzamento.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile avviare la connessione ChatGPT.');
    } finally {
      setBusy(false);
    }
  }

  async function submitChatGPTOAuthCallback(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!chatGptLoginId) return;
    setBusy(true);
    try {
      const result = await client.submitChatGPTOAuthCallback(chatGptLoginId, chatGptCallbackUrl);
      setChatGptCallbackUrl('');
      setMessage(result.message);
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile completare la connessione ChatGPT.');
    } finally {
      setBusy(false);
    }
  }

  async function cancelChatGPTOAuth() {
    if (!chatGptLoginId) return;
    setBusy(true);
    try {
      const result = await client.cancelChatGPTOAuthLogin(chatGptLoginId);
      setChatGptLoginId(null);
      setChatGptAuthorizationUrl(null);
      setChatGptCallbackUrl('');
      setChatGptLoginStatus(null);
      setMessage(result.message);
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile annullare la connessione ChatGPT.');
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
      <h2>Informazioni sui dati condivisi con i provider</h2>
      <section aria-label="Informazioni sui dati dei provider">
        <p>Prima di usare un modello, considera che Mentat può inviare al provider selezionato i dati necessari al ruolo e alla richiesta:</p>
        <ul>
          <li><strong>Tutor:</strong> messaggi dell’apprendente e contesto della conversazione.</li>
          <li><strong>Reviewer:</strong> risposte dell’apprendente, esercizio e rubrica di valutazione.</li>
          <li><strong>Generatori:</strong> obiettivi, estratti del repository e/o codice, secondo il generatore e il lavoro richiesto.</li>
          <li><strong>Solver:</strong> risposta, problema e codice pertinente.</li>
          <li><strong>Riassunto di continuità:</strong> testo delle sessioni precedenti necessario a creare il riassunto.</li>
        </ul>
        <p>Con ChatGPT, le richieste usano l’account OpenAI che colleghi qui e sono soggette ai termini, al piano, ai limiti e alle impostazioni di quell’account. Non possiamo garantire da questa pagina come un provider conservi, esamini o usi i dati (incluso per l’addestramento): dipende dal provider, dal modello e dall’endpoint, dall’account e dalle impostazioni e condizioni in vigore. I dati effettivamente inviati dipendono dalla richiesta e dal ruolo configurato; Mentat non passa automaticamente a un altro provider se quello scelto non è disponibile.</p>
        {providerDisclosures === null ? (
          <p role="alert">Le informazioni attuali dei provider non sono disponibili. Le risposte aperte restano bloccate finché non puoi leggere e confermare l’informativa.</p>
        ) : providerDisclosures.length === 0 ? (
          <p>Nessun modello configurato: non è ancora previsto l’invio a un provider.</p>
        ) : (
          <ul>
            {providerDisclosures.map((disclosure) => (
              <li key={disclosure.role}>
                <strong>{providerRoleLabels[disclosure.role]}</strong> — {disclosure.provider} / {disclosure.api}, modello {disclosure.model}; compatibilità {disclosure.verificationStatus}.
                <p>Categorie previste: {roleDataCategories[disclosure.role]}.</p>
                <p>Condizioni: {disclosure.provider === 'openai-compatible'
                  ? disclosure.conditionsSummary ?? 'non dichiarate o non note per questo endpoint personalizzato.'
                  : `si applicano le condizioni del provider ${disclosure.provider}, del modello e dell’account configurato.`}</p>
                {disclosure.acknowledgedAt
                  ? <p>Informativa di questa configurazione presa visione il {formatDate(disclosure.acknowledgedAt)}.</p>
                  : <button type="button" disabled={busy} onClick={() => void acknowledgeProviderDisclosure(disclosure)}>Ho letto l’informativa per {providerRoleLabels[disclosure.role]}</button>}
              </li>
            ))}
          </ul>
        )}
        <p>Claude non si collega tramite questo flusso OAuth: l’accesso a Claude è solo tramite chiave API. Questo avviso è informativo, non è una scelta o un consenso alla telemetria.</p>
        <p>La presa visione è legata a provider, ruolo e condizioni correnti; un cambiamento richiede una nuova lettura prima dell’invio. Non registra né modifica preferenze o consenso alla telemetria.</p>
      </section>
      {!session.passwordChangeRequired && <ReturnPlanSettings client={client} />}
      {!session.passwordChangeRequired && <ReminderSettings client={client} />}
      {!session.passwordChangeRequired && <DataExportSettings client={client} />}
      {!session.passwordChangeRequired && <AccountDeletionSettings client={client} />}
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
          <section aria-label="Connessione ChatGPT">
            <h3>Account ChatGPT</h3>
            <p>Questa connessione è disponibile per installazioni self-hosted e usa solo l’accesso ufficiale “Sign in with ChatGPT”. Usa il tuo account ChatGPT; non inserire né condividere qui token di accesso o di rinnovo.</p>
            {chatGptConnected && <p>Un account OpenAI è già collegato. Puoi scollegarlo dall’elenco delle credenziali qui sotto.</p>}
            <p>Ultimo esito del provider: {providerStateLabels[providerStatus?.state ?? 'unknown']}{providerStatus?.observedAt ? ` (rilevato il ${formatDate(providerStatus.observedAt)})` : ''}</p>
            {providerStatus?.retryAt && <p>Il provider ha indicato un nuovo tentativo non prima di {formatDate(providerStatus.retryAt)}.</p>}
            {chatGptLoginStatus === 'failed' && <p role="alert">La procedura di connessione non è riuscita. Puoi avviarne una nuova.</p>}
            {chatGptLoginStatus === 'pending' && (
              <>
                <p role="status">Accesso ChatGPT in attesa di autorizzazione.</p>
                {chatGptAuthorizationUrl && (
                  <p>
                    <a href={chatGptAuthorizationUrl} target="_blank" rel="noreferrer">Apri ChatGPT per autorizzare</a>
                  </p>
                )}
                <p>Dopo l’autorizzazione, copia l’URL di reindirizzamento completo dalla barra degli indirizzi e inseriscilo qui.</p>
                <form onSubmit={submitChatGPTOAuthCallback}>
                  <label htmlFor="chatgpt-callback-url">URL di reindirizzamento ChatGPT</label>
                  <input
                    id="chatgpt-callback-url"
                    type="text"
                    inputMode="url"
                    autoComplete="url"
                    value={chatGptCallbackUrl}
                    onChange={(event) => setChatGptCallbackUrl(event.target.value)}
                    required
                    disabled={busy}
                  />
                  <button type="submit" disabled={busy}>Invia URL di reindirizzamento</button>
                </form>
                <button type="button" disabled={busy} onClick={() => void cancelChatGPTOAuth()}>Annulla connessione</button>
              </>
            )}
            {chatGptLoginStatus !== 'pending' && !chatGptConnected && (
              <button type="button" disabled={busy} onClick={() => void startChatGPTOAuth()}>Collega ChatGPT</button>
            )}
            {personalCredentials.length === 0 ? <p>Nessuna credenziale OAuth personale collegata.</p> : (
              <ul>
                {personalCredentials.map((credential) => (
                  <li key={credential.credentialId}>
                    {credential.provider} — collegato il {formatDate(credential.linkedAt)}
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
