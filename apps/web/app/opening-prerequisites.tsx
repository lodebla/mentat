'use client';

import { useEffect, useState } from 'react';
import type { OpeningPrerequisitesReading } from '../../../packages/instance/src/opening-prerequisites';
import { Badge, Disclosure, type Tone } from './ui';

const STATE_TONES: Record<string, Tone> = { verificato: 'success', 'in verifica': 'info', 'non verificato': 'warning' };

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

  const verified = reading?.available ? reading.prerequisites.filter((prerequisite) => prerequisite.state === 'verificato').length : 0;
  return (
    <section aria-labelledby="opening-prerequisites-title" data-testid="opening-prerequisites" className="card admin-prerequisites">
      <header className="card-header">
        <div className="card-heading">
          <h2 id="opening-prerequisites-title">Prerequisiti di apertura</h2>
          <p className="card-description">In sola lettura: nessuna soglia delle metriche abilita l’apertura ad altri learner.</p>
        </div>
        {reading?.available && <Badge tone={verified === reading.prerequisites.length ? 'success' : 'warning'}>{verified} di {reading.prerequisites.length} verificati</Badge>}
      </header>
      <Disclosure summary="Come leggere questo elenco">
        <p>
          Prerequisiti dichiarati prima di aprire Mentat ad altri learner. Lo stato operativo dell’istanza non autorizza l’apertura: un
          prerequisito non verificato resta tale finché non c’è un’evidenza.
        </p>
        {reading?.available && <p>Fonte: {reading.source}.</p>}
      </Disclosure>
      {failed && <p role="alert">L’elenco dei prerequisiti non è disponibile ora.</p>}
      {!reading && !failed && <p className="muted">Elenco dei prerequisiti in caricamento.</p>}
      {reading && !reading.available && <p role="alert">L’elenco dei prerequisiti ({reading.source}) non si trova in questa installazione: nessun prerequisito risulta verificato.</p>}
      {reading?.available && (
        <ul className="list-rows">
          {reading.prerequisites.map((prerequisite) => (
            <li key={prerequisite.name}>
              <div className="row-main">
                <span className="row-title">{prerequisite.name}</span>
                {prerequisite.note && <span className="row-meta">{prerequisite.note}</span>}
                <Disclosure summary="Evidenze e verifica" className="admin-row-disclosure">
                  <dl className="kv">
                    <dt>Evidenze (materiale, non verifiche)</dt>
                    <dd>{prerequisite.evidence.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)').replaceAll('`', '') || 'nessuna'}</dd>
                    <dt>Verifica</dt>
                    <dd>{/^(—|-|)$/.test(prerequisite.verification) ? 'nessuna' : prerequisite.verification.replaceAll('`', '')}</dd>
                  </dl>
                </Disclosure>
              </div>
              {' '}<Badge tone={STATE_TONES[prerequisite.state] ?? 'neutral'}>{prerequisite.state}</Badge>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
