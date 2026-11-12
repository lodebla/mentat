'use client';

import { useEffect, useMemo, useState } from 'react';
import type { Session, TelemetryPreferences } from '@mentat/contract';
import { MentatApiError, MentatClient } from '@mentat/sdk';
import { TelemetrySettings } from '../telemetry-settings';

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

  if (loading) return <main><h1>Preferenze telemetriche</h1><p role="status">Caricamento delle scelte…</p></main>;
  if (!session || !preferences) {
    return <main><h1>Preferenze telemetriche</h1><p role="status">{message}</p><a href="/login">Accedi</a></main>;
  }
  return <TelemetrySettings initial={preferences} onSaved={setPreferences} />;
}
