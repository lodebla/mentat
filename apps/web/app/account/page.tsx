'use client';

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';
import type { AccountSecurity, AccountSecurityEvent, CredentialMetadata, PersonalProviderStatus, ProviderDisclosure, ProviderRole, Session, TelemetryPreferences } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { ReminderSettings } from '../reminder-settings';
import { ReturnPlanSettings } from '../return-plan';
import { DataExportSettings } from '../data-export';
import { AccountDeletionSettings } from '../account-deletion';
import { Badge, Callout, Card, Disclosure, EmptyState, Field, PageHeader, TabPanel, Tabs, type TabItem, type Tone } from '../ui';
import { Icon } from '../icons';
import { ConfirmPasswordField, Feedback, NewPasswordField, failed, ok, type Notice } from '../settings-kit';
import { savedTelemetryChoices, telemetryLevelStates } from '../telemetry-settings';

interface SourceOption {
  readonly sourceId: string;
  readonly label: string;
  readonly origin: string | null;
}

/** The HTTPS origin a token is bound to, from the repository URL; null when the URL is not HTTPS. */
function httpsOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' ? parsed.origin : null;
  } catch {
    return null;
  }
}

/** The learner's projects that read a repository, as a choice that fills the source ID (and the origin when HTTPS). */
function RepositorySourcePicker({ client, value, disabled, onPick }: {
  client: MentatClient;
  value: string;
  disabled: boolean;
  onPick: (sourceId: string, origin: string | null) => void;
}) {
  const [sources, setSources] = useState<readonly SourceOption[] | null>(null);
  useEffect(() => {
    let active = true;
    void client.listProjects().then(async (projects) => {
      const snapshots = await Promise.all(projects.map((project) => client.getProject(project.projectId).catch(() => null)));
      if (!active) return;
      setSources(snapshots.flatMap((snapshot) => snapshot?.repositorySource ? [{
        sourceId: snapshot.repositorySource.sourceId,
        label: `${snapshot.topic} — ${snapshot.repositorySource.url}`,
        origin: httpsOrigin(snapshot.repositorySource.url),
      }] : []));
    }).catch(() => { if (active) setSources([]); });
    return () => { active = false; };
  }, [client]);
  if (sources === null) return <div className="skeleton git-source-skeleton" aria-hidden="true" />;
  if (sources.length === 0) return <p className="field-hint">Nessun tuo progetto legge un repository: incolla l’ID della fonte qui sotto.</p>;
  const selected = sources.some((source) => source.sourceId === value) ? value : '';
  return (
    <Field id="git-source-pick" label="Progetto con repository">
      <select id="git-source-pick" value={selected} disabled={disabled} onChange={(event) => {
        const source = sources.find((option) => option.sourceId === event.target.value);
        if (source) onPick(source.sourceId, source.origin);
      }}>
        <option value="" disabled>Scegli un progetto…</option>
        {sources.map((source) => <option key={source.sourceId} value={source.sourceId}>{source.label}</option>)}
      </select>
    </Field>
  );
}

/** The three telemetry levels as they stand for this account, with the same state words as /telemetry. */
function TelemetrySummary({ client }: { client: MentatClient }) {
  const [preferences, setPreferences] = useState<TelemetryPreferences | null | undefined>(undefined);
  useEffect(() => {
    let active = true;
    void client.getTelemetryPreferences().then((value) => { if (active) setPreferences(value); }).catch(() => { if (active) setPreferences(null); });
    return () => { active = false; };
  }, [client]);
  if (preferences === undefined) return <div className="skeleton telemetry-summary-skeleton" aria-hidden="true" />;
  if (preferences === null) return <p role="alert">Le preferenze telemetriche non sono disponibili.</p>;
  const states = telemetryLevelStates(preferences, savedTelemetryChoices(preferences));
  const levels = [
    { key: 'diagnostics', name: 'Diagnostica', icon: 'pulse', state: states.diagnostics },
    { key: 'quality', name: 'Qualità', icon: 'chart', state: states.quality },
    { key: 'content', name: 'Contenuti', icon: 'chat', state: states.content },
  ] as const;
  return (
    <ul className="list-rows settings-compact-rows telemetry-summary">
      {levels.map(({ key, name, icon, state }) => (
        <li key={key}>
          <span className="settings-row-icon"><Icon name={icon} /></span>
          <span className="row-main"><span className="row-title">{name}</span></span>
          <Badge tone={state.tone} dot={state.tone === 'success'}>{state.label}</Badge>
        </li>
      ))}
    </ul>
  );
}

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

const providerStateTone: Record<PersonalProviderStatus['state'], Tone> = {
  not_connected: 'neutral',
  unknown: 'neutral',
  available: 'success',
  provider_busy: 'warning',
  quota_exhausted: 'warning',
  reconnect_required: 'warning',
  key_missing: 'danger',
  key_unreadable: 'danger',
  key_wrong: 'danger',
  key_check_missing: 'danger',
  secret_corrupt: 'danger',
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

type TabId = 'profilo' | 'provider' | 'git' | 'promemoria' | 'privacy' | 'dati';
const TAB_IDS: readonly TabId[] = ['profilo', 'provider', 'git', 'promemoria', 'privacy', 'dati'];
function isTab(value: string): value is TabId {
  return (TAB_IDS as readonly string[]).includes(value);
}

/** Where the last action's outcome is shown: next to the control that started it. */
type Scope = 'password' | 'sessions' | 'provider' | 'chatgpt' | 'git';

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
  const [confirmPassword, setConfirmPassword] = useState('');
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false);
  const [notice, setNotice] = useState<(Notice & { readonly scope: Scope }) | null>(null);
  const [loadError, setLoadError] = useState('');
  const [loading, setLoading] = useState(true);
  /** The action in flight: every control waits, the one that started it shows a spinner. */
  const [pending, setPending] = useState<string | null>(null);
  const busy = pending !== null;
  const [tab, setTab] = useState<TabId>('profilo');

  useEffect(() => {
    const read = () => {
      const id = window.location.hash.slice(1);
      if (isTab(id)) setTab(id);
    };
    read();
    window.addEventListener('hashchange', read);
    return () => window.removeEventListener('hashchange', read);
  }, []);

  function selectTab(id: string) {
    if (!isTab(id)) return;
    setTab(id);
    window.history.replaceState(null, '', `#${id}`);
  }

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
      if (active) setLoadError('Accedi per controllare gli accessi e la sicurezza del tuo account.');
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
          let connection: Notice = ok('ChatGPT collegato.');
          let credentials: readonly CredentialMetadata[] | null = null;
          try {
            credentials = await client.getPersonalCredentials();
          } catch (error) {
            connection = failed(error instanceof MentatApiError
              ? `ChatGPT collegato, ma non è stato possibile aggiornare l’elenco delle credenziali: ${error.message}`
              : 'ChatGPT collegato, ma non è stato possibile aggiornare l’elenco delle credenziali.');
          }
          if (!active) return;
          if (credentials) setPersonalCredentials(credentials);
          setChatGptLoginStatus('connected');
          setChatGptAuthorizationUrl(null);
          setNotice({ scope: 'chatgpt', ...connection });
          return;
        }

        setChatGptLoginStatus('failed');
        setChatGptAuthorizationUrl(null);
        setNotice({ scope: 'chatgpt', ...failed('La connessione ChatGPT non è riuscita. Avvia una nuova procedura per riprovare.') });
      } catch (error) {
        if (!active) return;
        setNotice({ scope: 'chatgpt', ...failed(error instanceof MentatApiError ? error.message : 'Impossibile controllare lo stato della connessione ChatGPT.') });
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

  /** Runs one action: the outcome lands next to its control, a confirmation as status, a refusal as alert. `null` reports nothing. */
  async function act(key: string, scope: Scope, work: () => Promise<string | null>, fallback: string) {
    setPending(key);
    setNotice((current) => (current?.scope === scope ? null : current));
    try {
      const text = await work();
      if (text !== null) setNotice({ scope, ...ok(text) });
    } catch (error) {
      setNotice({ scope, ...failed(error instanceof MentatApiError ? error.message : fallback) });
    } finally {
      setPending(null);
    }
  }

  function feedback(scope: Scope) {
    return <Feedback notice={notice?.scope === scope ? notice : null} />;
  }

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

  function acknowledgeProviderDisclosure(disclosure: ProviderDisclosure) {
    return act(`ack:${disclosure.role}`, 'provider', async () => {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      await refreshProviderDisclosures();
      return `Informativa per ${providerRoleLabels[disclosure.role]} presa visione. Non è una scelta di consenso alla telemetria.`;
    }, 'Impossibile salvare la presa visione dell’informativa provider.');
  }

  function changePassword(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    return act('password', 'password', async () => {
      const result = await client.changePassword({ currentPassword, newPassword });
      setSession((current) => current ? { ...current, passwordChangeRequired: false } : current);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      await Promise.all([refreshSecurity(), refreshCredentials(), refreshProviderDisclosures()]);
      return result.message;
    }, 'Impossibile aggiornare la password.');
  }

  function revokeSession(sessionId?: string, current = false) {
    return act(sessionId ? `revoke:${sessionId}` : 'revoke-all', 'sessions', async () => {
      const result = sessionId
        ? await client.revokeSession(sessionId)
        : await client.revokeAllSessions();
      if (!sessionId || current) {
        window.location.assign('/login');
        return null;
      }
      await refreshSecurity();
      return result.message;
    }, 'Impossibile chiudere gli accessi.');
  }

  function startChatGPTOAuth() {
    return act('chatgpt-start', 'chatgpt', async () => {
      const login = await client.beginChatGPTOAuthLogin();
      setChatGptLoginId(login.loginId);
      setChatGptAuthorizationUrl(login.authorizationUrl);
      setChatGptCallbackUrl('');
      setChatGptLoginStatus('pending');
      return null;
    }, 'Impossibile avviare la connessione ChatGPT.');
  }

  function submitChatGPTOAuthCallback(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!chatGptLoginId) return;
    return act('chatgpt-callback', 'chatgpt', async () => {
      const result = await client.submitChatGPTOAuthCallback(chatGptLoginId, chatGptCallbackUrl);
      setChatGptCallbackUrl('');
      return result.message;
    }, 'Impossibile completare la connessione ChatGPT.');
  }

  function cancelChatGPTOAuth() {
    if (!chatGptLoginId) return;
    return act('chatgpt-cancel', 'chatgpt', async () => {
      const result = await client.cancelChatGPTOAuthLogin(chatGptLoginId);
      setChatGptLoginId(null);
      setChatGptAuthorizationUrl(null);
      setChatGptCallbackUrl('');
      setChatGptLoginStatus(null);
      return result.message;
    }, 'Impossibile annullare la connessione ChatGPT.');
  }

  function disconnectPersonalCredential(credentialId: string) {
    return act(`oauth:${credentialId}`, 'chatgpt', async () => {
      const result = await client.disconnectPersonalCredential(credentialId);
      await refreshCredentials();
      return result.message;
    }, 'Impossibile scollegare l’OAuth.');
  }

  function saveGitCredential(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    return act('git-save', 'git', async () => {
      await client.saveGitCredential({ sourceId: gitSourceId, origin: gitOrigin, token: gitToken });
      setGitToken('');
      await refreshCredentials();
      return 'Token Git collegato alla fonte e all’origine HTTPS indicata. Il valore non viene mostrato di nuovo.';
    }, 'Impossibile collegare il token Git.');
  }

  function disconnectGitCredential(sourceId: string) {
    return act(`git-remove:${sourceId}`, 'git', async () => {
      const result = await client.disconnectGitCredential(sourceId);
      await refreshCredentials();
      return result.message;
    }, 'Impossibile scollegare il token Git.');
  }

  const header = (description?: ReactNode) => (
    <PageHeader title="Account e accessi" icon="person" description={description} />
  );

  if (loading) {
    return (
      <main className="account-page">
        {header('Profilo, sicurezza, provider, promemoria e dati del tuo account.')}
        <p role="status" className="visually-hidden">Caricamento delle impostazioni…</p>
        <div className="settings-layout" aria-hidden="true">
          <div className="settings-skeleton-nav">{TAB_IDS.map((id) => <span key={id} className="skeleton" />)}</div>
          <div className="settings-skeleton-panel"><span className="skeleton" /><span className="skeleton" /><span className="skeleton" /></div>
        </div>
      </main>
    );
  }
  if (!session || !security) {
    return (
      <main className="account-page">
        {header()}
        <EmptyState icon="lock" title="Accesso richiesto" action={<a className="settings-cta" href="/login">Accedi</a>}>
          <p role="status">{loadError}</p>
        </EmptyState>
      </main>
    );
  }

  const restricted = session.passwordChangeRequired;
  const unread = providerDisclosures?.filter((disclosure) => !disclosure.acknowledgedAt).length ?? 0;
  const tabs: TabItem[] = restricted
    ? [{ id: 'profilo', label: 'Profilo e sicurezza', icon: 'person' }]
    : [
      { id: 'profilo', label: 'Profilo e sicurezza', icon: 'person' },
      { id: 'provider', label: 'Modelli e provider', icon: 'cpu', badge: unread > 0 ? unread : undefined },
      { id: 'git', label: 'Token Git', icon: 'key', badge: gitCredentials.length > 0 ? gitCredentials.length : undefined },
      { id: 'promemoria', label: 'Promemoria e piano', icon: 'bell' },
      { id: 'privacy', label: 'Privacy e telemetria', icon: 'shield' },
      { id: 'dati', label: 'I tuoi dati', icon: 'download' },
    ];
  const current: TabId = restricted ? 'profilo' : tab;

  const profile = (
    <>
      <Card title="Cambia password" description="La modifica chiude tutti gli altri accessi; questo browser resta collegato.">
        <form className="settings-form" onSubmit={(event) => void changePassword(event)}>
          <Field id="current-password" label="Password attuale">
            <input
              id="current-password"
              name="currentPassword"
              type="password"
              value={currentPassword}
              onChange={(event) => setCurrentPassword(event.target.value)}
              required
              autoComplete="current-password"
            />
          </Field>
          <div className="field-row">
            <NewPasswordField id="new-password" name="newPassword" label="Nuova password (almeno 12 caratteri)" value={newPassword} onChange={setNewPassword} />
            <ConfirmPasswordField id="new-password-confirm" label="Ripeti la nuova password" password={newPassword} value={confirmPassword} onChange={setConfirmPassword} />
          </div>
          <div className="actions">
            <button type="submit" disabled={busy} aria-busy={pending === 'password'}>Aggiorna password</button>
          </div>
          {feedback('password')}
        </form>
      </Card>

      <Card
        title="Accessi attivi"
        description="I browser collegati al tuo account. Chiudi quelli che non riconosci."
        actions={!confirmRevokeAll && (
          <button type="button" className="danger small" disabled={busy} aria-busy={pending === 'revoke-all'} onClick={() => setConfirmRevokeAll(true)}>
            Revoca tutti gli accessi
          </button>
        )}
      >
        {confirmRevokeAll && (
          <div role="dialog" aria-modal="false" aria-labelledby="revoke-all-title" className="settings-confirm">
            <p id="revoke-all-title"><strong>Chiudere tutti gli accessi?</strong> Comprende questo browser: dovrai accedere di nuovo.</p>
            <div className="button-row">
              <button type="button" className="danger solid" disabled={busy} aria-busy={pending === 'revoke-all'} onClick={() => void revokeSession()}>Chiudi tutti gli accessi</button>
              <button type="button" className="ghost" disabled={busy} onClick={() => setConfirmRevokeAll(false)}>Annulla</button>
            </div>
          </div>
        )}
        {security.sessions.length === 0 ? <p className="muted">Nessun accesso attivo.</p> : (
          <ul className="list-rows">
            {security.sessions.map((access) => (
              <li key={access.sessionId}>
                <span className="settings-row-icon"><Icon name="monitor" /></span>
                <div className="row-main">
                  <span className="row-title">{access.browser} su {access.device}</span>
                  <span className="row-meta">Ultimo utilizzo: {formatDate(access.lastUsedAt)} · Avviato: {formatDate(access.issuedAt)}</span>
                </div>
                {access.current && <Badge tone="success" dot>Questo accesso</Badge>}
                <div className="row-actions">
                  <button
                    type="button"
                    className="small"
                    disabled={busy}
                    aria-busy={pending === `revoke:${access.sessionId}`}
                    onClick={() => void revokeSession(access.sessionId, access.current)}
                  >
                    Revoca questo accesso
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {feedback('sessions')}
      </Card>

      <Card title="Attività di sicurezza" description="Le ultime modifiche a password e accessi.">
        {security.events.length === 0 ? <p className="muted">Nessuna modifica di sicurezza registrata.</p> : (
          <ul className="list-rows settings-compact-rows">
            {security.events.map((entry) => (
              <li key={entry.eventId}>
                <span className="settings-row-icon"><Icon name="shield" /></span>
                <span className="row-main"><span className="row-title">{eventLabels[entry.eventType]}</span></span>
                <time className="row-meta" dateTime={entry.occurredAt}>{formatDate(entry.occurredAt)}</time>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );

  const providers = (
    <>
      <Card
        title="Informazioni sui dati condivisi con i provider"
        label="Informazioni sui dati dei provider"
        description="Ogni ruolo invia al suo provider solo i dati necessari alla richiesta. Leggi l’informativa di ogni ruolo prima di usarlo."
      >
        {providerDisclosures === null ? (
          <p role="alert">Le informazioni attuali dei provider non sono disponibili. Le risposte aperte restano bloccate finché non puoi leggere e confermare l’informativa.</p>
        ) : providerDisclosures.length === 0 ? (
          <EmptyState icon="cpu" title="Nessun modello configurato">
            <p>Nessun modello configurato: non è ancora previsto l’invio a un provider.</p>
          </EmptyState>
        ) : (
          <ul className="list-rows provider-roles">
            {providerDisclosures.map((disclosure) => {
              const role = providerRoleLabels[disclosure.role];
              return (
                <li key={disclosure.role}>
                  <div className="row-main">
                    <span className="row-title">
                      {role}
                      {disclosure.acknowledgedAt
                        ? <Badge tone="success" title={`Presa visione il ${formatDate(disclosure.acknowledgedAt)}`}>Letta</Badge>
                        : <Badge tone="warning" dot>Da leggere</Badge>}
                    </span>
                    <span className="row-meta provider-model">{disclosure.provider} / {disclosure.api} · modello <code>{disclosure.model}</code> · compatibilità {disclosure.verificationStatus}</span>
                    <span className="row-meta">Categorie previste: {roleDataCategories[disclosure.role]}.</span>
                    <span className="row-meta">Condizioni: {disclosure.provider === 'openai-compatible'
                      ? disclosure.conditionsSummary ?? 'non dichiarate o non note per questo endpoint personalizzato.'
                      : `si applicano le condizioni del provider ${disclosure.provider}, del modello e dell’account configurato.`}</span>
                  </div>
                  <div className="row-actions">
                    {disclosure.acknowledgedAt
                      ? <span className="row-meta">Letta il {formatDate(disclosure.acknowledgedAt)}</span>
                      : (
                        <button type="button" className="small" disabled={busy} aria-busy={pending === `ack:${disclosure.role}`} onClick={() => void acknowledgeProviderDisclosure(disclosure)}>
                          Ho letto l’informativa per {role}
                        </button>
                      )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {feedback('provider')}
        <Disclosure summary="Cosa può ricevere ogni provider e a quali condizioni">
          <p>Prima di usare un modello, considera che Mentat può inviare al provider selezionato i dati necessari al ruolo e alla richiesta:</p>
          <ul>
            <li><strong>Tutor:</strong> messaggi dell’apprendente e contesto della conversazione.</li>
            <li><strong>Reviewer:</strong> risposte dell’apprendente, esercizio e rubrica di valutazione.</li>
            <li><strong>Generatori:</strong> obiettivi, estratti del repository e/o codice, secondo il generatore e il lavoro richiesto.</li>
            <li><strong>Solver:</strong> risposta, problema e codice pertinente.</li>
            <li><strong>Riassunto di continuità:</strong> testo delle sessioni precedenti necessario a creare il riassunto.</li>
          </ul>
          <p>Con ChatGPT, le richieste usano l’account OpenAI che colleghi qui e sono soggette ai termini, al piano, ai limiti e alle impostazioni di quell’account. Se non ne colleghi uno e l’amministratore estende i provider agli altri account, le richieste usano l’account OpenAI dell’amministratore, alle condizioni di quell’account. Non possiamo garantire da questa pagina come un provider conservi, esamini o usi i dati (incluso per l’addestramento): dipende dal provider, dal modello e dall’endpoint, dall’account e dalle impostazioni e condizioni in vigore. I dati effettivamente inviati dipendono dalla richiesta e dal ruolo configurato; Mentat non passa automaticamente a un altro provider se quello scelto non è disponibile.</p>
          <p>Claude non si collega tramite questo flusso OAuth: l’accesso a Claude è solo tramite chiave API. Questo avviso è informativo, non è una scelta o un consenso alla telemetria.</p>
          <p>La presa visione è legata a provider, ruolo e condizioni correnti; un cambiamento richiede una nuova lettura prima dell’invio. Non registra né modifica preferenze o consenso alla telemetria.</p>
        </Disclosure>
      </Card>

      <Card
        title="Account ChatGPT"
        label="Connessione ChatGPT"
        description="Accesso ufficiale «Sign in with ChatGPT», per installazioni self-hosted."
        actions={chatGptConnected
          ? <Badge tone="success" dot>Collegato</Badge>
          : chatGptLoginStatus === 'pending'
            ? <Badge tone="warning" dot>In attesa di autorizzazione</Badge>
            : providerStatus?.sharedByAdministrator
              ? <Badge tone="info" dot>Dell’amministratore</Badge>
              : <Badge>Non collegato</Badge>}
      >
        <dl className="kv">
          <dt>Ultimo esito</dt>
          <dd>
            <span className="provider-state" data-tone={providerStateTone[providerStatus?.state ?? 'unknown']}>{providerStateLabels[providerStatus?.state ?? 'unknown']}</span>
            {providerStatus?.observedAt && <span className="muted"> Rilevato il {formatDate(providerStatus.observedAt)}.</span>}
          </dd>
          {providerStatus?.retryAt && (
            <>
              <dt>Nuovo tentativo</dt>
              <dd>Non prima di {formatDate(providerStatus.retryAt)}</dd>
            </>
          )}
        </dl>
        {providerStatus?.sharedByAdministrator && (
          <p className="settings-gap" data-testid="chatgpt-shared">Non hai collegato un tuo account ChatGPT: le tue richieste usano quello dell’amministratore dell’istanza. Se colleghi il tuo, useranno il tuo.</p>
        )}
        {chatGptLoginStatus === 'failed' && <p role="alert">La procedura di connessione non è riuscita. Puoi avviarne una nuova.</p>}
        {chatGptLoginStatus === 'pending' && (
          <div className="chatgpt-steps">
            <p role="status">Accesso ChatGPT in attesa di autorizzazione.</p>
            <ol>
              <li>
                {chatGptAuthorizationUrl
                  ? <a href={chatGptAuthorizationUrl} target="_blank" rel="noreferrer">Apri ChatGPT per autorizzare<Icon name="external" /></a>
                  : 'Autorizza la connessione nella pagina di ChatGPT.'}
              </li>
              <li>Dopo l’autorizzazione, copia l’URL di reindirizzamento completo dalla barra degli indirizzi e inseriscilo qui.</li>
            </ol>
            <form className="settings-form" onSubmit={(event) => void submitChatGPTOAuthCallback(event)}>
              <Field id="chatgpt-callback-url" label="URL di reindirizzamento ChatGPT">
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
              </Field>
              <div className="actions">
                <button type="submit" disabled={busy} aria-busy={pending === 'chatgpt-callback'}>Invia URL di reindirizzamento</button>
                <button type="button" className="ghost" disabled={busy} aria-busy={pending === 'chatgpt-cancel'} onClick={() => void cancelChatGPTOAuth()}>Annulla connessione</button>
              </div>
            </form>
          </div>
        )}
        {chatGptLoginStatus !== 'pending' && !chatGptConnected && (
          <div className="actions">
            <button type="button" className="primary" disabled={busy} aria-busy={pending === 'chatgpt-start'} onClick={() => void startChatGPTOAuth()}>Collega ChatGPT</button>
          </div>
        )}
        {personalCredentials.length === 0 ? <p className="muted settings-gap">Nessuna credenziale OAuth personale collegata.</p> : (
          <ul className="list-rows settings-gap">
            {personalCredentials.map((credential) => (
              <li key={credential.credentialId}>
                <span className="settings-row-icon"><Icon name="link" /></span>
                <div className="row-main">
                  <span className="row-title">{credential.provider}</span>
                  <span className="row-meta">Collegato il {formatDate(credential.linkedAt)}</span>
                </div>
                <div className="row-actions">
                  <button type="button" className="danger small" disabled={busy} aria-busy={pending === `oauth:${credential.credentialId}`}
                    onClick={() => void disconnectPersonalCredential(credential.credentialId)}>Scollega OAuth</button>
                </div>
              </li>
            ))}
          </ul>
        )}
        <p className="field-hint settings-gap">Usa il tuo account ChatGPT; non inserire né condividere qui token di accesso o di rinnovo.</p>
        {feedback('chatgpt')}
      </Card>
    </>
  );

  const git = (
    <Card
      title="Token Git per fonte"
      label="Token Git personali"
      description="Cifrato e legato all’ID della fonte e all’origine HTTPS esatta. Scollegarlo lo elimina subito; revocalo anche sul servizio Git."
    >
      {gitCredentials.length === 0 ? <p className="muted">Nessun token Git collegato.</p> : (
        <ul className="list-rows">
          {gitCredentials.map((credential) => (
            <li key={credential.credentialId}>
              <span className="settings-row-icon"><Icon name="key" /></span>
              <div className="row-main">
                <span className="row-title">Fonte <code>{credential.sourceId}</code></span>
                <span className="row-meta">{credential.origin} · ultime cifre: {credential.lastFour ?? 'non disponibili'} · collegato il {formatDate(credential.linkedAt)}</span>
              </div>
              <div className="row-actions">
                <button type="button" className="danger small" disabled={busy} aria-busy={pending === `git-remove:${credential.sourceId ?? ''}`}
                  onClick={() => void disconnectGitCredential(credential.sourceId ?? '')}>Scollega token Git</button>
              </div>
            </li>
          ))}
        </ul>
      )}
      <h3 className="settings-subheading">Collega un token</h3>
      <form className="settings-form" onSubmit={(event) => void saveGitCredential(event)}>
        <RepositorySourcePicker client={client} value={gitSourceId} disabled={busy} onPick={(sourceId, origin) => {
          setGitSourceId(sourceId);
          if (origin) setGitOrigin(origin);
        }} />
        <div className="field-row">
          <Field id="git-source-id" label="ID della fonte" hint="Si compila scegliendo il progetto; puoi anche incollarlo (formato 8-4-4-4-12).">
            <input id="git-source-id" value={gitSourceId} onChange={(event) => setGitSourceId(event.target.value)} required aria-describedby="git-source-id-hint"
              pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}" disabled={busy} spellCheck={false} className="git-source-id" />
          </Field>
          <Field id="git-origin" label="Origine HTTPS autorizzata">
            <input id="git-origin" type="url" value={gitOrigin} onChange={(event) => setGitOrigin(event.target.value)} required placeholder="https://git.example.test" disabled={busy} />
          </Field>
        </div>
        <Field id="git-token" label="Token Git in sola lettura" hint="Non viene più mostrato dopo il salvataggio.">
          <input id="git-token" type="password" autoComplete="new-password" value={gitToken} onChange={(event) => setGitToken(event.target.value)} required disabled={busy}
            aria-describedby="git-token-hint" />
        </Field>
        <div className="actions">
          <button type="submit" disabled={busy} aria-busy={pending === 'git-save'}>Collega token Git</button>
        </div>
      </form>
      {feedback('git')}
    </Card>
  );

  const privacy = (
    <>
      <Card title="Telemetria" description="Cosa può lasciare questa istanza dal tuo account, livello per livello."
        actions={<a className="settings-link" href="/telemetry">Gestisci le preferenze telemetriche<Icon name="chevronRight" /></a>}>
        <TelemetrySummary client={client} />
        <p className="field-hint settings-gap">La presa visione delle informative dei provider non è una scelta sulla telemetria.</p>
      </Card>
      <Card title="Copie inviate" description="Cosa è partito dal tuo account, cosa no, e le richieste di cancellazione."
        actions={<a className="settings-link" href="/telemetry/sent">Vedi i dati inviati<Icon name="chevronRight" /></a>} />
    </>
  );

  const panels: Record<TabId, ReactNode> = {
    profilo: profile,
    provider: providers,
    git,
    promemoria: <><ReturnPlanSettings client={client} /><ReminderSettings client={client} /></>,
    privacy,
    dati: <><DataExportSettings client={client} /><AccountDeletionSettings client={client} /></>,
  };

  return (
    <main className="account-page">
      {header(<>{session.email}{session.username ? <> · <span className="account-username">{session.username}</span></> : null}</>)}
      {restricted && (
        <Callout tone="danger" role="alert" title="Scegli una nuova password">
          <p>L’operatore ha reimpostato la password. Scegli una password personale prima di usare Mentat.</p>
        </Callout>
      )}
      <div className="settings-layout">
        <Tabs label="Sezioni dell’account" items={tabs} value={current} onChange={selectTab} idBase="account" orientation="vertical" />
        <TabPanel idBase="account" id={current}>{panels[current]}</TabPanel>
      </div>
    </main>
  );
}
