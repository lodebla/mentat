'use client';

import { useEffect, useMemo, useState } from 'react';
import type { Session, TelemetryPreferences } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { TelemetrySettings } from '../telemetry-settings';
import { EmptyState, PageHeader } from '../ui';

export default function TelemetryPage() {
  const client = useMemo(() => new MentatClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [preferences, setPreferences] = useState<TelemetryPreferences | null>(null);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    void client.getSession().then(async (current) => {
      const saved = await client.getTelemetryPreferences();
      if (!active) return;
      setSession(current);
      setPreferences(saved);
    }).catch((error: unknown) => {
      if (!active) return;
      setMessage(error instanceof MentatApiError && error.status === 401
        ? 'Accedi per gestire le scelte telemetriche.'
        : 'Le preferenze telemetriche non sono disponibili.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, [client]);

  if (loading) {
    return (
      <main className="telemetry-page">
        <PageHeader title="Preferenze telemetriche" icon="shield" description="Cosa può lasciare questa istanza, livello per livello." />
        <p role="status" className="visually-hidden">Caricamento delle scelte…</p>
        <div className="telemetry-levels" aria-hidden="true"><span className="skeleton telemetry-skeleton" /><span className="skeleton telemetry-skeleton" /><span className="skeleton telemetry-skeleton" /></div>
      </main>
    );
  }
  if (!session || !preferences) {
    return (
      <main className="telemetry-page">
        <PageHeader title="Preferenze telemetriche" icon="shield" />
        <EmptyState icon="lock" title="Preferenze non disponibili" action={<a className="settings-cta" href="/login">Accedi</a>}>
          <p role="status">{message}</p>
        </EmptyState>
      </main>
    );
  }
  return <TelemetrySettings initial={preferences} onSaved={setPreferences} />;
}
