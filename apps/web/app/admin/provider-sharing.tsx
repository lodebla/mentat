'use client';

import { useEffect, useState } from 'react';
import { MentatApiError, type MentatClient } from '@mentat/sdk';
import { Card } from '../ui';

/**
 * SHARE: the administrator's ChatGPT link also serves the accounts that have not linked their own, unless this is turned off.
 * Instance keys and endpoints already serve every account.
 */
export function ProviderSharingSettings({ client }: { readonly client: MentatClient }) {
  const [extended, setExtended] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    client.getProviderSharing()
      .then((sharing) => { if (active) setExtended(sharing.extendToAccounts); })
      .catch(() => { if (active) setMessage('Impossibile leggere l’impostazione.'); });
    return () => { active = false; };
  }, [client]);

  async function change(next: boolean) {
    setBusy(true);
    setMessage('');
    try {
      const saved = await client.setProviderSharing({ extendToAccounts: next });
      setExtended(saved.extendToAccounts);
      setMessage(saved.extendToAccounts
        ? 'Gli account senza un proprio collegamento usano il tuo.'
        : 'Ogni account usa solo il proprio collegamento.');
    } catch (error) {
      setMessage(error instanceof MentatApiError ? error.message : 'Impossibile salvare l’impostazione.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card
      title="Provider per gli altri account"
      testId="provider-sharing"
      description="Chiavi API ed endpoint d’istanza servono già tutti gli account. Questa impostazione riguarda il tuo collegamento ChatGPT personale."
    >
      <label htmlFor="provider-sharing-extend" className="admin-switch-label">
        <input
          id="provider-sharing-extend"
          data-testid="provider-sharing-extend"
          type="checkbox"
          className="switch"
          checked={extended ?? true}
          disabled={busy || extended === null}
          onChange={(event) => void change(event.target.checked)}
        />
        Estendi i provider agli altri account
      </label>
      <p className="admin-note">
        Attiva: un account che non ha collegato il proprio ChatGPT usa il tuo; le sue richieste partono con il tuo account OpenAI e consumano la quota del tuo abbonamento.
        Chi collega il proprio ChatGPT usa sempre il suo.
      </p>
      <p role="status" aria-live="polite">{message}</p>
    </Card>
  );
}
