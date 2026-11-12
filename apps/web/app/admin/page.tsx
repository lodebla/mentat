'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type {
  AdminAccount,
  CredentialMetadata,
  CredentialVaultStatus,
  PublicAuthConfiguration,
  Session,
} from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';

export default function AdminPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [configuration, setConfiguration] = useState<PublicAuthConfiguration | null>(null);
  const [accounts, setAccounts] = useState<readonly AdminAccount[]>([]);
  const [instanceCredentials, setInstanceCredentials] = useState<readonly CredentialMetadata[]>([]);
  const [vaultStatus, setVaultStatus] = useState<CredentialVaultStatus | null>(null);
  const [credentialKind, setCredentialKind] = useState<'provider_api_key' | 'provider_endpoint'>('provider_api_key');
  const [provider, setProvider] = useState('openai');
  const [credentialValue, setCredentialValue] = useState('');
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
      if (authConfig.deploymentMode === 'self-hosted') setAccounts(await client.listAccounts());
    }).catch(() => {
      if (active) setMessage('Accedi con un account amministratore per gestire questa istanza.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [client]);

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
      await client.saveInstanceCredential({ kind: credentialKind, provider, value: credentialValue });
      setCredentialValue('');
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
    return <main><h1>Amministrazione</h1><p role="status">{message || 'Accedi con un account amministratore per gestire questa istanza.'}</p><a href="/">Torna a Mentat</a></main>;
  }

  return (
    <main>
      <h1>Amministrazione dell’istanza</h1>
      <p>Accesso effettuato come {session.email}. Questa schermata mostra configurazione e account, non i contenuti o i progressi dei learner.</p>
      <p><a href="/account">Account e accessi personali</a></p>
      <h2>Credenziali d’istanza</h2>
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
              <button type="button" disabled={busy} onClick={() => void recoverMasterKey('reload')}>Ricarica il file ripristinato</button>
              <button type="button" disabled={busy} onClick={() => void recoverMasterKey('discard')}>Scarta le credenziali e genera una nuova chiave</button>
            </>
          )}
          {vaultStatus.keyState === 'ready' && (
            <button type="button" disabled={busy || vaultStatus.rotationInProgress} onClick={() => void rotateMasterKey()}>
              {vaultStatus.rotationInProgress ? 'Rotazione in corso' : 'Ruota la chiave master'}
            </button>
          )}
          <button type="button" disabled={busy} onClick={() => void refreshCredentials()}>Aggiorna stato</button>
        </section>
      )}
      <form onSubmit={saveInstanceCredential}>
        <label htmlFor="instance-credential-kind">Tipo</label>
        <select
          id="instance-credential-kind"
          name="kind"
          value={credentialKind}
          onChange={(event) => setCredentialKind(event.target.value as 'provider_api_key' | 'provider_endpoint')}
          disabled={busy || vaultStatus?.keyState !== 'ready'}
        >
          <option value="provider_api_key">Chiave API provider</option>
          <option value="provider_endpoint">Endpoint provider</option>
        </select>
        <label htmlFor="instance-credential-provider">Provider</label>
        <input id="instance-credential-provider" value={provider} onChange={(event) => setProvider(event.target.value)} required maxLength={64} disabled={busy || vaultStatus?.keyState !== 'ready'} />
        <label htmlFor="instance-credential-value">Credenziale</label>
        <input
          id="instance-credential-value"
          type="password"
          autoComplete="new-password"
          value={credentialValue}
          onChange={(event) => setCredentialValue(event.target.value)}
          required
          disabled={busy || vaultStatus?.keyState !== 'ready'}
        />
        <button type="submit" disabled={busy || vaultStatus?.keyState !== 'ready'}>Salva credenziale cifrata</button>
      </form>
      {instanceCredentials.length === 0 ? <p>Nessuna credenziale d’istanza collegata.</p> : (
        <ul>
          {instanceCredentials.map((credential) => (
            <li key={credential.credentialId}>
              <strong>{credential.provider}</strong> — {credential.kind} — ultime cifre: {credential.lastFour ?? 'non disponibili'} — collegata il {new Intl.DateTimeFormat('it-IT', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(credential.linkedAt))}
              {' — '}<button type="button" disabled={busy} onClick={() => void removeInstanceCredential(credential.credentialId)}>Scollega</button>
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
      <h2>Crea un account learner</h2>
      <form method="post" onSubmit={submit}>
        <label htmlFor="account-email">Email</label>
        <input id="account-email" name="email" type="email" value={email} onChange={(event) => setEmail(event.target.value)} required autoComplete="email" />
        {configuration.usernameLoginEnabled && (
          <>
            <label htmlFor="account-username">Nome utente (opzionale)</label>
            <input id="account-username" name="username" value={username} onChange={(event) => setUsername(event.target.value)} autoComplete="username" minLength={3} maxLength={32} pattern="[A-Za-z0-9][A-Za-z0-9_.-]{2,31}" />
          </>
        )}
        <label htmlFor="account-password">Password iniziale (almeno 12 caratteri)</label>
        <input id="account-password" name="password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} required minLength={12} autoComplete="new-password" />
        <label htmlFor="account-birth-year">Anno di nascita (raccogliamo solo l’anno)</label>
        <input
          id="account-birth-year"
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
            name="isTest"
            type="checkbox"
            checked={isTest}
            onChange={(event) => setIsTest(event.target.checked)}
          />
          Account di prova (fissato alla creazione, escluso da Qualità, Contenuti e metriche)
        </label>
        <button type="submit" disabled={busy}>Crea account</button>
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
                <> — <button type="button" disabled={busy} onClick={() => void resendVerification(account)}>Invia link di verifica</button></>
              )}
              {' — '}
              <button
                type="button"
                disabled={busy}
                onClick={() => void changeAccountStatus(account, !account.active)}
              >
                {account.active ? 'Disattiva account' : 'Riattiva account'}
              </button>

              <button
                type="button"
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
      <a href="/">Torna a Mentat</a>
      <a href="/telemetry">Preferenze telemetriche dell’istanza</a>
    </main>
  );
}
