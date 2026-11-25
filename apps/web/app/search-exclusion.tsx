'use client';

import { useRef, useState } from 'react';
import type { ProjectSnapshot, SetSearchExclusionRequest } from '@mentat/contract';
import { MentatClient, newCommandId } from '@mentat/sdk';

export function SearchExclusion({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const pending = useRef<SetSearchExclusionRequest | null>(null);

  async function save(exclude: boolean) {
    // Retry an unconfirmed command only for the same intention; a different choice is a new command.
    const previous = pending.current;
    const command = previous?.excludeFromOtherProjectsSearch === exclude ? previous : { commandId: newCommandId(), excludeFromOtherProjectsSearch: exclude };
    pending.current = command;
    setBusy(true);
    try {
      await client.setSearchExclusion(snapshot.projectId, command);
      onReload(await client.getProject(snapshot.projectId));
      pending.current = null;
      setMessage('Preferenza salvata.');
    } catch {
      setMessage('Preferenza non confermata. Riprova.');
    } finally { setBusy(false); }
  }

  return <section aria-label={`Ricerca per ${snapshot.topic}`}>
    <label>
      <input type="checkbox" data-testid={`search-exclusion-${snapshot.projectId}`} checked={snapshot.excludeFromOtherProjectsSearch ?? false} disabled={busy} onChange={(event) => void save(event.currentTarget.checked)} />
      Escludi dalla ricerca dagli altri progetti
    </label>
    <p aria-live="polite">{message}</p>
  </section>;
}
