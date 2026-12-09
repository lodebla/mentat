'use client';

import { useEffect, useState } from 'react';
import type { CostBreakdown, CostProvenance, ModelUse, ProjectCosts, RoleCost, SessionCost } from '@mentat/engine';
import type { ProjectSnapshot } from '@mentat/contract';
import { costSessionTitle } from './cost-session-title';
import { Icon } from './icons';
import { Card, Badge, Disclosure, Spinner } from './ui';
import { KpiTile, RingChart, StackChart, type ChartTone } from './progress-reading';

const roleNames: Record<string, string> = {
  tutor: 'Tutor', reviewer: 'Reviewer', solver: 'Solver', exercise_generator: 'Generatore di esercizi', roadmap_generator: 'Generatore della roadmap',
  artifact_generator: 'Generatore di artefatti', continuity_summary: 'Riassunto di continuità',
};
const provenanceWords: Record<CostProvenance, string> = {
  provider_reported: 'importo comunicato dal provider', catalog_estimate: 'stima da catalogo', subscription_equivalent: 'equivalente a consumo',
  not_executed: 'non eseguita', unavailable: 'non disponibile', unknown: 'non noto',
};
const accessWords = { api_key: 'a consumo', local: 'locale', subscription: 'abbonamento' } as const;
const PROVENANCES = Object.keys(provenanceWords) as CostProvenance[];
/** Legend of a bar: each part's colour beside its words, so no colour is left to guess. */
function Legend({ parts }: { parts: readonly { readonly words: string; readonly value: number; readonly tone: ChartTone }[] }) {
  return <span className="chart-legend">{parts.filter(({ value }) => value > 0).map(({ words, value, tone }) => <span key={words} data-tone={tone}>{words} {value}</span>)}</span>;
}

/** USD as the stores keep it, with no conversion: rounding is presentation only, and a small amount is not shown as zero. */
const usd = (value: number) => `${value.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 6 })} USD`;
const calls = (count: number) => `${count} ${count === 1 ? 'chiamata' : 'chiamate'}`;

/** The calls under each provenance, in words; a provenance without calls is left out. */
const provenanceCounts = (breakdown: CostBreakdown) => PROVENANCES.filter((provenance) => breakdown.byProvenance[provenance] > 0)
  .map((provenance) => `${provenanceWords[provenance]}: ${breakdown.byProvenance[provenance]}`).join('; ');

/**
 * The known total and what it leaves out, never a zero for a cost that is not known: «non noto» for calls without a returned amount or with an uncertain outcome,
 * «non disponibile» for a local model or one without a price, and the count of both as «N chiamate senza costo noto».
 */
function totalWords(breakdown: CostBreakdown): string {
  const { knownTotalUsd, callsWithoutKnownCost, byProvenance } = breakdown;
  const without = `${calls(callsWithoutKnownCost)} senza costo noto`;
  if (knownTotalUsd === null) {
    if (callsWithoutKnownCost === 0) return 'Totale noto: nessun importo.';
    const label = byProvenance.unavailable > 0 && byProvenance.unknown === 0 ? 'non disponibile' : byProvenance.unknown > 0 && byProvenance.unavailable === 0 ? 'non noto' : 'non noto o non disponibile';
    return `Totale noto: ${label}. ${without}, non conteggiate nella somma.`;
  }
  return `Totale noto: ${usd(knownTotalUsd)}${byProvenance.not_executed > 0 && knownTotalUsd === 0 ? ' (richieste non eseguite)' : ''}.${callsWithoutKnownCost > 0 ? ` ${without}, escluse dalla somma.` : ''}`;
}
const subscriptionWords = (breakdown: CostBreakdown) => breakdown.subscriptionEquivalentUsd === null ? ''
  : ` Equivalente a consumo (abbonamento, stima da catalogo: non è una spesa effettiva): ${usd(breakdown.subscriptionEquivalentUsd)}.`;

function tokenWords({ tokens }: CostBreakdown): string {
  if (tokens.callsReporting === 0) return 'Token: nessuno restituito dal provider.';
  const part = (label: string, value: number | null) => `${label} ${value === null ? 'non restituiti' : value.toLocaleString('it-IT')}`;
  return `Token (${calls(tokens.callsReporting)} li hanno restituiti): ${part('input', tokens.input)}, ${part('output', tokens.output)}, ${part('cache in lettura', tokens.cacheRead)}, ${part('cache in scrittura', tokens.cacheWrite)}.`;
}
const modelWords = (use: ModelUse) => `${use.model ?? 'modello sconosciuto'} (pi-ai ${use.piAiVersion ?? 'sconosciuta'}${use.accessMode ? `, ${accessWords[use.accessMode]}` : ''}): ${calls(use.calls)}`;

function RoleLine({ scope, role }: { scope: string; role: RoleCost }) {
  return (
    <li data-testid={`cost-role-${scope}-${role.role}`}>
      <strong>{roleNames[role.role] ?? role.role}</strong>: {calls(role.calls)} ({provenanceCounts(role)}). {totalWords(role)}{subscriptionWords(role)} {tokenWords(role)} Modelli: {role.models.map(modelWords).join('; ')}.
    </li>
  );
}

function CallDetail({ scope, session }: { scope: string; session: SessionCost }) {
  return (
    <details className="disclosure">
      <summary data-testid={`cost-call-detail-${scope}`}><Icon name="chevronRight" /><span>Dettaglio per chiamata</span></summary>
      <div className="disclosure-body table-scroll">
        <table aria-label="Chiamate">
          <thead><tr><th scope="col">Ruolo</th><th scope="col">Modello</th><th scope="col">Esito</th><th scope="col">Provenienza</th><th scope="col">Costo</th></tr></thead>
          <tbody>
            {session.callList.map((call) => (
              <tr key={call.callId}>
                <th scope="row">{roleNames[call.role] ?? call.role}</th>
                <td>{call.model ?? '—'}{call.piAiVersion ? ` (pi-ai ${call.piAiVersion})` : ''}</td>
                <td>{call.status}</td>
                <td>{provenanceWords[call.provenance]}</td>
                <td>{call.usd === null ? (call.provenance === 'unavailable' ? 'non disponibile' : 'non noto') : usd(call.usd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </details>
  );
}

function Group({ title, scope, cost }: { title: string; scope: string; cost: SessionCost }) {
  return (
    <section className="cost-group" aria-label={title} data-testid={`cost-group-${scope}`}>
      <header className="cost-group-head">
        <h4>{title}</h4>
        <Badge>{calls(cost.calls)}</Badge>
      </header>
      <p className="pnl-lede" data-testid={`cost-total-${scope}`}>{calls(cost.calls)} ({provenanceCounts(cost)}). {totalWords(cost)}{subscriptionWords(cost)}</p>
      {cost.roles.length > 0 && (
        <Disclosure summary={`Per ruolo (${cost.roles.length})`}>
          <ul className="pnl-list" aria-label={`Ruoli: ${title}`}>{cost.roles.map((role) => <RoleLine key={role.role} scope={scope} role={role} />)}</ul>
        </Disclosure>
      )}
      <CallDetail scope={scope} session={cost} />
    </section>
  );
}

/**
 * The learner's consumption (I09): per session and role, the known total with the calls that have no known cost counted apart, the provenance of every call and the
 * cache tokens kept separate. Nothing here sets a limit or raises an alarm: the figures are observations. The panel reads again whenever the snapshot sequence moves: every call that settles with a fact does.
 */
export function CostsPanel({ snapshot }: { snapshot: ProjectSnapshot }) {
  const { projectId, topic } = snapshot;
  const [costs, setCosts] = useState<ProjectCosts | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let current = true;
    void fetch(`/api/projects/${projectId}/costs`, { credentials: 'same-origin' })
      .then(async (response) => { if (!response.ok) throw new Error(String(response.status)); return await response.json() as ProjectCosts; })
      .then((value) => { if (current) { setCosts(value); setFailed(false); } }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [projectId, snapshot.asOfSeq]);
  const groups = costs ? [...costs.sessions, costs.outsideSessions] : [];
  const totalCalls = groups.reduce((sum, group) => sum + group.calls, 0);
  const withoutKnownCost = groups.reduce((sum, group) => sum + group.callsWithoutKnownCost, 0);
  const known = groups.filter((group) => group.knownTotalUsd !== null);
  const knownSum = known.length === 0 ? 'nessun importo noto' : usd(known.reduce((sum, group) => sum + group.knownTotalUsd!, 0));
  const outsideCalls = costs?.outsideSessions.calls ?? 0;
  const knownCalls = totalCalls - withoutKnownCost;
  const where = [{ words: 'nelle sessioni', value: totalCalls - outsideCalls, tone: 'accent' }, { words: 'fuori dalle sessioni', value: outsideCalls, tone: 'info' }] as const;
  const why = [
    { words: provenanceWords.unknown, value: groups.reduce((sum, group) => sum + group.byProvenance.unknown, 0), tone: 'muted' },
    { words: provenanceWords.unavailable, value: groups.reduce((sum, group) => sum + group.byProvenance.unavailable, 0), tone: 'info' },
  ] as const;
  return (
    <Card className="costs" label={`Consumo per ${topic}`} testId={`costs-${projectId}`} title="Consumo" as="h3"
      description="Importi in USD, senza conversioni né costo dell’infrastruttura. Una chiamata senza costo noto è contata a parte, mai come zero.">
      {failed && <p role="alert">Il consumo non è disponibile ora.</p>}
      {!costs && !failed && <p className="reading-loading"><Spinner />Consumo in caricamento.</p>}
      {costs && totalCalls > 0 && (
        <div className="kpi-grid">
          <KpiTile label="Chiamate ai modelli" value={String(totalCalls)} caption={<Legend parts={where} />}
            chart={<StackChart parts={where} label={`Chiamate ai modelli: ${where.map(({ words, value }) => `${words} ${value}`).join(', ')}.`} />} />
          <KpiTile label="Somma dei costi noti" value={known.length === 0 ? <span className="kpi-na">{knownSum}</span> : knownSum}
            chart={<RingChart ratio={knownCalls / totalCalls} showPercent label={`Chiamate con costo noto: ${knownCalls} su ${totalCalls}.`} />}
            caption={`${knownCalls} su ${totalCalls} chiamate con costo noto`} />
          <KpiTile label="Chiamate senza costo noto" value={String(withoutKnownCost)}
            caption={withoutKnownCost > 0 ? <>Contate a parte, escluse dalla somma. <Legend parts={why} /></> : undefined}
            chart={why.some(({ value }) => value > 0) ? <StackChart parts={why} label={`Chiamate senza costo noto: ${why.map(({ words, value }) => `${words} ${value}`).join(', ')}.`} /> : undefined} />
        </div>
      )}
      {costs && costs.sessions.length === 0 && costs.outsideSessions.calls === 0 && <p className="pnl-lede">Nessuna chiamata ai modelli registrata per questo progetto.</p>}
      {costs?.sessions.map((session) => (
        <Group key={session.sessionId} scope={session.sessionId} title={session.sessionId === snapshot.preparation?.sessionId ? 'Conversazione con il Tutor durante la preparazione' : costSessionTitle(snapshot.focus.sessions, session.sessionId)} cost={session} />
      ))}
      {costs && costs.outsideSessions.calls > 0 && <Group scope="project" title="Fuori dalle sessioni: preparazione del pool, roadmap e proposte" cost={costs.outsideSessions} />}
    </Card>
  );
}
