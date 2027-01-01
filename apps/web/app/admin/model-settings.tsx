'use client';

import { useEffect, useId, useMemo, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Value } from '@sinclair/typebox/value';
import { ModelConfigurationRequestSchema, PROVIDER_ROLE_NAMES } from '@mentat/contract';
import type {
  CredentialMetadata,
  ModelCatalog,
  ModelConfigurationList,
  ModelConfigurationRequest,
  ModelConfigurationSnapshot,
  ModelVerificationSnapshot,
  PluginProviderChoice,
  ProviderApi,
  ProviderDisclosure,
  ProviderRole,
} from '@mentat/contract';
import { MentatApiError, type MentatClient } from '@mentat/sdk';
import { Icon } from '../icons';
import { Badge, Callout, Card, Disclosure, Spinner, type Tone } from '../ui';
import { PROVIDER_LABELS, ROLE_DATA_CATEGORIES, providerLabel } from '../provider-labels';
import { Segmented } from './segmented';
import { PluginProviderModel, PluginProviderPicker } from './plugin-provider-picker';
import { applyPluginProvider, pluginProviderKey, selectedCredentialId } from './plugin-provider-state';

type ModelProvider = ModelConfigurationRequest['provider'];
type AccessMode = ModelConfigurationRequest['accessMode'];
type ReasoningEffort = NonNullable<ModelConfigurationRequest['parameters']['reasoningEffort']>;
type CatalogModel = ModelCatalog[number]['models'][number];

const modelRoles: readonly {
  role: ProviderRole;
  purpose: string;
  defaultModel: string;
  defaultReasoningEffort: ReasoningEffort;
}[] = [
  { role: 'tutor', purpose: 'Conduce la conversazione di studio su ogni concetto.', defaultModel: 'gpt-6.1-sol', defaultReasoningEffort: 'low' },
  { role: 'reviewer', purpose: 'Valuta le risposte aperte dei learner.', defaultModel: 'gpt-6.1-sol', defaultReasoningEffort: 'high' },
  { role: 'solver', purpose: 'Risolve da solo gli esercizi preparati, per controllare che abbiano una soluzione corretta.', defaultModel: 'gpt-6-luna', defaultReasoningEffort: 'medium' },
  { role: 'exercise_generator', purpose: 'Prepara gli esercizi di ogni concetto.', defaultModel: 'gpt-6.1-sol', defaultReasoningEffort: 'medium' },
  { role: 'roadmap_generator', purpose: 'Costruisce e aggiorna la roadmap dei concetti di un progetto.', defaultModel: 'gpt-6.1-sol', defaultReasoningEffort: 'medium' },
  { role: 'artifact_generator', purpose: 'Produce gli artefatti che il tutor mostra nella conversazione.', defaultModel: 'gpt-6.1-sol', defaultReasoningEffort: 'medium' },
  { role: 'continuity_summary', purpose: 'Riassume il lavoro passato perché il tutor riprenda il filo.', defaultModel: 'gpt-6.1-terra', defaultReasoningEffort: 'low' },
];

/** The worker refuses to prepare exercises when these two roles share provider and model (`independent_models_required`). */
const independentPartner: Partial<Record<ProviderRole, ProviderRole>> = { solver: 'exercise_generator', exercise_generator: 'solver' };

const apiLabels: Record<ProviderApi, string> = { 'openai-responses': 'OpenAI Responses', 'openai-completions': 'OpenAI Completions', 'anthropic-messages': 'Anthropic Messages' };
const accessLabels: Record<AccessMode, string> = { api_key: 'Chiave API', subscription: 'Abbonamento ChatGPT', local: 'Locale' };
const effortLabels: Record<ReasoningEffort, string> = { minimal: 'Minimo', low: 'Basso', medium: 'Medio', high: 'Alto', xhigh: 'Molto alto' };

const compatibilityBadges: Record<ModelConfigurationSnapshot['verificationStatus'], { label: string; tone: Tone; description: string }> = {
  experimental: { label: 'Sperimentale', tone: 'warning', description: 'Non ancora verificato.' },
  verified: { label: 'Verificato', tone: 'success', description: 'I controlli di compatibilità previsti sono superati.' },
  limited: { label: 'Limitato', tone: 'warning', description: 'La compatibilità presenta limiti noti.' },
  unsuitable: { label: 'Non adatto', tone: 'danger', description: 'I controlli hanno rilevato un’incompatibilità.' },
};

const verificationBadges: Record<ModelVerificationSnapshot['status'], { label: string; tone: Tone }> = {
  queued: { label: 'In coda', tone: 'info' },
  running: { label: 'In corso', tone: 'info' },
  passed: { label: 'Verifica superata', tone: 'success' },
  limited: { label: 'Limitato', tone: 'warning' },
  unsuitable: { label: 'Non adatto', tone: 'danger' },
  failed: { label: 'Verifica non riuscita', tone: 'danger' },
  rejected: { label: 'Richiesta rifiutata', tone: 'danger' },
  configuration_error: { label: 'Errore di configurazione', tone: 'danger' },
  uncertain: { label: 'Esito incerto', tone: 'warning' },
  quota_exhausted: { label: 'Quota esaurita', tone: 'warning' },
};

const credentialLinkedDateFormatter = new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium' });

/** «272k token · ragionamento · $2 → $10 per 1M token»: what the picker says about one catalog model. */
function modelFacts(model: CatalogModel): string {
  const context = model.contextWindow >= 1_000_000
    ? `${(model.contextWindow / 1_000_000).toLocaleString('it-IT', { maximumFractionDigits: 2 })}M token di contesto`
    : `${Math.round(model.contextWindow / 1000)}k token di contesto`;
  const price = model.inputPerMTok !== undefined && model.outputPerMTok !== undefined
    ? `$${model.inputPerMTok.toLocaleString('it-IT')} entrata, $${model.outputPerMTok.toLocaleString('it-IT')} uscita per 1M token`
    : 'prezzo non noto';
  return [context, model.reasoning ? 'ragionamento' : 'senza ragionamento', price].join(' · ');
}

interface Draft {
  readonly role: ProviderRole;
  readonly provider: ModelProvider;
  readonly api: ProviderApi;
  readonly accessMode: AccessMode;
  readonly model: string;
  readonly reasoningEffort: ReasoningEffort;
  readonly pictures: 'auto' | 'yes' | 'no';
  readonly apiKeyCredentialId: string;
  readonly endpointCredentialId: string;
  /** Key of the plugin provider preset in use, null for free entry: it never reaches the saved configuration. */
  readonly pluginProvider: string | null;
}

/** Searchable model picker (ARIA 1.2 combobox with a listbox popup); any text is still accepted as a custom model id. */
function ModelPicker({ value, onChange, models, loading, disabled, defaultModel }: {
  value: string;
  onChange: (value: string) => void;
  models: readonly CatalogModel[] | null;
  loading: boolean;
  disabled: boolean;
  defaultModel: string;
}) {
  const listId = useId().replaceAll(':', '');
  const [open, setOpen] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [active, setActive] = useState(-1);
  const query = value.trim().toLowerCase();
  const options = useMemo(() => {
    if (!models) return [];
    if (!filtering || !query) return models;
    return models.filter((model) => model.id.toLowerCase().includes(query) || model.name.toLowerCase().includes(query));
  }, [models, filtering, query]);
  const selected = models?.find((model) => model.id === value.trim());
  const expanded = open && models !== null;

  function show() {
    setFiltering(false);
    setActive(Math.max(0, models?.findIndex((model) => model.id === value.trim()) ?? 0));
    setOpen(true);
  }

  function choose(model: CatalogModel) {
    onChange(model.id);
    setOpen(false);
    setFiltering(false);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (!models) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!open) { show(); return; }
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((current) => options.length === 0 ? -1 : (current + step + options.length) % options.length);
    } else if (event.key === 'Enter' && expanded && options[active] !== undefined) {
      event.preventDefault();
      choose(options[active]!);
    } else if (event.key === 'Escape' && open) {
      event.preventDefault();
      setOpen(false);
    }
  }

  const hint = loading
    ? 'Caricamento dell’elenco dei modelli…'
    : !models
      ? 'Scrivi l’id del modello esposto dall’endpoint.'
      : selected
        ? `${selected.name} · ${modelFacts(selected)}`
        : value.trim()
          ? 'Id non presente nell’elenco: verrà usato così com’è.'
          : `Scegli dall’elenco o scrivi un id (predefinito: ${defaultModel}).`;
  return (
    <div className="field admin-model-picker">
      <label htmlFor="model-name">Modello</label>
      <div className="admin-combobox">
        <input
          id="model-name"
          data-testid="model-name"
          role={models ? 'combobox' : undefined}
          aria-expanded={models ? expanded : undefined}
          aria-controls={models ? listId : undefined}
          aria-autocomplete={models ? 'list' : undefined}
          aria-activedescendant={expanded && options[active] ? `${listId}-${active}` : undefined}
          aria-describedby="model-name-hint"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => { onChange(event.target.value); setFiltering(true); setActive(0); setOpen(true); }}
          onFocus={() => { if (models) show(); }}
          onClick={() => { if (models && !open) show(); }}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
          required
          minLength={1}
          maxLength={160}
          disabled={disabled}
        />
        {models && (
          <button
            type="button"
            className="icon-button admin-combobox-toggle"
            tabIndex={-1}
            aria-label="Mostra i modelli disponibili"
            data-testid="model-name-toggle"
            disabled={disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => { if (open) setOpen(false); else { document.getElementById('model-name')?.focus(); show(); } }}
          >
            <Icon name="chevronDown" />
          </button>
        )}
        {expanded && (
          <ul className="admin-combobox-list" role="listbox" id={listId} aria-label="Modelli disponibili" data-testid="model-name-options">
            {options.length === 0 && <li className="admin-combobox-empty" role="presentation">Nessun modello corrisponde: puoi usare l’id scritto.</li>}
            {options.map((model, index) => (
              <li
                key={model.id}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={model.id === value.trim()}
                data-active={index === active || undefined}
                data-testid={`model-option-${model.id}`}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => choose(model)}
                onMouseMove={() => setActive(index)}
              >
                <span className="admin-option-head">
                  <span className="admin-option-name">{model.name}</span>
                  <code>{model.id}</code>
                  {model.id === value.trim() && <Icon name="check" />}
                </span>
                <span className="admin-option-facts">{modelFacts(model)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className="field-hint" id="model-name-hint">{hint}</p>
    </div>
  );
}

export function ModelSettings({ client, credentials, credentialsHref }: {
  readonly client: MentatClient;
  readonly credentials: readonly CredentialMetadata[];
  /** Where the «collega» links lead: the Credenziali tab of the page. */
  readonly credentialsHref: string;
}) {
  const [configurations, setConfigurations] = useState<ModelConfigurationList | null>(null);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogState, setCatalogState] = useState<'loading' | 'ready' | 'failed'>('loading');
  const [pluginProviders, setPluginProviders] = useState<readonly PluginProviderChoice[] | 'failed' | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ role: ProviderRole | null; text: string }>({ role: null, text: '' });
  const [verifyingRole, setVerifyingRole] = useState<ProviderRole | null>(null);
  const [approvedModelConfigId, setApprovedModelConfigId] = useState<string | null>(null);
  const [verificationId, setVerificationId] = useState<string | null>(null);
  const [verificationRole, setVerificationRole] = useState<ProviderRole | null>(null);
  const [latestVerification, setLatestVerification] = useState<ModelVerificationSnapshot | null>(null);
  // What each role sends to its provider: the administrator confirms it once for all the roles, nobody else is asked.
  const [disclosures, setDisclosures] = useState<readonly ProviderDisclosure[] | null>(null);

  useEffect(() => {
    let active = true;
    client.listModelConfigurations()
      .then((list) => { if (active) setConfigurations(list); })
      .catch((error: unknown) => {
        if (!active) return;
        setConfigurations([]);
        setMessage({ role: null, text: error instanceof MentatApiError ? error.message : 'Impossibile caricare le configurazioni dei modelli.' });
      });
    client.getModelCatalog()
      .then((value) => { if (active) { setCatalog(value); setCatalogState('ready'); } })
      .catch(() => { if (active) setCatalogState('failed'); });
    client.getPluginProviders()
      .then((list) => { if (active) setPluginProviders(list); })
      .catch(() => { if (active) setPluginProviders('failed'); });
    client.getProviderDisclosures()
      .then((list) => { if (active) setDisclosures(list); })
      .catch(() => { if (active) setDisclosures(null); });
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
        setConfigurations(refreshedConfigurations);
        setMessage({ role: snapshot.role, text: `Verifica conclusa: ${verificationBadges[snapshot.status].label}.` });
      } catch (error) {
        if (active) {
          setMessage({ role: null, text: error instanceof MentatApiError ? error.message : 'Impossibile aggiornare lo stato della verifica.' });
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

  function catalogModels(provider: ModelProvider, accessMode: AccessMode): readonly CatalogModel[] | null {
    if (provider === 'openai-compatible' || !catalog) return null;
    return catalog.find((entry) => entry.provider === provider && entry.accessMode === (accessMode === 'subscription' ? 'subscription' : 'api_key'))?.models ?? null;
  }

  /** Keeps the written model when the new list has it, else the role default, else the first model listed. */
  function modelFor(provider: ModelProvider, accessMode: AccessMode, current: string, role: ProviderRole): string {
    const models = catalogModels(provider, accessMode);
    if (!models || models.some((model) => model.id === current)) return current;
    const fallback = modelRoles.find((entry) => entry.role === role)?.defaultModel ?? '';
    return models.some((model) => model.id === fallback) ? fallback : models[0]?.id ?? current;
  }

  function openEditor(role: ProviderRole) {
    if (draft?.role === role) { setDraft(null); return; }
    const defaults = modelRoles.find((entry) => entry.role === role)!;
    const current = configurations?.find((entry) => entry.role === role);
    setVerifyingRole(null);
    setDraft({
      role,
      provider: current?.provider ?? 'openai',
      api: current?.api ?? 'openai-responses',
      accessMode: current?.accessMode ?? 'api_key',
      model: current?.model ?? defaults.defaultModel,
      reasoningEffort: current?.parameters.reasoningEffort ?? defaults.defaultReasoningEffort,
      pictures: current?.parameters.imageInput === undefined ? 'auto' : current.parameters.imageInput ? 'yes' : 'no',
      apiKeyCredentialId: '',
      endpointCredentialId: '',
      pluginProvider: null,
    });
  }

  function chooseProvider(provider: ModelProvider) {
    setDraft((current) => {
      if (!current) return current;
      const accessMode: AccessMode = provider === 'openai-compatible'
        ? (current.accessMode === 'local' ? 'local' : 'api_key')
        : provider === 'openai' && current.accessMode === 'subscription' ? 'subscription' : 'api_key';
      return {
        ...current,
        provider,
        accessMode,
        api: provider === 'anthropic' ? 'anthropic-messages' : 'openai-responses',
        model: modelFor(provider, accessMode, current.model, current.role),
        pictures: 'auto',
        apiKeyCredentialId: '',
        endpointCredentialId: '',
        pluginProvider: null,
      };
    });
  }

  function chooseAccessMode(accessMode: AccessMode) {
    setDraft((current) => {
      if (!current) return current;
      const manual = applyPluginProvider(current, null);
      return {
        ...manual,
        accessMode,
        api: accessMode === 'subscription' ? 'openai-responses' : manual.api,
        model: modelFor(manual.provider, accessMode, manual.model, manual.role),
        pictures: 'auto',
      };
    });
  }

  async function refreshConfigurations(): Promise<boolean> {
    try {
      setConfigurations(await client.listModelConfigurations());
      setDisclosures(await client.getProviderDisclosures());
      return true;
    } catch (error) {
      setMessage({ role: null, text: error instanceof MentatApiError ? error.message : 'Impossibile aggiornare le configurazioni dei modelli.' });
      return false;
    }
  }

  async function confirmDisclosures(toConfirm: readonly ProviderDisclosure[]) {
    setBusy(true);
    setMessage({ role: null, text: '' });
    try {
      for (const entry of toConfirm) await client.acknowledgeProviderDisclosure({ role: entry.role, disclosureId: entry.disclosureId });
      setDisclosures(await client.getProviderDisclosures());
      setMessage({ role: null, text: 'Informativa confermata per tutti i ruoli.' });
    } catch (error) {
      // A configuration changed meanwhile: the list is read again and shows what is still to confirm.
      setDisclosures(await client.getProviderDisclosures().catch(() => null));
      setMessage({ role: null, text: error instanceof MentatApiError && error.code === 'provider_disclosure_stale' ? 'Un modello è cambiato nel frattempo: rileggi e conferma di nuovo.' : 'Conferma non registrata. Riprova.' });
    } finally {
      setBusy(false);
    }
  }

  const availableApiKeys = draft ? credentials.filter((credential) => credential.kind === 'provider_api_key' && credential.provider === draft.provider) : [];
  const availableEndpoints = draft ? credentials.filter((credential) => credential.kind === 'provider_endpoint' && credential.provider === draft.provider) : [];
  // With a plugin preset nothing is picked by default: endpoint and key are the administrator's explicit choice.
  const presetActive = Boolean(draft?.pluginProvider);
  const selectedApiKeyCredentialId = selectedCredentialId(availableApiKeys, draft?.apiKeyCredentialId ?? '', presetActive);
  const selectedEndpointCredentialId = selectedCredentialId(availableEndpoints, draft?.endpointCredentialId ?? '', presetActive);

  async function saveModelConfiguration(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft) return;
    const { role, provider, api, accessMode } = draft;
    const fail = (text: string) => setMessage({ role, text });
    if (accessMode === 'api_key' && !selectedApiKeyCredentialId) return fail('Collega o seleziona una chiave API d’istanza per il provider scelto.');
    if (provider === 'openai-compatible' && !selectedEndpointCredentialId) return fail('Collega o seleziona un endpoint per il provider OpenAI-compatible.');
    if (accessMode === 'local' && provider !== 'openai-compatible') return fail('La modalità locale richiede un endpoint OpenAI-compatible.');
    if (accessMode === 'subscription' && !(provider === 'openai' && api === 'openai-responses')) return fail('L’abbonamento è disponibile solo con OpenAI Responses.');
    setBusy(true);
    setMessage({ role, text: 'Salvataggio della configurazione del modello…' });
    try {
      const candidate: unknown = {
        role,
        provider,
        api,
        accessMode,
        model: draft.model.trim(),
        endpointCredentialId: provider === 'openai-compatible' ? selectedEndpointCredentialId : null,
        apiKeyCredentialId: accessMode === 'api_key' ? selectedApiKeyCredentialId : null,
        parameters: { reasoningEffort: draft.reasoningEffort, ...(role === 'tutor' && draft.pictures !== 'auto' ? { imageInput: draft.pictures === 'yes' } : {}) },
      };
      if (!Value.Check(ModelConfigurationRequestSchema, candidate)) {
        fail('La combinazione provider, API e modalità di accesso non è valida.');
        return;
      }
      const receipt = await client.configureModel(candidate as ModelConfigurationRequest);
      setApprovedModelConfigId(null);
      const refreshed = await refreshConfigurations();
      setDraft(null);
      setMessage({
        role: receipt.role,
        text: refreshed
          ? `Configurazione per ${PROVIDER_ROLE_NAMES[receipt.role]} salvata come sperimentale.`
          : 'Configurazione salvata; non è stato possibile aggiornare l’elenco.',
      });
    } catch (error) {
      fail(error instanceof MentatApiError ? error.message : 'Impossibile salvare la configurazione del modello.');
    } finally {
      setBusy(false);
    }
  }

  async function requestModelVerification(modelConfiguration: ModelConfigurationSnapshot) {
    if (approvedModelConfigId !== modelConfiguration.modelConfigId) return;
    setBusy(true);
    setMessage({ role: modelConfiguration.role, text: 'Invio della verifica approvata…' });
    try {
      const receipt = await client.verifyModel({
        role: modelConfiguration.role,
        approved: true,
        modelConfigId: modelConfiguration.modelConfigId,
      });
      setApprovedModelConfigId(null);
      setVerifyingRole(null);
      setLatestVerification(null);
      setVerificationRole(modelConfiguration.role);
      setVerificationId(receipt.verificationId);
      setMessage({ role: modelConfiguration.role, text: 'Verifica accettata; aggiornamento dello stato in corso.' });
    } catch (error) {
      setMessage({ role: modelConfiguration.role, text: error instanceof MentatApiError ? error.message : 'Impossibile avviare la verifica del modello.' });
    } finally {
      setBusy(false);
    }
  }

  async function reloadConfigurations() {
    setBusy(true);
    setMessage({ role: null, text: 'Aggiornamento delle configurazioni dal servizio…' });
    if (await refreshConfigurations()) setMessage({ role: null, text: 'Configurazioni e stati aggiornati dal servizio.' });
    setBusy(false);
  }

  const configuredCount = configurations ? modelRoles.filter(({ role }) => configurations.some((entry) => entry.role === role)).length : 0;
  return (
    <Card
      title="Configurazione dei modelli"
      headingId="model-configurations-title"
      description={configurations ? `${configuredCount} di ${modelRoles.length} ruoli configurati. Ogni nuova configurazione resta sperimentale finché una verifica esplicita non la classifica.` : 'Caricamento delle configurazioni…'}
      actions={(
        <button type="button" className="small" data-testid="model-configurations-refresh" disabled={busy} aria-busy={busy && message.role === null} onClick={() => void reloadConfigurations()}>
          <Icon name="repeat" />Aggiorna configurazioni e stati
        </button>
      )}
    >
      <Disclosure summary="Come funzionano ruoli, accesso e stati">
        <p>Ogni ruolo usa il proprio provider e modello. Se una configurazione non è disponibile o non è adatta, Mentat non sceglie da solo un provider o un modello alternativo.</p>
        <p>La modalità abbonamento è disponibile solo per OpenAI Responses. Gli endpoint locali richiedono un provider OpenAI-compatible. Chiavi ed endpoint vengono dalle credenziali d’istanza cifrate; i segreti non vengono mostrati qui.</p>
        <dl className="kv">
          {Object.values(compatibilityBadges).map((badge) => (
            <div key={badge.label} className="admin-kv-pair"><dt><Badge tone={badge.tone}>{badge.label}</Badge></dt><dd>{badge.description}</dd></div>
          ))}
        </dl>
      </Disclosure>
      <p role="status" aria-live="polite">{message.role === null ? message.text : ''}</p>
      {!configurations ? (
        <div className="admin-skeleton-rows" aria-hidden="true">{modelRoles.map(({ role }) => <div key={role} className="skeleton" />)}</div>
      ) : (
        <ul className="list-rows admin-role-list" aria-label="Ruoli dei modelli">
          {modelRoles.map((entry) => {
            const modelConfiguration = configurations.find((candidate) => candidate.role === entry.role);
            const editing = draft?.role === entry.role;
            const verifying = verifyingRole === entry.role && modelConfiguration;
            const compatibility = modelConfiguration ? compatibilityBadges[modelConfiguration.verificationStatus] : null;
            const verification = latestVerification?.role === entry.role ? latestVerification : null;
            const verificationRunning = verificationId !== null && verificationRole === entry.role;
            const partnerRole = independentPartner[entry.role];
            const partner = partnerRole ? { label: PROVIDER_ROLE_NAMES[partnerRole], configuration: configurations.find((candidate) => candidate.role === partnerRole) ?? null } : null;
            const label = PROVIDER_ROLE_NAMES[entry.role];
            return (
              <li key={entry.role} data-testid={`model-role-row-${entry.role}`} data-open={editing || verifying ? true : undefined}>
                <div className="row-main">
                  <span className="row-title">{label}</span>
                  {modelConfiguration ? (
                    <span className="row-meta">
                      {PROVIDER_LABELS[modelConfiguration.provider]} · <code>{modelConfiguration.model}</code> · {accessLabels[modelConfiguration.accessMode]} · ragionamento {modelConfiguration.parameters.reasoningEffort ? effortLabels[modelConfiguration.parameters.reasoningEffort].toLowerCase() : 'non specificato'}
                    </span>
                  ) : (
                    <span className="row-meta">Nessuna configurazione effettiva collegata.</span>
                  )}
                </div>
                <div className="admin-role-badges">
                  {compatibility ? <Badge tone={compatibility.tone} dot title={compatibility.description}>{compatibility.label}</Badge> : <Badge>Non configurato</Badge>}
                  {verificationRunning && <Badge tone="info"><Spinner />Verifica in corso</Badge>}
                  {verification && !verificationRunning && <Badge tone={verificationBadges[verification.status].tone}>{verificationBadges[verification.status].label}</Badge>}
                </div>
                <div className="row-actions">
                  <button
                    type="button"
                    className="small"
                    data-testid={`model-configure-${entry.role}`}
                    aria-label={`Configura ${label}`}
                    aria-expanded={editing}
                    aria-controls={editing ? 'model-role' : undefined}
                    disabled={busy}
                    onClick={() => openEditor(entry.role)}
                  >
                    {editing ? 'Chiudi' : 'Configura'}
                  </button>
                  {modelConfiguration && (
                    <button
                      type="button"
                      className="small ghost"
                      data-testid={`model-verify-open-${entry.role}`}
                      aria-label={`Verifica ${label}`}
                      aria-expanded={Boolean(verifying)}
                      disabled={busy || verificationId !== null}
                      onClick={() => { setDraft(null); setApprovedModelConfigId(null); setVerifyingRole(verifyingRole === entry.role ? null : entry.role); }}
                    >
                      Verifica
                    </button>
                  )}
                </div>
                {modelConfiguration && (
                  <Disclosure summary="Dettagli" className="admin-row-wide admin-row-disclosure">
                    <dl className="kv">
                      <dt>API</dt>
                      <dd>{apiLabels[modelConfiguration.api]}</dd>
                      <dt>Stato effettivo</dt>
                      <dd>{compatibility?.label} — {compatibility?.description}</dd>
                      {(modelConfiguration.blockedReason ?? modelConfiguration.warning) && (<><dt>Avviso</dt><dd>{modelConfiguration.blockedReason ?? modelConfiguration.warning}</dd></>)}
                      {modelConfiguration.failedScenarios.length > 0 && (<><dt>Scenari non superati</dt><dd>{modelConfiguration.failedScenarios.join(', ')}</dd></>)}
                      {verification && (<><dt>Ultima verifica</dt><dd>{verificationBadges[verification.status].label} — {verification.attempts.length} tentativi registrati{verification.blockedReason ? `. ${verification.blockedReason}` : ''}</dd></>)}
                    </dl>
                  </Disclosure>
                )}
                {verifying && modelConfiguration && (
                  <div className="admin-row-wide admin-inline-panel" role="group" aria-label={`Verifica di ${label}`}>
                    <p>
                      La verifica invia una richiesta di prova a {PROVIDER_LABELS[modelConfiguration.provider]} (<code>{modelConfiguration.model}</code>) con l’accesso configurato e ne classifica la compatibilità.
                    </p>
                    <label htmlFor={`approve-model-${entry.role}`}>
                      <input
                        id={`approve-model-${entry.role}`}
                        data-testid={`approve-model-${entry.role}`}
                        type="checkbox"
                        checked={approvedModelConfigId === modelConfiguration.modelConfigId}
                        disabled={busy || verificationId !== null}
                        onChange={(event) => setApprovedModelConfigId(event.target.checked ? modelConfiguration.modelConfigId : null)}
                      />
                      Approvo l’invio di una richiesta di verifica al provider per questa configurazione.
                    </label>
                    <div className="button-row">
                      <button
                        type="button"
                        className="primary"
                        data-testid={`verify-model-${entry.role}`}
                        disabled={busy || verificationId !== null || approvedModelConfigId !== modelConfiguration.modelConfigId}
                        aria-busy={busy}
                        onClick={() => void requestModelVerification(modelConfiguration)}
                      >
                        Verifica esplicitamente {label}
                      </button>
                      <button type="button" className="ghost" data-testid={`verify-model-cancel-${entry.role}`} disabled={busy} onClick={() => { setVerifyingRole(null); setApprovedModelConfigId(null); }}>Annulla</button>
                    </div>
                  </div>
                )}
                {editing && draft && (
                  <RoleEditor
                    draft={draft}
                    setDraft={setDraft}
                    purpose={entry.purpose}
                    defaultModel={entry.defaultModel}
                    busy={busy}
                    models={catalogModels(draft.provider, draft.accessMode)}
                    catalogLoading={catalogState === 'loading' && draft.provider !== 'openai-compatible'}
                    catalogFailed={catalogState === 'failed'}
                    pluginProviders={pluginProviders}
                    partner={partner}
                    availableApiKeys={availableApiKeys}
                    availableEndpoints={availableEndpoints}
                    selectedApiKeyCredentialId={selectedApiKeyCredentialId}
                    selectedEndpointCredentialId={selectedEndpointCredentialId}
                    credentialsHref={credentialsHref}
                    onProvider={chooseProvider}
                    onAccessMode={chooseAccessMode}
                    onSubmit={saveModelConfiguration}
                    onCancel={() => setDraft(null)}
                  />
                )}
                {message.role === entry.role && <p role="status" aria-live="polite" className="admin-row-wide">{message.text}</p>}
              </li>
            );
          })}
        </ul>
      )}
      {disclosures && disclosures.length > 0 && (() => {
        const toConfirm = disclosures.filter((entry) => !entry.acknowledgedAt);
        return (
          <section className="admin-disclosure" aria-labelledby="provider-disclosure-title" data-testid="provider-disclosure">
            <h3 id="provider-disclosure-title">Informativa sui provider</h3>
            <p>Con questi modelli Mentat invia a ogni provider solo i dati del suo ruolo. La conferma è tua, una volta per tutti i ruoli: chi usa l’istanza non deve confermare nulla e trova queste informazioni nella pagina Account.</p>
            <ul className="list-rows">
              {disclosures.map((entry) => (
                <li key={entry.role}>
                  <div className="row-main">
                    <span className="row-title">{PROVIDER_ROLE_NAMES[entry.role]}</span>
                    <span className="row-meta">{providerLabel(entry.provider)} · modello <code>{entry.model}</code> · riceve: {ROLE_DATA_CATEGORIES[entry.role]}</span>
                    <span className="row-meta">Condizioni: {entry.provider === 'openai-compatible'
                      ? entry.conditionsSummary ?? 'non dichiarate o non note per questo endpoint personalizzato.'
                      : `quelle di ${providerLabel(entry.provider)}, del modello e dell’account configurato.`}</span>
                  </div>
                </li>
              ))}
            </ul>
            {toConfirm.length === 0
              ? <p className="row-meta"><Icon name="check" />Confermata per tutti i ruoli.</p>
              : <div className="button-row">
                <p>{toConfirm.length === disclosures.length ? 'Da confermare.' : `Da confermare di nuovo: è cambiato ${toConfirm.map((entry) => PROVIDER_ROLE_NAMES[entry.role]).join(', ')}.`}</p>
                <button type="button" className="primary" data-testid="provider-disclosure-confirm" disabled={busy} aria-busy={busy} onClick={() => void confirmDisclosures(toConfirm)}>Confermo per tutti i ruoli</button>
              </div>}
          </section>
        );
      })()}
    </Card>
  );
}

function RoleEditor({
  draft, setDraft, purpose, defaultModel, busy, models, catalogLoading, catalogFailed, pluginProviders, partner, availableApiKeys, availableEndpoints,
  selectedApiKeyCredentialId, selectedEndpointCredentialId, credentialsHref, onProvider, onAccessMode, onSubmit, onCancel,
}: {
  draft: Draft;
  setDraft: (update: (current: Draft | null) => Draft | null) => void;
  purpose: string;
  defaultModel: string;
  busy: boolean;
  models: readonly CatalogModel[] | null;
  catalogLoading: boolean;
  catalogFailed: boolean;
  pluginProviders: readonly PluginProviderChoice[] | 'failed' | null;
  partner: { label: string; configuration: ModelConfigurationSnapshot | null } | null;
  availableApiKeys: readonly CredentialMetadata[];
  availableEndpoints: readonly CredentialMetadata[];
  selectedApiKeyCredentialId: string;
  selectedEndpointCredentialId: string;
  credentialsHref: string;
  onProvider: (provider: ModelProvider) => void;
  onAccessMode: (accessMode: AccessMode) => void;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
  onCancel: () => void;
}) {
  const label = PROVIDER_ROLE_NAMES[draft.role];
  const update = (patch: Partial<Draft>) => setDraft((current) => current && { ...current, ...patch });
  const accessOptions: readonly { value: AccessMode; label: string }[] = draft.provider === 'openai'
    ? [{ value: 'subscription', label: accessLabels.subscription }, { value: 'api_key', label: accessLabels.api_key }]
    : draft.provider === 'anthropic'
      ? [{ value: 'api_key', label: accessLabels.api_key }]
      : [{ value: 'api_key', label: accessLabels.api_key }, { value: 'local', label: accessLabels.local }];
  const apiChoice = draft.provider !== 'anthropic' && draft.accessMode !== 'subscription';
  const preset = Array.isArray(pluginProviders) && draft.pluginProvider
    ? pluginProviders.find((choice) => pluginProviderKey(choice) === draft.pluginProvider) ?? null
    : null;
  const selectedEndpoint = availableEndpoints.find((credential) => credential.credentialId === selectedEndpointCredentialId);
  const selectedModel = models?.find((model) => model.id === draft.model.trim());
  const sameAsPartner = partner?.configuration
    && partner.configuration.provider === draft.provider
    && partner.configuration.model === draft.model.trim();
  const missingCredential = (draft.accessMode === 'api_key' && !selectedApiKeyCredentialId) || (draft.provider === 'openai-compatible' && !selectedEndpointCredentialId);
  const accessHint = draft.accessMode === 'subscription'
    ? 'Ogni esecuzione usa l’accesso ChatGPT personale di chi richiede il lavoro: nessun token dell’amministratore né chiave d’istanza.'
    : draft.accessMode === 'local'
      ? 'Nessuna chiave: il modello gira sull’endpoint locale collegato.'
      : 'Usa una chiave API d’istanza cifrata sul server.';

  return (
    <form className="admin-row-wide admin-role-editor" id="model-role" data-testid="model-role" data-role={draft.role} aria-label={`Configura ${label}`} onSubmit={onSubmit}>
      <p className="admin-role-purpose">{purpose}</p>
      {partner && (
        <Callout tone={sameAsPartner ? 'warning' : 'neutral'} role={sameAsPartner ? 'alert' : undefined} title={sameAsPartner ? `Stesso modello del ruolo ${partner.label}` : undefined}>
          <p>
            {sameAsPartner
              ? `${PROVIDER_ROLE_NAMES.exercise_generator} e ${PROVIDER_ROLE_NAMES.solver} devono usare modelli diversi: con questa scelta la preparazione degli esercizi si ferma (independent_models_required). Scegli un altro modello o un altro provider.`
              : `${PROVIDER_ROLE_NAMES.exercise_generator} e ${PROVIDER_ROLE_NAMES.solver} devono usare modelli diversi${partner.configuration ? `: ${partner.label} usa ${partner.configuration.model}.` : '.'}`}
          </p>
        </Callout>
      )}
      <PluginProviderPicker
        choices={pluginProviders}
        value={draft.pluginProvider}
        disabled={busy}
        onChoose={(choice) => setDraft((current) => current && applyPluginProvider(current, choice))}
      />
      <Segmented<ModelProvider>
        id="model-provider"
        label="Provider"
        value={draft.provider}
        options={[{ value: 'openai', label: 'OpenAI' }, { value: 'anthropic', label: 'Anthropic' }, { value: 'openai-compatible', label: 'OpenAI-compatible' }]}
        onChange={onProvider}
        disabled={busy}
      />
      <div className="field-row">
        <Segmented<AccessMode>
          id="model-access-mode"
          label="Modalità di accesso"
          value={draft.accessMode}
          options={accessOptions}
          onChange={onAccessMode}
          disabled={busy}
          hint={accessHint}
        />
        {apiChoice ? (
          <Segmented<ProviderApi>
            id="model-api"
            label="API"
            value={draft.api}
            options={[{ value: 'openai-responses', label: 'Responses' }, { value: 'openai-completions', label: 'Chat Completions' }]}
            onChange={(api) => setDraft((current) => current && { ...applyPluginProvider(current, null), api })}
            disabled={busy}
            hint={draft.provider === 'openai' ? 'Responses è consigliata; l’abbonamento ChatGPT funziona solo con Responses.' : 'Scegli l’API che l’endpoint espone.'}
          />
        ) : (
          <div className="field">
            <span className="admin-field-label">API</span>
            <p className="admin-static-value" id="model-api" data-testid="model-api">{apiLabels[draft.api]}</p>
          </div>
        )}
      </div>
      {draft.provider === 'openai-compatible' && (
        availableEndpoints.length > 0 ? (
          <div className="field">
            <label htmlFor="model-endpoint-credential">Endpoint OpenAI-compatible collegato</label>
            <select
              id="model-endpoint-credential"
              data-testid="model-endpoint-credential"
              value={selectedEndpointCredentialId}
              onChange={(event) => update({ endpointCredentialId: event.target.value, pictures: 'auto' })}
              disabled={busy}
              required
            >
              {draft.pluginProvider && !selectedEndpointCredentialId && <option value="">Scegli un endpoint…</option>}
              {availableEndpoints.map((credential) => (
                <option key={credential.credentialId} value={credential.credentialId}>
                  {providerLabel(credential.provider)} — collegato il {credentialLinkedDateFormatter.format(new Date(credential.linkedAt))} · {credential.credentialId.slice(-8)}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <Callout tone="warning" title="Nessun endpoint compatibile collegato.">
            <p><a href={credentialsHref} data-testid="model-endpoint-credential-link">Collega un endpoint nelle credenziali d’istanza</a>.</p>
          </Callout>
        )
      )}
      {draft.accessMode === 'api_key' && (
        availableApiKeys.length > 0 ? (
          <div className="field">
            <label htmlFor="model-api-key-credential">Chiave API collegata per {PROVIDER_LABELS[draft.provider]}</label>
            <select
              id="model-api-key-credential"
              data-testid="model-api-key-credential"
              value={selectedApiKeyCredentialId}
              onChange={(event) => update({ apiKeyCredentialId: event.target.value })}
              disabled={busy}
              required
            >
              {draft.pluginProvider && !selectedApiKeyCredentialId && <option value="">Scegli una chiave…</option>}
              {availableApiKeys.map((credential) => (
                <option key={credential.credentialId} value={credential.credentialId}>
                  {providerLabel(credential.provider)} — ultime cifre: {credential.lastFour ?? 'non disponibili'} — collegata il {credentialLinkedDateFormatter.format(new Date(credential.linkedAt))}
                </option>
              ))}
            </select>
          </div>
        ) : (
          <Callout tone="warning" title={`Nessuna chiave API collegata per ${PROVIDER_LABELS[draft.provider]}.`}>
            <p><a href={credentialsHref} data-testid="model-api-key-credential-link">Collega una chiave nelle credenziali d’istanza</a>, poi torna qui.</p>
          </Callout>
        )
      )}
      {preset ? (
        <PluginProviderModel
          choice={preset}
          model={draft.model}
          apiLabel={apiLabels[draft.api]}
          accessLabel={accessLabels[draft.accessMode]}
          endpointLabel={selectedEndpoint ? `${providerLabel(selectedEndpoint.provider)} — collegato il ${credentialLinkedDateFormatter.format(new Date(selectedEndpoint.linkedAt))} · ${selectedEndpoint.credentialId.slice(-8)}` : null}
          disabled={busy}
          onModel={(model) => update({ model, pictures: 'auto' })}
        />
      ) : (
        <ModelPicker
          value={draft.model}
          onChange={(model) => update({ model, pictures: 'auto' })}
          models={models}
          loading={catalogLoading}
          disabled={busy}
          defaultModel={defaultModel}
        />
      )}
      {catalogFailed && draft.provider !== 'openai-compatible' && <p className="field-hint">Elenco dei modelli non disponibile ora: scrivi l’id del modello.</p>}
      {draft.role === 'tutor' && <Segmented<Draft['pictures']>
        id="model-notebook-images" label="Immagini del Notebook" value={draft.pictures}
        options={[{ value: 'auto', label: 'Da catalogo' }, { value: 'yes', label: 'Invia immagini' }, { value: 'no', label: 'Solo testo' }]}
        onChange={(pictures) => update({ pictures })} disabled={busy}
        hint="Da catalogo: invia solo le immagini pertinenti se il modello dichiara di poterle leggere. Per un modello visivo fuori catalogo scegli Invia immagini."
      />}
      <Segmented<ReasoningEffort>
        id="model-reasoning-effort"
        label="Impegno di ragionamento"
        value={draft.reasoningEffort}
        options={(Object.keys(effortLabels) as ReasoningEffort[]).map((value) => ({ value, label: effortLabels[value] }))}
        onChange={(reasoningEffort) => update({ reasoningEffort })}
        disabled={busy}
        hint={selectedModel && !selectedModel.reasoning ? 'Questo modello non dichiara il ragionamento: il parametro può essere ignorato.' : 'Più impegno: risposte più accurate, più lente e costose.'}
      />
      <div className="button-row">
        <button
          type="submit"
          data-testid="model-configuration-save"
          disabled={busy || draft.model.trim().length === 0 || missingCredential}
          aria-busy={busy}
          title={missingCredential ? 'Collega prima la credenziale richiesta.' : undefined}
        >
          Salva configurazione per {label}
        </button>
        <button type="button" className="ghost" data-testid="model-configuration-cancel" disabled={busy} onClick={onCancel}>Annulla</button>
      </div>
    </form>
  );
}
