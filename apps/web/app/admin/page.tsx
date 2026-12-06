'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { ReminderDiagnosticsPanel } from '../reminder-settings';
import { OperationalStatusPanel } from '../operational-status';
import { OpeningPrerequisitesPanel } from '../opening-prerequisites';
import { ModelSettings } from './model-settings';
import { ProviderSharingSettings } from './provider-sharing';
import type {
  AdminAccount,
  CredentialMetadata,
  CredentialVaultStatus,
  ModelConfigurationRequest,
  PublicAuthConfiguration,
  Session,
} from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { Badge, Callout, Card, Disclosure, EmptyState, Field, PageHeader, TabPanel, Tabs, fieldHintIds, type TabItem } from '../ui';
import { Icon } from '../icons';
import { PROVIDER_LABELS, providerLabel } from '../provider-labels';
import { Segmented } from './segmented';

const ADMIN_TABS = ['panoramica', 'modelli', 'credenziali', 'account', 'diagnostica'] as const;
type AdminTab = typeof ADMIN_TABS[number];
/** Tabs that exist only on a self-hosted instance (models and accounts are managed there). */
const SELF_HOSTED_TABS: readonly AdminTab[] = ['modelli', 'account'];

const credentialLinkedFormatter = new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short' });

const keyStateLabels: Record<CredentialVaultStatus['keyState'], string> = {
  ready: 'disponibile',
  missing: 'file mancante',
  unreadable: 'file illeggibile',
  wrong: 'chiave errata',
  check_missing: 'valore di controllo mancante',
};

const PASSWORD_MIN = 12;
const BIRTH_YEAR_MIN = 1900;

export default function AdminPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [accounts, setAccounts] = useState<readonly AdminAccount[]>([]);
  const [instanceCredentials, setInstanceCredentials] = useState<readonly CredentialMetadata[]>([]);
  const [vaultStatus, setVaultStatus] = useState<CredentialVaultStatus | null>(null);
  const [tab, setTab] = useState<AdminTab>('panoramica');

  const [credentialKind, setCredentialKind] = useState<'provider_api_key' | 'provider_endpoint'>('provider_api_key');
  const [provider, setProvider] = useState<ModelConfigurationRequest['provider']>('openai');
  const [credentialValue, setCredentialValue] = useState('');
  const [credentialConditionsSummary, setCredentialConditionsSummary] = useState('');
  const [confirmingRemoval, setConfirmingRemoval] = useState<string | null>(null);
  const [confirmingDiscard, setConfirmingDiscard] = useState(false);
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [birthYear, setBirthYear] = useState('');
  const [isTest, setIsTest] = useState(false);
  const [message, setMessage] = useState('');
  const [credentialMessage, setCredentialMessage] = useState('');
  const [credentialListMessage, setCredentialListMessage] = useState('');
  const [vaultMessage, setVaultMessage] = useState('');
  const [accountMessage, setAccountMessage] = useState('');
  const [createMessage, setCreateMessage] = useState('');
  const [loading, setLoading] = useState(true);
  /** The action in flight: every control waits, and the one that started it shows the spinner. */
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const busy = busyAction !== null;

  useEffect(() => {
    let active = true;
    void client.getSession().then(async (current) => {
      if (!active) return;
      setSession(current);
      if (!current.isAdmin) {
        setMessage('L’accesso amministrativo è richiesto.');
        return;
      }
      const [authConfig, credentialList, secretStatus] = await Promise.all([
        client.getAuthConfiguration(),
        client.getInstanceCredentials(),
        client.getCredentialVaultStatus(),
      ]);
      if (!active) return;
      setConfiguration(authConfig);
      setInstanceCredentials(credentialList);
      setVaultStatus(secretStatus);
      if (authConfig.deploymentMode === 'self-hosted') setAccounts(await client.listAccounts());
    }).catch(() => {
      if (active) setMessage('Accedi con un account amministratore per gestire questa istanza.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [client]);

  // The selected tab lives in the URL hash, so a reload or a link (#credenziali) opens the same section.
  useEffect(() => {
    function readHash() {
      const id = window.location.hash.slice(1);
      if ((ADMIN_TABS as readonly string[]).includes(id)) setTab(id as AdminTab);
    }
    readHash();
    window.addEventListener('hashchange', readHash);
    return () => window.removeEventListener('hashchange', readHash);
  }, []);

  function selectTab(id: string) {
    setTab(id as AdminTab);
    window.history.replaceState(null, '', `#${id}`);
  }

  async function refreshCredentials() {
    const [credentialList, status] = await Promise.all([
      client.getInstanceCredentials(),
      client.getCredentialVaultStatus(),
    ]);
    setInstanceCredentials(credentialList);
    setVaultStatus(status);
  }

  async function reloadVaultStatus() {
    setBusyAction('vault-refresh');
    try {
      await refreshCredentials();
      setVaultMessage('Stato della chiave master aggiornato.');
    } catch (error) {
      setVaultMessage(error instanceof MentatApiError ? error.message : 'Impossibile aggiornare lo stato della chiave master.');
    } finally {
      setBusyAction(null);
    }
  }

  async function saveInstanceCredential(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusyAction('credential-save');
    setCredentialMessage('Cifratura e salvataggio della credenziale…');
    try {
      await client.saveInstanceCredential({
        kind: credentialKind,
        provider,
        value: credentialValue,
        ...(credentialKind === 'provider_endpoint' ? { conditionsSummary: credentialConditionsSummary.trim() || null } : {}),
      });
      setCredentialValue('');
      setCredentialConditionsSummary('');
      await refreshCredentials();
      setCredentialMessage('Credenziale d’istanza aggiornata. Il valore non viene mostrato di nuovo.');
    } catch (error) {
      setCredentialMessage(error instanceof MentatApiError ? error.message : 'Impossibile salvare la credenziale.');
    } finally {
      setBusyAction(null);
    }
  }

  async function removeInstanceCredential(credentialId: string) {
    setBusyAction(`credential-remove-${credentialId}`);
    try {
      const result = await client.removeInstanceCredential(credentialId);
      await refreshCredentials();
      setConfirmingRemoval(null);
      setCredentialListMessage(result.message);
    } catch (error) {
      setCredentialListMessage(error instanceof MentatApiError ? error.message : 'Impossibile scollegare la credenziale.');
    } finally {
      setBusyAction(null);
    }
  }

  async function rotateMasterKey() {
    setBusyAction('vault-rotate');
    try {
      setVaultStatus(await client.rotateCredentialKey());
      setVaultMessage('Rotazione avviata in background; la chiave precedente resta disponibile finché tutte le credenziali non sono ricifrate.');
    } catch (error) {
      setVaultMessage(error instanceof MentatApiError ? error.message : 'Impossibile avviare la rotazione.');
    } finally {
      setBusyAction(null);
    }
  }

  async function recoverMasterKey(action: 'reload' | 'discard') {
    setBusyAction(`vault-${action}`);
    try {
      setVaultStatus(await client.recoverCredentialKey(
        action === 'reload'
          ? { action: 'reload' }
          : { action: 'discard', confirmation: 'DISCARD_CREDENTIALS' },
      ));
      await refreshCredentials();
      setConfirmingDiscard(false);
      setVaultMessage(action === 'reload'
        ? 'File della chiave ricaricato; controlla lo stato della chiave.'
        : 'Credenziali scartate e nuova chiave generata. I dati pedagogici sono rimasti intatti.');
    } catch (error) {
      setVaultMessage(error instanceof MentatApiError ? error.message : 'Impossibile recuperare la chiave master.');
    } finally {
      setBusyAction(null);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusyAction('account-create');
    setCreateMessage('Creazione dell’account…');
    try {
      const created = await client.createAccount({
        email,
        ...(configuration?.usernameLoginEnabled && username ? { username } : {}),
        password,
        birthYear: Number(birthYear),
        isTest,
      });
      setAccounts((current) => [created, ...current]);
      setEmail('');
      setUsername('');
      setBirthYear('');
      setIsTest(false);
      setPassword('');
      setCreateMessage(configuration?.emailEnabled
        ? 'Account creato. La persona deve verificare l’email prima di accedere.'
        : 'Account creato. Email non verificata; l’accesso con password è disponibile senza SMTP.');
    } catch (error) {
      setCreateMessage(error instanceof MentatApiError ? error.message : 'Impossibile creare l’account.');
    } finally {
      setBusyAction(null);
    }
  }

  async function resendVerification(account: AdminAccount) {
    setBusyAction(`account-resend-${account.accountId}`);
    setAccountMessage('Invio del link di verifica…');
    try {
      const result = await client.requestEmailVerification({ email: account.email });
      setAccountMessage(result.message);
    } catch (error) {
      setAccountMessage(error instanceof MentatApiError ? error.message : 'Impossibile inviare il link di verifica.');
    } finally {
      setBusyAction(null);
    }
  }

  async function changeAccountStatus(account: AdminAccount, active: boolean) {
    setBusyAction(`account-status-${account.accountId}`);
    setAccountMessage(active ? 'Riattivazione dell’account…' : 'Disattivazione dell’account…');
    try {
      const updated = await client.updateAccount(account.accountId, { active });
      setAccounts((current) => current.map((entry) => entry.accountId === updated.accountId ? updated : entry));
      setAccountMessage(active
        ? 'Account riattivato. I dati e le scadenze restano invariati; gli accessi precedenti non tornano validi.'
        : 'Account disattivato. Accessi e nuovi lavori sono sospesi; i dati e le scadenze restano invariati.');
    } catch (error) {
      setAccountMessage(error instanceof MentatApiError ? error.message : 'Impossibile cambiare lo stato dell’account.');
    } finally {
      setBusyAction(null);
    }
  }

  async function changeTesterViewAccess(account: AdminAccount, enabled: boolean) {
    setBusyAction(`account-tester-${account.accountId}`);
    setAccountMessage(enabled ? 'Abilitazione della vista tester…' : 'Disabilitazione della vista tester…');
    try {
      const updated = await client.updateAccount(account.accountId, { testerViewEnabled: enabled });
      setAccounts((current) => current.map((entry) => entry.accountId === updated.accountId ? updated : entry));
      setAccountMessage(enabled
        ? 'Vista tester abilitata per il titolare; l’amministrazione non può consultarla.'
        : 'Vista tester disabilitata; il pannello è spento.');
    } catch (error) {
      setAccountMessage(error instanceof MentatApiError ? error.message : 'Impossibile cambiare l’abilitazione della vista tester.');
    } finally {
      setBusyAction(null);
    }
  }

  if (loading) {
    return (
      <main>
        <PageHeader icon="gear" title="Amministrazione" />
        <p role="status">Caricamento della configurazione…</p>
      </main>
    );
  }
  if (!session?.isAdmin) {
    return (
      <main>
        <PageHeader icon="gear" title="Amministrazione" />
        <p role="status">{message || 'Accedi con un account amministratore per gestire questa istanza.'}</p>
        <a href="/" data-testid="admin-home-link">Torna a Mentat</a>
      </main>
    );
  }

  const selfHosted = configuration?.deploymentMode === 'self-hosted';
  const vaultReady = vaultStatus?.keyState === 'ready';
  const tabs: readonly TabItem[] = ([
    { id: 'panoramica', label: 'Panoramica', icon: 'pulse', testId: 'admin-tab-panoramica' },
    { id: 'modelli', label: 'Modelli', icon: 'cpu', testId: 'admin-tab-modelli' },
    { id: 'credenziali', label: 'Credenziali', icon: 'key', testId: 'admin-tab-credenziali', badge: vaultStatus && !vaultReady ? '!' : instanceCredentials.length },
    { id: 'account', label: 'Account', icon: 'people', testId: 'admin-tab-account', badge: accounts.length },
    { id: 'diagnostica', label: 'Diagnostica', icon: 'server', testId: 'admin-tab-diagnostica' },
  ] satisfies TabItem[]).filter((item) => selfHosted || !SELF_HOSTED_TABS.includes(item.id as AdminTab));
  const selected = tabs.some((item) => item.id === tab) ? tab : 'panoramica';
  const birthYearMax = new Date().getUTCFullYear();
  const birthYearNumber = Number(birthYear);
  const birthYearError = birthYear && (!Number.isInteger(birthYearNumber) || birthYearNumber < BIRTH_YEAR_MIN || birthYearNumber > birthYearMax)
    ? `Inserisci un anno tra ${BIRTH_YEAR_MIN} e ${birthYearMax}.`
    : undefined;
  const passwordHint = password.length === 0
    ? `Almeno ${PASSWORD_MIN} caratteri; la persona la usa al primo accesso.`
    : password.length < PASSWORD_MIN ? `Ancora ${PASSWORD_MIN - password.length} caratteri.` : 'Lunghezza sufficiente.';
  const usernameHint = '3–32 caratteri: lettere, numeri, punto, trattino o trattino basso; inizia con una lettera o un numero.';
  const credentialFormDisabled = busy || !vaultReady;

  return (
    <main>
      <PageHeader
        icon="gear"
        title="Amministrazione dell’istanza"
        description={<>Accesso come {session.email}: configurazione e account dell’istanza, non i contenuti o i progressi dei learner.</>}
        actions={(
          <a href="/telemetry" className="admin-header-action" data-testid="admin-telemetry-link">
            <Icon name="shield" />Preferenze telemetriche dell’istanza
          </a>
        )}
      />
      <div className="settings-layout admin-layout">
        <Tabs label="Sezioni dell’amministrazione" items={tabs} value={selected} onChange={selectTab} idBase="admin" orientation="vertical" className="admin-tabs" />

        {selected === 'panoramica' && (
          <TabPanel idBase="admin" id="panoramica">
            <OperationalStatusPanel client={client} />
            {selfHosted && configuration && (
              <Card title="Configurazione" description="Come è installata questa istanza.">
                <ul className="list-rows admin-facts">
                  <li><span className="admin-fact-label">Modalità:</span> <Badge tone="neutral">self-hosted</Badge></li>
                  <li><span className="admin-fact-label">Servizi email:</span> <Badge tone={configuration.emailEnabled ? 'success' : 'warning'}>{configuration.emailEnabled ? 'configurati' : 'assenti'}</Badge></li>
                  <li><span className="admin-fact-label">Accesso con nome utente:</span> <Badge tone="neutral">{configuration.usernameLoginEnabled ? 'consentito' : 'non consentito'}</Badge></li>
                </ul>
                {!configuration.emailEnabled && <p className="admin-note">Senza SMTP le email restano non verificate e non sono disponibili invii. Password dimenticate: reimpostazione dall’host tramite CLI.</p>}
              </Card>
            )}
          </TabPanel>
        )}

        {selected === 'modelli' && (
          <TabPanel idBase="admin" id="modelli">
            <ModelSettings client={client} credentials={instanceCredentials} credentialsHref="#credenziali" />
            <ProviderSharingSettings client={client} />
          </TabPanel>
        )}

        {selected === 'credenziali' && (
          <TabPanel idBase="admin" id="credenziali">
            <Card
              title="Credenziali d’istanza"
              headingId="instance-credentials"
              description="Cifrate sul server: il browser vede solo tipo, provider, ultime quattro cifre e data di collegamento."
            >
              {instanceCredentials.length === 0 ? (
                <EmptyState icon="key" title="Nessuna credenziale d’istanza collegata.">
                  <p>Aggiungi qui sotto una chiave API o un endpoint: i ruoli dei modelli li usano per contattare il provider.</p>
                </EmptyState>
              ) : (
                <ul className="list-rows">
                  {instanceCredentials.map((credential) => {
                    const confirming = confirmingRemoval === credential.credentialId;
                    return (
                      <li key={credential.credentialId}>
                        <div className="row-main">
                          <span className="row-title admin-row-title">
                            {providerLabel(credential.provider)}
                            <Badge tone="neutral">{credential.kind === 'provider_endpoint' ? 'Endpoint' : 'Chiave API'}</Badge>
                          </span>
                          <span className="row-meta">
                            ultime cifre: {credential.lastFour ?? 'non disponibili'} · collegata il {credentialLinkedFormatter.format(new Date(credential.linkedAt))}
                          </span>
                          {credential.kind === 'provider_endpoint' && (
                            <span className="row-meta">Condizioni: {credential.conditionsSummary ?? 'non dichiarate / non note'}</span>
                          )}
                        </div>
                        <div className="row-actions">
                          {confirming ? (
                            <>
                              <span className="admin-confirm-text">Scollegare? Le configurazioni che la usano smettono di funzionare.</span>
                              <button
                                type="button"
                                className="small danger solid"
                                data-testid={`instance-credential-remove-confirm-${credential.credentialId}`}
                                disabled={busy}
                                aria-busy={busyAction === `credential-remove-${credential.credentialId}`}
                                onClick={() => void removeInstanceCredential(credential.credentialId)}
                              >
                                Scollega definitivamente
                              </button>
                              <button type="button" className="small ghost" data-testid={`instance-credential-remove-cancel-${credential.credentialId}`} disabled={busy} onClick={() => setConfirmingRemoval(null)}>Annulla</button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="small danger"
                              data-testid={`instance-credential-remove-${credential.credentialId}`}
                              disabled={busy}
                              onClick={() => setConfirmingRemoval(credential.credentialId)}
                            >
                              Scollega
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
              <p role="status" aria-live="polite">{credentialListMessage}</p>
            </Card>

            <Card title="Aggiungi una chiave o un endpoint" description="Il valore viene cifrato sul server e non viene più mostrato.">
              {vaultStatus && !vaultReady && (
                <Callout tone="warning">
                  <p>Il salvataggio è sospeso finché la chiave master non è disponibile: ripristinala nella sezione «Chiave master».</p>
                </Callout>
              )}
              <form onSubmit={saveInstanceCredential} className="admin-form">
                <div className="field-row">
                  <Segmented<'provider_api_key' | 'provider_endpoint'>
                    id="instance-credential-kind"
                    label="Tipo"
                    value={credentialKind}
                    options={[{ value: 'provider_api_key', label: 'Chiave API provider' }, { value: 'provider_endpoint', label: 'Endpoint provider' }]}
                    onChange={setCredentialKind}
                    disabled={credentialFormDisabled}
                  />
                  <Segmented<ModelConfigurationRequest['provider']>
                    id="instance-credential-provider"
                    label="Provider"
                    value={provider}
                    options={(Object.keys(PROVIDER_LABELS) as ModelConfigurationRequest['provider'][]).map((value) => ({ value, label: PROVIDER_LABELS[value] }))}
                    onChange={setProvider}
                    disabled={credentialFormDisabled}
                    hint="I ruoli dei modelli usano le credenziali dello stesso provider."
                  />
                </div>
                <Field id="instance-credential-value" label="Credenziale">
                  <input
                    id="instance-credential-value"
                    data-testid="instance-credential-value"
                    type="password"
                    autoComplete="new-password"
                    value={credentialValue}
                    onChange={(event) => setCredentialValue(event.target.value)}
                    required
                    disabled={credentialFormDisabled}
                  />
                </Field>
                {credentialKind === 'provider_endpoint' && (
                  <Field
                    id="instance-endpoint-conditions"
                    label="Condizioni dichiarate dal provider dell’endpoint"
                    hint="Mostrate prima dell’invio; lascia vuoto se sono ignote. Non inserire segreti."
                    count={credentialConditionsSummary.length}
                    max={2000}
                  >
                    <textarea
                      id="instance-endpoint-conditions"
                      data-testid="instance-endpoint-conditions"
                      value={credentialConditionsSummary}
                      onChange={(event) => setCredentialConditionsSummary(event.target.value)}
                      maxLength={2000}
                      placeholder="Lascia vuoto se non sono note o dichiarate."
                      disabled={credentialFormDisabled}
                      aria-describedby={fieldHintIds('instance-endpoint-conditions', { hint: true })}
                    />
                  </Field>
                )}
                <button
                  type="submit"
                  data-testid="instance-credential-save"
                  disabled={credentialFormDisabled}
                  aria-busy={busyAction === 'credential-save'}
                >
                  Salva credenziale cifrata
                </button>
                <p role="status" aria-live="polite">{credentialMessage}</p>
              </form>
            </Card>

            {vaultStatus && (
              <Card
                title="Chiave master"
                label="Stato della chiave master"
                description="Cifra tutte le credenziali d’istanza sul server."
                actions={<Badge tone={vaultReady ? 'success' : 'danger'} dot>{keyStateLabels[vaultStatus.keyState]}</Badge>}
              >
                <dl className="kv">
                  <dt>Credenziali cifrate</dt>
                  <dd>{vaultStatus.credentialCount}</dd>
                  <dt>Rotazione</dt>
                  <dd>{vaultStatus.rotationInProgress ? `in corso; ${vaultStatus.rotationPending} credenziali ancora da ricifrare` : 'nessuna in corso'}</dd>
                </dl>
                {!vaultReady && (
                  <Callout tone="danger" role="alert" title={`Chiave master: ${keyStateLabels[vaultStatus.keyState]}.`}>
                    <p>Ripristina il file della chiave master per mantenere le credenziali. In alternativa, puoi scartare esplicitamente solo le credenziali; i dati pedagogici restano.</p>
                  </Callout>
                )}
                <div className="button-row">
                  {vaultReady ? (
                    <button
                      type="button"
                      data-testid="admin-vault-rotate"
                      disabled={busy || vaultStatus.rotationInProgress}
                      aria-busy={busyAction === 'vault-rotate'}
                      onClick={() => void rotateMasterKey()}
                    >
                      {vaultStatus.rotationInProgress ? 'Rotazione in corso' : 'Ruota la chiave master'}
                    </button>
                  ) : (
                    <>
                      <button type="button" className="primary" data-testid="admin-vault-reload" disabled={busy} aria-busy={busyAction === 'vault-reload'} onClick={() => void recoverMasterKey('reload')}>Ricarica il file ripristinato</button>
                      {!confirmingDiscard && (
                        <button type="button" className="danger" data-testid="admin-vault-discard" disabled={busy} onClick={() => setConfirmingDiscard(true)}>Scarta le credenziali e genera una nuova chiave</button>
                      )}
                    </>
                  )}
                  <button type="button" className="ghost" data-testid="admin-vault-refresh" disabled={busy} aria-busy={busyAction === 'vault-refresh'} onClick={() => void reloadVaultStatus()}>Aggiorna stato</button>
                </div>
                {!vaultReady && confirmingDiscard && (
                  <div className="admin-inline-panel" role="group" aria-label="Conferma per scartare le credenziali">
                    <p>Scartare definitivamente tutte le credenziali cifrate e generarne una nuova? I dati pedagogici resteranno.</p>
                    <div className="button-row">
                      <button type="button" className="danger solid" data-testid="admin-vault-discard-confirm" disabled={busy} aria-busy={busyAction === 'vault-discard'} onClick={() => void recoverMasterKey('discard')}>Scarta definitivamente</button>
                      <button type="button" className="ghost" data-testid="admin-vault-discard-cancel" disabled={busy} onClick={() => setConfirmingDiscard(false)}>Annulla</button>
                    </div>
                  </div>
                )}
                <Disclosure summary="Come funziona la rotazione">
                  <p>La rotazione ricifra le credenziali in background con una chiave nuova; la chiave precedente resta disponibile finché tutte le credenziali non sono ricifrate.</p>
                </Disclosure>
                <p role="status" aria-live="polite">{vaultMessage}</p>
              </Card>
            )}
          </TabPanel>
        )}

        {selected === 'account' && configuration && (
          <TabPanel idBase="admin" id="account">
            <Card title="Account dell’istanza" description={`${accounts.length} account su questa istanza: accessi, prova e vista tester.`}>
              {accounts.length === 0 ? (
                <EmptyState icon="people" title="Nessun account.">
                  <p>Crea il primo account learner con il modulo qui sotto.</p>
                </EmptyState>
              ) : (
                <ul className="list-rows admin-accounts">
                  {accounts.map((account) => (
                    <li key={account.accountId}>
                      <div className="row-main">
                        <span className="row-title">{account.email}</span>
                        <span className="admin-badges">
                          {account.username && <span className="row-meta">{account.username}</span>}
                          <Badge tone={account.isAdmin ? 'accent' : 'neutral'}>{account.isAdmin ? 'amministratore e learner' : 'learner'}</Badge>
                          {account.isTest && <Badge tone="info">account di prova</Badge>}
                          <Badge tone={account.active ? 'success' : 'danger'} dot>{account.active ? 'account attivo' : 'account disattivato'}</Badge>
                          <Badge tone={account.emailVerified ? 'success' : 'warning'}>
                            {account.emailVerified ? 'email verificata' : configuration.emailEnabled ? 'email da verificare' : 'email non verificata'}
                          </Badge>
                        </span>
                      </div>
                      <div className="row-actions">
                        {!account.emailVerified && configuration.emailEnabled && (
                          <button
                            type="button"
                            className="small ghost"
                            data-testid={`account-resend-verification-${account.accountId}`}
                            disabled={busy}
                            aria-busy={busyAction === `account-resend-${account.accountId}`}
                            onClick={() => void resendVerification(account)}
                          >
                            Invia link di verifica
                          </button>
                        )}
                        <button
                          type="button"
                          className="small ghost"
                          data-testid={`account-tester-view-${account.accountId}`}
                          aria-label={`${account.testerViewEnabled ? 'Disabilita' : 'Abilita'} vista tester per ${account.email}`}
                          disabled={busy}
                          aria-busy={busyAction === `account-tester-${account.accountId}`}
                          onClick={() => void changeTesterViewAccess(account, !account.testerViewEnabled)}
                        >
                          {account.testerViewEnabled ? 'Disabilita vista tester' : 'Abilita vista tester'}
                        </button>
                        <button
                          type="button"
                          className={account.active ? 'small danger' : 'small'}
                          data-testid={`account-status-${account.accountId}`}
                          disabled={busy}
                          aria-busy={busyAction === `account-status-${account.accountId}`}
                          onClick={() => void changeAccountStatus(account, !account.active)}
                        >
                          {account.active ? 'Disattiva account' : 'Riattiva account'}
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
              <p role="status" aria-live="polite">{accountMessage}</p>
            </Card>

            <Card
              title="Crea un account learner"
              description={configuration.emailEnabled
                ? 'La persona riceve un link per verificare l’email prima di accedere.'
                : 'Senza SMTP l’email resta non verificata; l’accesso con password è subito disponibile.'}
            >
              <form method="post" onSubmit={submit} className="admin-form">
                <div className="field-row">
                  <Field id="account-email" label="Email">
                    <input id="account-email" data-testid="account-email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="email" />
                  </Field>
                  {configuration.usernameLoginEnabled && (
                    <Field id="account-username" label="Nome utente (opzionale)" hint={usernameHint}>
                      <input
                        id="account-username"
                        data-testid="account-username"
                        name="username"
                        value={username}
                        onChange={(event) => setUsername(event.target.value)}
                        autoComplete="username"
                        minLength={3}
                        maxLength={32}
                        pattern="[A-Za-z0-9][A-Za-z0-9_.-]{2,31}"
                        aria-describedby={fieldHintIds('account-username', { hint: usernameHint })}
                      />
                    </Field>
                  )}
                </div>
                <div className="field-row">
                  <Field id="account-password" label="Password iniziale (almeno 12 caratteri)" hint={passwordHint}>
                    <input
                      id="account-password"
                      data-testid="account-password"
                      name="password"
                      type="password"
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                      required
                      minLength={PASSWORD_MIN}
                      autoComplete="new-password"
                      aria-describedby={fieldHintIds('account-password', { hint: passwordHint })}
                    />
                  </Field>
                  <Field id="account-birth-year" label="Anno di nascita (raccogliamo solo l’anno)" error={birthYearError}>
                    <input
                      id="account-birth-year"
                      data-testid="account-birth-year"
                      name="birthYear"
                      type="number"
                      min={BIRTH_YEAR_MIN}
                      max={birthYearMax}
                      step={1}
                      value={birthYear}
                      onChange={(event) => setBirthYear(event.target.value)}
                      required
                      aria-invalid={birthYearError ? true : undefined}
                      aria-describedby={fieldHintIds('account-birth-year', { error: birthYearError })}
                    />
                  </Field>
                </div>
                <label htmlFor="account-test-flag" className="admin-switch-label">
                  <input
                    id="account-test-flag"
                    data-testid="account-test-flag"
                    name="isTest"
                    type="checkbox"
                    className="switch"
                    checked={isTest}
                    onChange={(event) => setIsTest(event.target.checked)}
                  />
                  Account di prova (fissato alla creazione, escluso da Qualità, Contenuti e metriche)
                </label>
                <button type="submit" data-testid="account-create" disabled={busy} aria-busy={busyAction === 'account-create'}>Crea account</button>
                <p role="status" aria-live="polite">{createMessage}</p>
              </form>
            </Card>
          </TabPanel>
        )}

        {selected === 'diagnostica' && (
          <TabPanel idBase="admin" id="diagnostica">
            {selfHosted && (
              <div className="card admin-diagnostics">
                <ReminderDiagnosticsPanel client={client} />
              </div>
            )}
            <OpeningPrerequisitesPanel />
          </TabPanel>
        )}
      </div>
    </main>
  );
}
