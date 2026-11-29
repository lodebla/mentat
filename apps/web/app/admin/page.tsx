'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Value } from '@sinclair/typebox/value';
import { ModelConfigurationRequestSchema } from '@mentat/contract';
import { ReminderDiagnosticsPanel } from '../reminder-settings';
import { OperationalStatusPanel } from '../operational-status';
import { OpeningPrerequisitesPanel } from '../opening-prerequisites';
import type {
  AdminAccount,
  CredentialMetadata,
  CredentialVaultStatus,
  ModelConfigurationList,
  ModelConfigurationRequest,
  ModelConfigurationSnapshot,
  ModelVerificationSnapshot,
  ProviderApi,
  ProviderRole,
  PublicAuthConfiguration,
  Session,
} from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';

const modelRoles: readonly {
  role: ProviderRole;
  label: string;
  defaultModel: string;
  defaultReasoningEffort: NonNullable<ModelConfigurationRequest['parameters']['reasoningEffort']>;
}[] = [
  { role: 'tutor', label: 'Tutor', defaultModel: 'gpt-6.1-sol', defaultReasoningEffort: 'low' },
  { role: 'reviewer', label: 'Revisore', defaultModel: 'gpt-6.1-sol', defaultReasoningEffort: 'high' },
  { role: 'solver', label: 'Solver', defaultModel: 'gpt-6-luna', defaultReasoningEffort: 'medium' },
  { role: 'exercise_generator', label: 'Generatore di esercizi', defaultModel: 'gpt-6.1-sol', defaultReasoningEffort: 'medium' },
  { role: 'roadmap_generator', label: 'Generatore di roadmap', defaultModel: 'gpt-6.1-sol', defaultReasoningEffort: 'medium' },
  { role: 'artifact_generator', label: 'Generatore di artefatti', defaultModel: 'gpt-6.1-sol', defaultReasoningEffort: 'medium' },
  { role: 'continuity_summary', label: 'Riassunto di continuità', defaultModel: 'gpt-6.1-terra', defaultReasoningEffort: 'low' },
];

const credentialLinkedDateFormatter = new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium' });

const compatibilityStatusLabels: Record<ModelConfigurationSnapshot['verificationStatus'], string> = {
  experimental: 'Sperimentale',
  verified: 'Verificato',
  limited: 'Limitato',
  unsuitable: 'Non adatto',
};

const verificationStatusLabels: Record<ModelVerificationSnapshot['status'], string> = {
  queued: 'In coda',
  running: 'In corso',
  passed: 'Verifica superata',
  limited: 'Limitato',
  unsuitable: 'Non adatto',
  failed: 'Verifica non riuscita',
  rejected: 'Richiesta rifiutata',
  configuration_error: 'Errore di configurazione',
  uncertain: 'Esito incerto',
  quota_exhausted: 'Quota esaurita',
};
export default function AdminPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [accounts, setAccounts] = useState<readonly AdminAccount[]>([]);
  const [instanceCredentials, setInstanceCredentials] = useState<readonly CredentialMetadata[]>([]);
  const [modelConfigurations, setModelConfigurations] = useState<ModelConfigurationList>([]);
  const [vaultStatus, setVaultStatus] = useState<CredentialVaultStatus | null>(null);
  const [modelRole, setModelRole] = useState<ProviderRole>('tutor');
  const [modelProvider, setModelProvider] = useState<ModelConfigurationRequest['provider']>('openai');
  const [modelApi, setModelApi] = useState<ProviderApi>('openai-responses');
  const [modelAccessMode, setModelAccessMode] = useState<ModelConfigurationRequest['accessMode']>('api_key');
  const [modelName, setModelName] = useState('gpt-6.1-sol');
  const [reasoningEffort, setReasoningEffort] = useState<NonNullable<ModelConfigurationRequest['parameters']['reasoningEffort']>>('low');
  const [apiKeyCredentialId, setApiKeyCredentialId] = useState('');
  const [endpointCredentialId, setEndpointCredentialId] = useState('');
  const [approvedModelConfigId, setApprovedModelConfigId] = useState<string | null>(null);
  const [verificationId, setVerificationId] = useState<string | null>(null);
  const [latestVerification, setLatestVerification] = useState<ModelVerificationSnapshot | null>(null);
  const [modelMessage, setModelMessage] = useState('');
  const availableApiKeys = useMemo(
    () => instanceCredentials.filter((credential) => credential.kind === 'provider_api_key' && credential.provider === modelProvider),
    [instanceCredentials, modelProvider],
  );
  const availableEndpoints = useMemo(
    () => instanceCredentials.filter((credential) => credential.kind === 'provider_endpoint' && credential.provider === modelProvider),
    [instanceCredentials, modelProvider],
  );
  const selectedApiKeyCredentialId = availableApiKeys.find((credential) => credential.credentialId === apiKeyCredentialId)?.credentialId
    ?? availableApiKeys[0]?.credentialId
    ?? '';
  const selectedEndpointCredentialId = availableEndpoints.find((credential) => credential.credentialId === endpointCredentialId)?.credentialId
    ?? availableEndpoints[0]?.credentialId
    ?? '';
  const subscriptionAvailable = modelProvider === 'openai' && modelApi === 'openai-responses';

  const [credentialKind, setCredentialKind] = useState<'provider_api_key' | 'provider_endpoint'>('provider_api_key');
  const [provider, setProvider] = useState('openai');
  const [credentialValue, setCredentialValue] = useState('');
  const [credentialConditionsSummary, setCredentialConditionsSummary] = useState('');
  const [email, setEmail] = useState('');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [birthYear, setBirthYear] = useState('');
  const [isTest, setIsTest] = useState(false);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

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
      if (authConfig.deploymentMode === 'self-hosted') {
        setAccounts(await client.listAccounts());
        try {
          const modelList = await client.listModelConfigurations();
          if (active) setModelConfigurations(modelList);
        } catch (error) {
          if (active) setModelMessage(error instanceof MentatApiError ? error.message : 'Impossibile caricare le configurazioni dei modelli.');
        }
      }
    }).catch(() => {
      if (active) setMessage('Accedi con un account amministratore per gestire questa istanza.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [client]);
  useEffect(() => {
    if (!verificationId) return;
    const currentVerificationId = verificationId;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function pollVerification() {
      try {
        const snapshot = await client.getModelVerification(currentVerificationId);
        if (!active) return;
        setLatestVerification(snapshot);
        if (snapshot.status === 'queued' || snapshot.status === 'running') {
          timer = setTimeout(() => void pollVerification(), 2_000);
          return;
        }
        const refreshedConfigurations = await client.listModelConfigurations();
        if (!active) return;
        setModelConfigurations(refreshedConfigurations);
        setModelMessage(`Verifica conclusa: ${verificationStatusLabels[snapshot.status]}.`);
      } catch (error) {
        if (active) {
          setModelMessage(error instanceof MentatApiError ? error.message : 'Impossibile aggiornare lo stato della verifica.');
        }
      }
      if (active) setVerificationId(null);
    }

    void pollVerification();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [client, verificationId]);

  async function refreshModelConfigurations(): Promise<boolean> {
    try {
      setModelConfigurations(await client.listModelConfigurations());
      return true;
    } catch (error) {
      setModelMessage(error instanceof MentatApiError ? error.message : 'Impossibile aggiornare le configurazioni dei modelli.');
      return false;
    }
  }

  function selectModelRole(nextRole: ProviderRole) {
    const defaults = modelRoles.find((entry) => entry.role === nextRole);
    if (!defaults) return;
    setModelRole(nextRole);
    setModelName(defaults.defaultModel);
    setReasoningEffort(defaults.defaultReasoningEffort);
    setApprovedModelConfigId(null);
  }

  function selectModelProvider(nextProvider: ModelConfigurationRequest['provider']) {
    setModelProvider(nextProvider);
    setModelApi(nextProvider === 'anthropic' ? 'anthropic-messages' : 'openai-responses');
    setModelAccessMode((current) => {
      if (current === 'subscription' || (current === 'local' && nextProvider !== 'openai-compatible')) return 'api_key';
      return current;
    });
    setApiKeyCredentialId('');
    setEndpointCredentialId('');
  }

  function selectModelApi(nextApi: ProviderApi) {
    setModelApi(nextApi);
    if (nextApi !== 'openai-responses' && modelAccessMode === 'subscription') setModelAccessMode('api_key');
  }

  async function saveModelConfiguration(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (modelAccessMode === 'api_key' && !selectedApiKeyCredentialId) {
      setModelMessage('Collega o seleziona una chiave API d’istanza per il provider scelto.');
      return;
    }
    if (modelProvider === 'openai-compatible' && !selectedEndpointCredentialId) {
      setModelMessage('Collega o seleziona un endpoint per il provider OpenAI-compatible.');
      return;
    }
    if (modelAccessMode === 'local' && modelProvider !== 'openai-compatible') {
      setModelMessage('La modalità locale richiede un endpoint OpenAI-compatible.');
      return;
    }
    if (modelAccessMode === 'subscription' && !subscriptionAvailable) {
      setModelMessage('L’abbonamento è disponibile solo con OpenAI Responses.');
      return;
    }
    setBusy(true);
    setModelMessage('Salvataggio della configurazione del modello…');
    try {
      const candidate: unknown = {
        role: modelRole,
        provider: modelProvider,
        api: modelApi,
        accessMode: modelAccessMode,
        model: modelName.trim(),
        endpointCredentialId: modelProvider === 'openai-compatible' ? selectedEndpointCredentialId : null,
        apiKeyCredentialId: modelAccessMode === 'api_key' ? selectedApiKeyCredentialId : null,
        parameters: { reasoningEffort },
      };
      if (!Value.Check(ModelConfigurationRequestSchema, candidate)) {
        setModelMessage('La combinazione provider, API e modalità di accesso non è valida.');
        return;
      }
      const receipt = await client.configureModel(candidate as ModelConfigurationRequest);
      setApprovedModelConfigId(null);
      const refreshed = await refreshModelConfigurations();
      setModelMessage(refreshed
        ? `Configurazione per ${modelRoles.find((entry) => entry.role === receipt.role)?.label ?? receipt.role} salvata come sperimentale.`
        : 'Configurazione salvata; non è stato possibile aggiornare l’elenco.');
    } catch (error) {
      setModelMessage(error instanceof MentatApiError ? error.message : 'Impossibile salvare la configurazione del modello.');
    } finally {
      setBusy(false);
    }
  }

  async function requestModelVerification(modelConfiguration: ModelConfigurationSnapshot) {
    if (approvedModelConfigId !== modelConfiguration.modelConfigId) return;
    if (!window.confirm(`Avviare una richiesta esplicita di verifica per ${modelConfiguration.role} (${modelConfiguration.model})? La verifica contatta il provider configurato.`)) return;
    setBusy(true);
    setModelMessage('Invio della verifica approvata…');
    try {
      const receipt = await client.verifyModel({
        role: modelConfiguration.role,
        approved: true,
        modelConfigId: modelConfiguration.modelConfigId,
      });
      setApprovedModelConfigId(null);
      setLatestVerification(null);
      setVerificationId(receipt.verificationId);
      setModelMessage('Verifica accettata; aggiornamento dello stato in corso.');
    } catch (error) {
      setModelMessage(error instanceof MentatApiError ? error.message : 'Impossibile avviare la verifica del modello.');
    } finally {
      setBusy(false);
    }
  }

  async function reloadModelConfigurations() {
    setBusy(true);
    setModelMessage('Aggiornamento delle configurazioni dal servizio…');
    const refreshed = await refreshModelConfigurations();
    if (refreshed) setModelMessage('Configurazioni e stati aggiornati dal servizio.');
    setBusy(false);
  }

  async function refreshCredentials() {
    const [credentialList, status] = await Promise.all([
      client.getInstanceCredentials(),
      client.getCredentialVaultStatus(),
    ]);
    setInstanceCredentials(credentialList);
    setVaultStatus(status);
  }

  async function saveInstanceCredential(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('Cifratura e salvataggio della credenziale…');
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
      setMessage('Credenziale d’istanza aggiornata. Il valore non viene mostrato di nuovo.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile salvare la credenziale.');
    } finally {
      setBusy(false);
    }
  }

  async function removeInstanceCredential(credentialId: string) {
    setBusy(true);
    try {
      const result = await client.removeInstanceCredential(credentialId);
      await refreshCredentials();
      setMessage(result.message);
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile scollegare la credenziale.');
    } finally {
      setBusy(false);
    }
  }

  async function rotateMasterKey() {
    setBusy(true);
    try {
      setVaultStatus(await client.rotateCredentialKey());
      setMessage('Rotazione avviata in background; la chiave precedente resta disponibile finché tutte le credenziali non sono ricifrate.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile avviare la rotazione.');
    } finally {
      setBusy(false);
    }
  }

  async function recoverMasterKey(action: 'reload' | 'discard') {
    if (action === 'discard' && !window.confirm('Scartare definitivamente tutte le credenziali cifrate e generarne una nuova? I dati pedagogici resteranno.')) return;
    setBusy(true);
    try {
      setVaultStatus(await client.recoverCredentialKey(
        action === 'reload'
          ? { action: 'reload' }
          : { action: 'discard', confirmation: 'DISCARD_CREDENTIALS' },
      ));
      await refreshCredentials();
      setMessage(action === 'reload'
        ? 'File della chiave ricaricato; controlla lo stato della chiave.'
        : 'Credenziali scartate e nuova chiave generata. I dati pedagogici sono rimasti intatti.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile recuperare la chiave master.');
    } finally {
      setBusy(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('Creazione dell’account…');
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
      setMessage(configuration?.emailEnabled
        ? 'Account creato. La persona deve verificare l’email prima di accedere.'
        : 'Account creato. Email non verificata; l’accesso con password è disponibile senza SMTP.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile creare l’account.');
    } finally {
      setBusy(false);
    }
  }

  async function resendVerification(account: AdminAccount) {
    setMessage('Invio del link di verifica…');
    try {
      const result = await client.requestEmailVerification({ email: account.email });
      setMessage(result.message);
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile inviare il link di verifica.');
    }
  }
  async function changeAccountStatus(account: AdminAccount, active: boolean) {
    setBusy(true);
    setMessage(active ? 'Riattivazione dell’account…' : 'Disattivazione dell’account…');
    try {
      const updated = await client.updateAccount(account.accountId, { active });
      setAccounts((current) => current.map((entry) => entry.accountId === updated.accountId ? updated : entry));
      setMessage(active
        ? 'Account riattivato. I dati e le scadenze restano invariati; gli accessi precedenti non tornano validi.'
        : 'Account disattivato. Accessi e nuovi lavori sono sospesi; i dati e le scadenze restano invariati.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile cambiare lo stato dell’account.');
    } finally {
      setBusy(false);
    }
  }

  async function changeTesterViewAccess(account: AdminAccount, enabled: boolean) {
    setBusy(true);
    setMessage(enabled ? 'Abilitazione della vista tester…' : 'Disabilitazione della vista tester…');
    try {
      const updated = await client.updateAccount(account.accountId, { testerViewEnabled: enabled });
      setAccounts((current) => current.map((entry) => entry.accountId === updated.accountId ? updated : entry));
      setMessage(enabled
        ? 'Vista tester abilitata per il titolare; l’amministrazione non può consultarla.'
        : 'Vista tester disabilitata; il pannello è spento.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile cambiare l’abilitazione della vista tester.');
    } finally {
      setBusy(false);
    }
  }


  if (loading) return <main><h1>Amministrazione</h1><p role="status">Caricamento della configurazione…</p></main>;
  if (!session?.isAdmin) {
    return <main><h1>Amministrazione</h1><p role="status">{message || 'Accedi con un account amministratore per gestire questa istanza.'}</p><a href="/" data-testid="admin-home-link">Torna a Mentat</a></main>;
  }

  return (
    <main>
      <h1>Amministrazione dell’istanza</h1>
      <p>Accesso effettuato come {session.email}. Questa schermata mostra configurazione e account, non i contenuti o i progressi dei learner.</p>
      <p><a href="/account" data-testid="admin-account-link">Account e accessi personali</a></p>
      <OperationalStatusPanel client={client} />
      <OpeningPrerequisitesPanel />
      <h2 id="instance-credentials">Credenziali d’istanza</h2>
      <p>Le credenziali sono cifrate sul server. Il browser mostra soltanto tipo, provider, ultime quattro cifre e data di collegamento.</p>
      {vaultStatus && (
        <section aria-label="Stato della chiave master">
          <p role={vaultStatus.keyState === 'ready' ? undefined : 'alert'}>
            Chiave master: {vaultStatus.keyState === 'ready' ? 'disponibile' : vaultStatus.keyState === 'missing' ? 'file mancante' : vaultStatus.keyState === 'unreadable' ? 'file illeggibile' : vaultStatus.keyState === 'wrong' ? 'chiave errata' : 'valore di controllo mancante'}.
            {' '}{vaultStatus.credentialCount} credenziali cifrate.
            {vaultStatus.rotationInProgress ? ` Rotazione in corso; ${vaultStatus.rotationPending} credenziali ancora da ricifrare.` : ''}
          </p>
          {vaultStatus.keyState !== 'ready' && (
            <>
              <p>Ripristina il file della chiave master per mantenere le credenziali. In alternativa, puoi scartare esplicitamente solo le credenziali; i dati pedagogici restano.</p>
              <button type="button" data-testid="admin-vault-reload" disabled={busy} onClick={() => void recoverMasterKey('reload')}>Ricarica il file ripristinato</button>
              <button type="button" data-testid="admin-vault-discard" disabled={busy} onClick={() => void recoverMasterKey('discard')}>Scarta le credenziali e genera una nuova chiave</button>
            </>
          )}
          {vaultStatus.keyState === 'ready' && (
            <button type="button" data-testid="admin-vault-rotate" disabled={busy || vaultStatus.rotationInProgress} onClick={() => void rotateMasterKey()}>
              {vaultStatus.rotationInProgress ? 'Rotazione in corso' : 'Ruota la chiave master'}
            </button>
          )}
          <button type="button" data-testid="admin-vault-refresh" disabled={busy} onClick={() => void refreshCredentials()}>Aggiorna stato</button>
        </section>
      )}
      <form onSubmit={saveInstanceCredential}>
        <label htmlFor="instance-credential-kind">Tipo</label>
        <select
          id="instance-credential-kind"
          data-testid="instance-credential-kind"
          name="kind"
          value={credentialKind}
          onChange={(event) => setCredentialKind(event.target.value as 'provider_api_key' | 'provider_endpoint')}
          disabled={busy || vaultStatus?.keyState !== 'ready'}
        >
          <option value="provider_api_key">Chiave API provider</option>
          <option value="provider_endpoint">Endpoint provider</option>
        </select>
        <label htmlFor="instance-credential-provider">Provider</label>
        <input id="instance-credential-provider" data-testid="instance-credential-provider" value={provider} onChange={(event) => setProvider(event.target.value)} required maxLength={64} disabled={busy || vaultStatus?.keyState !== 'ready'} />
        <label htmlFor="instance-credential-value">Credenziale</label>
        <input
          id="instance-credential-value"
          data-testid="instance-credential-value"
          type="password"
          autoComplete="new-password"
          value={credentialValue}
          onChange={(event) => setCredentialValue(event.target.value)}
          required
          disabled={busy || vaultStatus?.keyState !== 'ready'}
        />
        {credentialKind === 'provider_endpoint' && (
          <>
            <label htmlFor="instance-endpoint-conditions">Condizioni dichiarate dal provider dell’endpoint</label>
            <textarea
              id="instance-endpoint-conditions"
              data-testid="instance-endpoint-conditions"
              value={credentialConditionsSummary}
              onChange={(event) => setCredentialConditionsSummary(event.target.value)}
              maxLength={2000}
              placeholder="Lascia vuoto se non sono note o dichiarate."
              disabled={busy || vaultStatus?.keyState !== 'ready'}
            />
            <p>Questa descrizione viene mostrata prima dell’invio; lascia vuoto se le condizioni sono ignote. Non inserire segreti.</p>
          </>
        )}
        <button type="submit" data-testid="instance-credential-save" disabled={busy || vaultStatus?.keyState !== 'ready'}>Salva credenziale cifrata</button>
      </form>
      {instanceCredentials.length === 0 ? <p>Nessuna credenziale d’istanza collegata.</p> : (
        <ul>
          {instanceCredentials.map((credential) => (
            <li key={credential.credentialId}>
              <strong>{credential.provider}</strong> — {credential.kind} — ultime cifre: {credential.lastFour ?? 'non disponibili'} — collegata il {new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(credential.linkedAt))}
              {credential.kind === 'provider_endpoint' && ` — condizioni: ${credential.conditionsSummary ?? 'non dichiarate / non note'}`}
              {' — '}<button type="button" data-testid={`instance-credential-remove-${credential.credentialId}`} disabled={busy} onClick={() => void removeInstanceCredential(credential.credentialId)}>Scollega</button>
            </li>
          ))}
        </ul>
      )}
      {configuration?.deploymentMode === 'self-hosted' && (
        <>
      <h2>Configurazione</h2>
      <ul>
        <li>Modalità: self-hosted</li>
        <li>Servizi email: {configuration.emailEnabled ? 'configurati' : 'assenti'}</li>
        <li>Accesso con nome utente: {configuration.usernameLoginEnabled ? 'consentito' : 'non consentito'}</li>
      </ul>
      {!configuration.emailEnabled && <p>Senza SMTP le email restano non verificate e non sono disponibili invii. Password dimenticate: reimpostazione dall’host tramite CLI.</p>}
      <ReminderDiagnosticsPanel client={client} />
      <section aria-labelledby="model-configurations-title">
        <h2 id="model-configurations-title">Configurazione dei modelli</h2>
        <p>Configura un provider per ciascun ruolo. Le nuove configurazioni sono sperimentali finché non viene approvata ed eseguita una verifica esplicita.</p>
        <form onSubmit={saveModelConfiguration}>
          <label htmlFor="model-role">Ruolo</label>
          <select
            id="model-role"
            data-testid="model-role"
            value={modelRole}
            onChange={(event) => selectModelRole(event.target.value as ProviderRole)}
            disabled={busy}
          >
            {modelRoles.map((entry) => <option key={entry.role} value={entry.role}>{entry.label}</option>)}
          </select>
          <label htmlFor="model-provider">Provider</label>
          <select
            id="model-provider"
            data-testid="model-provider"
            value={modelProvider}
            onChange={(event) => selectModelProvider(event.target.value as ModelConfigurationRequest['provider'])}
            disabled={busy}
          >
            <option value="openai">OpenAI</option>
            <option value="openai-compatible">OpenAI-compatible</option>
            <option value="anthropic">Anthropic</option>
          </select>
          <label htmlFor="model-api">API</label>
          <select
            id="model-api"
            data-testid="model-api"
            value={modelApi}
            onChange={(event) => selectModelApi(event.target.value as ProviderApi)}
            disabled={busy}
          >
            {modelProvider === 'anthropic' ? (
              <option value="anthropic-messages">Anthropic Messages</option>
            ) : (
              <>
                <option value="openai-responses">OpenAI Responses</option>
                <option value="openai-completions">OpenAI Completions</option>
              </>
            )}
          </select>
          <label htmlFor="model-access-mode">Modalità di accesso</label>
          <select
            id="model-access-mode"
            data-testid="model-access-mode"
            value={modelAccessMode}
            onChange={(event) => setModelAccessMode(event.target.value as ModelConfigurationRequest['accessMode'])}
            disabled={busy}
          >
            <option value="api_key">Chiave API d’istanza</option>
            <option value="local" disabled={modelProvider !== 'openai-compatible'}>Endpoint locale</option>
            <option value="subscription" disabled={!subscriptionAvailable}>Abbonamento ChatGPT</option>
          </select>
          {modelProvider === 'openai-compatible' && (
            <>
              <label htmlFor="model-endpoint-credential">Endpoint OpenAI-compatible collegato</label>
              <select
                id="model-endpoint-credential"
                data-testid="model-endpoint-credential"
                value={selectedEndpointCredentialId}
                onChange={(event) => setEndpointCredentialId(event.target.value)}
                disabled={busy || availableEndpoints.length === 0}
                required
              >
                <option value="">Seleziona un endpoint</option>
                {availableEndpoints.map((credential) => (
                  <option key={credential.credentialId} value={credential.credentialId}>
                    {credential.provider} — collegato il {credentialLinkedDateFormatter.format(new Date(credential.linkedAt))}
                  </option>
                ))}
              </select>
              {availableEndpoints.length === 0 && <p>Nessun endpoint compatibile collegato. <a href="#instance-credentials" data-testid="model-endpoint-credential-link">Collega un endpoint nelle credenziali d’istanza</a>.</p>}
            </>
          )}
          {modelAccessMode === 'api_key' && (
            <>
              <label htmlFor="model-api-key-credential">Chiave API collegata per {modelProvider}</label>
              <select
                id="model-api-key-credential"
                data-testid="model-api-key-credential"
                value={selectedApiKeyCredentialId}
                onChange={(event) => setApiKeyCredentialId(event.target.value)}
                disabled={busy || availableApiKeys.length === 0}
                required
              >
                <option value="">Seleziona una chiave API</option>
                {availableApiKeys.map((credential) => (
                  <option key={credential.credentialId} value={credential.credentialId}>
                    {credential.provider} — ultime cifre: {credential.lastFour ?? 'non disponibili'} — collegata il {credentialLinkedDateFormatter.format(new Date(credential.linkedAt))}
                  </option>
                ))}
              </select>
              {availableApiKeys.length === 0 && <p>Nessuna chiave API collegata per questo provider. <a href="#instance-credentials" data-testid="model-api-key-credential-link">Collega una chiave nelle credenziali d’istanza</a>.</p>}
            </>
          )}
          {modelAccessMode === 'subscription' && (
            <p>Con OpenAI Responses, ogni esecuzione usa l’OAuth ChatGPT personale della persona che richiede il lavoro; non viene usato un token dell’amministratore né una chiave API d’istanza.</p>
          )}
          <label htmlFor="model-name">Modello</label>
          <input
            id="model-name"
            data-testid="model-name"
            value={modelName}
            onChange={(event) => setModelName(event.target.value)}
            required
            minLength={1}
            maxLength={160}
            disabled={busy}
          />
          <label htmlFor="model-reasoning-effort">Impegno di ragionamento</label>
          <select
            id="model-reasoning-effort"
            data-testid="model-reasoning-effort"
            value={reasoningEffort}
            onChange={(event) => setReasoningEffort(event.target.value as NonNullable<ModelConfigurationRequest['parameters']['reasoningEffort']>)}
            disabled={busy}
          >
            <option value="minimal">Minimo</option>
            <option value="low">Basso</option>
            <option value="medium">Medio</option>
            <option value="high">Alto</option>
            <option value="xhigh">Molto alto</option>
          </select>
          <button
            type="submit"
            data-testid="model-configuration-save"
            disabled={busy || modelName.trim().length === 0 || (modelAccessMode === 'api_key' && !selectedApiKeyCredentialId) || (modelProvider === 'openai-compatible' && !selectedEndpointCredentialId)}
          >
            Salva configurazione per {modelRoles.find((entry) => entry.role === modelRole)?.label ?? modelRole}
          </button>
        </form>
        <p>La modalità abbonamento è disponibile solo per OpenAI Responses. Gli endpoint locali richiedono un provider OpenAI-compatible. Le chiavi e gli endpoint vengono selezionati dalle credenziali d’istanza cifrate; i segreti non vengono mostrati qui.</p>
        <h3>Compatibilità e configurazioni effettive</h3>
        <p>Sperimentale: non ancora verificato. Verificato: i controlli di compatibilità previsti sono superati, senza garanzia di qualità o disponibilità. Limitato: la compatibilità presenta limiti noti. Non adatto: i controlli hanno rilevato un’incompatibilità. Se una configurazione non è disponibile o non è adatta, non viene selezionato automaticamente un provider o modello alternativo.</p>
        <button type="button" data-testid="model-configurations-refresh" disabled={busy} onClick={() => void reloadModelConfigurations()}>Aggiorna configurazioni e stati</button>
        <ul>
          {modelRoles.map((entry) => {
            const modelConfiguration = modelConfigurations.find((candidate) => candidate.role === entry.role);
            if (!modelConfiguration) {
              return <li key={entry.role}><h4>{entry.label}</h4><p>Nessuna configurazione effettiva collegata.</p></li>;
            }
            const isApproved = approvedModelConfigId === modelConfiguration.modelConfigId;
            const accessLabel = modelConfiguration.accessMode === 'subscription'
              ? 'Abbonamento ChatGPT con OAuth del richiedente'
              : modelConfiguration.accessMode === 'local'
                ? 'Endpoint locale'
                : 'Chiave API d’istanza';
            const statusDescription = modelConfiguration.verificationStatus === 'experimental'
              ? 'Non ancora verificato.'
              : modelConfiguration.verificationStatus === 'verified'
                ? 'I controlli di compatibilità previsti sono superati.'
                : modelConfiguration.verificationStatus === 'limited'
                  ? 'La compatibilità presenta limiti noti.'
                  : 'I controlli hanno rilevato un’incompatibilità.';
            return (
              <li key={entry.role}>
                <h4>{entry.label}</h4>
                <dl>
                  <dt>Provider e API</dt>
                  <dd>{modelConfiguration.provider} — {modelConfiguration.api}</dd>
                  <dt>Modalità di accesso</dt>
                  <dd>{accessLabel}</dd>
                  <dt>Modello</dt>
                  <dd>{modelConfiguration.model} — ragionamento {modelConfiguration.parameters.reasoningEffort ?? 'non specificato'}</dd>
                  <dt>Stato di compatibilità effettivo</dt>
                  <dd><strong>{compatibilityStatusLabels[modelConfiguration.verificationStatus]}</strong> — {statusDescription}</dd>
                  {(modelConfiguration.blockedReason ?? modelConfiguration.warning) && <dd>{modelConfiguration.blockedReason ?? modelConfiguration.warning}</dd>}
                </dl>
                <label htmlFor={`approve-model-${entry.role}`}>
                  <input
                    id={`approve-model-${entry.role}`}
                    data-testid={`approve-model-${entry.role}`}
                    type="checkbox"
                    checked={isApproved}
                    disabled={busy || verificationId !== null}
                    onChange={(event) => setApprovedModelConfigId(event.target.checked ? modelConfiguration.modelConfigId : null)}
                  />
                  Approvo l’invio di una richiesta di verifica al provider per questa configurazione.
                </label>
                <button
                  type="button"
                  data-testid={`verify-model-${entry.role}`}
                  disabled={busy || verificationId !== null || !isApproved}
                  onClick={() => void requestModelVerification(modelConfiguration)}
                >
                  Verifica esplicitamente {entry.label}
                </button>
              </li>
            );
          })}
        </ul>
        {latestVerification && (
          <section aria-label="Stato dell’ultima verifica" aria-live="polite">
            <h4>Ultima verifica: {modelRoles.find((entry) => entry.role === latestVerification.role)?.label ?? latestVerification.role}</h4>
            <p>{verificationStatusLabels[latestVerification.status]} — {latestVerification.attempts.length} tentativi registrati.</p>
          </section>
        )}
        <p role="status" aria-live="polite">{modelMessage}</p>
      </section>
      <h2>Crea un account learner</h2>
      <form method="post" onSubmit={submit}>
        <label htmlFor="account-email">Email</label>
        <input id="account-email" data-testid="account-email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="email" />
        {configuration.usernameLoginEnabled && (
          <>
            <label htmlFor="account-username">Nome utente (opzionale)</label>
            <input id="account-username" data-testid="account-username" name="username" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_.-]{2,31}" />
          </>
        )}
        <label htmlFor="account-password">Password iniziale (almeno 12 caratteri)</label>
        <input id="account-password" data-testid="account-password" name="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required minLength={12} autoComplete="new-password" />
        <label htmlFor="account-birth-year">Anno di nascita (raccogliamo solo l’anno)</label>
        <input
          id="account-birth-year"
          data-testid="account-birth-year"
          name="birthYear"
          type="number"
          min={1900}
          max={new Date().getUTCFullYear()}
          step={1}
          value={birthYear}
          onChange={(event) => setBirthYear(event.target.value)}
          required
        />
        <label htmlFor="account-test-flag">
          <input
            id="account-test-flag"
            data-testid="account-test-flag"
            name="isTest"
            type="checkbox"
            checked={isTest}
            onChange={(event) => setIsTest(event.target.checked)}
          />
          Account di prova (fissato alla creazione, escluso da Qualità, Contenuti e metriche)
        </label>
        <button type="submit" data-testid="account-create" disabled={busy}>Crea account</button>
      </form>
      <h2>Account dell’istanza</h2>
      {accounts.length === 0 ? <p>Nessun account.</p> : (
        <ul>
          {accounts.map((account) => (
            <li key={account.accountId}>
              <strong>{account.email}</strong>
              {account.username ? ` — ${account.username}` : ''}
              {account.isAdmin ? ' — amministratore e learner' : ' — learner'}
              {account.isTest && ' — account di prova'}
              {account.active ? ' — account attivo' : ' — account disattivato'}
              {account.emailVerified ? ' — email verificata' : configuration.emailEnabled ? ' — email da verificare' : ' — email non verificata'}
              {!account.emailVerified && configuration.emailEnabled && (
                <> — <button type="button" data-testid={`account-resend-verification-${account.accountId}`} disabled={busy} onClick={() => void resendVerification(account)}>Invia link di verifica</button></>
              )}
              {' — '}
              <button
                type="button"
                data-testid={`account-status-${account.accountId}`}
                disabled={busy}
                onClick={() => void changeAccountStatus(account, !account.active)}
              >
                {account.active ? 'Disattiva account' : 'Riattiva account'}
              </button>

              <button
                type="button"
                data-testid={`account-tester-view-${account.accountId}`}
                aria-label={`${account.testerViewEnabled ? 'Disabilita' : 'Abilita'} vista tester per ${account.email}`}
                disabled={busy}
                onClick={() => void changeTesterViewAccess(account, !account.testerViewEnabled)}
              >
                {account.testerViewEnabled ? 'Disabilita vista tester' : 'Abilita vista tester'}
              </button>
            </li>
          ))}
        </ul>
      )}
        </>
      )}
      <p role="status" aria-live="polite">{message}</p>
      <a href="/" data-testid="admin-home-link">Torna a Mentat</a>
      <a href="/telemetry" data-testid="admin-telemetry-link">Preferenze telemetriche dell’istanza</a>
    </main>
  );
}
