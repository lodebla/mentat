'use client';

import { useEffect, useState } from 'react';
import type { OpeningPrerequisitesReading } from '../../../packages/instance/src/opening-prerequisites';

/**
 * I24: the prerequisites for opening Mentat to other learners, as declared in `docs/opening-prerequisites.md`. Read-only: no control,
 * no threshold, no switch; each state is a word, and an unverified prerequisite stays so.
 */
export function OpeningPrerequisitesPanel() {
  const [reading, setReading] = useState<OpeningPrerequisitesReading | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    void fetch('/api/admin/opening-prerequisites', { credentials: 'same-origin' })
      .then(async (response) => { if (!response.ok) throw new Error(String(response.status)); return await response.json() as OpeningPrerequisitesReading; })
      .then((value) => { if (current) setReading(value); }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, []);

  return (
    <section aria-labelledby="opening-prerequisites-title" data-testid="opening-prerequisites">
      <h2 id="opening-prerequisites-title">Prerequisiti di apertura</h2>
      <p>
        Prerequisiti dichiarati prima di aprire Mentat ad altri learner, in sola lettura. Nessuna soglia delle metriche abilita l’apertura e
        lo stato operativo dell’istanza non la autorizza: un prerequisito non verificato resta tale finché non c’è un’evidenza.
      </p>
      {failed && <p role="alert">L’elenco dei prerequisiti non è disponibile ora.</p>}
      {!reading && !failed && <p>Elenco dei prerequisiti in caricamento.</p>}
      {reading && !reading.available && <p role="alert">L’elenco dei prerequisiti ({reading.source}) non si trova in questa installazione: nessun prerequisito risulta verificato.</p>}
      {reading?.available && (
        <>
          <p>Fonte: {reading.source}.</p>
          <ul>
            {reading.prerequisites.map((prerequisite) => (
              <li key={prerequisite.name}>
                <strong>{prerequisite.name}</strong>: {prerequisite.state}.{prerequisite.note ? ` ${prerequisite.note}` : ''} Evidenze (materiale, non verifiche): {prerequisite.evidence.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)').replaceAll('`', '') || 'nessuna'} Verifica: {/^(—|-|)$/.test(prerequisite.verification) ? 'nessuna' : prerequisite.verification.replaceAll('`', '')}.
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
