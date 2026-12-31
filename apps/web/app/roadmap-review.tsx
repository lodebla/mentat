'use client';

import { useEffect, useState } from 'react';
import type { ProjectSnapshot, RoadmapProgress } from '@mentat/contract';
import { performanceConcepts } from '@mentat/engine';
import { MentatApiError, MentatClient, newCommandId } from '@mentat/sdk';
import { learnerError } from './learner-error';
import { ConceptCodeRefs } from './concept-code-refs';
import { Icon } from './icons';
import { Badge, Callout, Field, fieldHintIds, Spinner, Stat } from './ui';

type Pending = { kind: 'generate'; commandId: string; expectedPerformanceVersion: number; expectedRoadmapVersion?: number; modification?: string } | { kind: 'approve'; commandId: string; expectedVersion: number };
const SENDING = 'Invio della richiesta in corso.';
const GENERATE_PENDING = 'Creazione richiesta; attendo il risultato confermato.';
const APPROVE_PENDING = 'Approvazione inviata; attendo lo stato confermato.';
const SLOW = 'La richiesta sta impiegando più tempo del previsto. Le connessioni potrebbero essere occupate: chiudi le altre schede di Mentat o chiedi all’amministratore di abilitare HTTP/2.';
/** Lines that only say «waiting»: shown until the roadmap they wait for moves, never under the result. */
const WAITING_LINES = new Set([SENDING, GENERATE_PENDING, APPROVE_PENDING, SLOW]);

/** The validator's findings in the learner's language; an unknown code keeps the validator's own sentence. */
const ISSUE_TEXT: Readonly<Record<string, string>> = {
  target_count_outside_recommended_range: 'Obiettivi per nodo fuori dall’intervallo consigliato (3–7)',
  duration_outside_recommended_range: 'Durata fuori dall’intervallo consigliato (20–45 minuti)',
  unused_concept: 'Nodo che non serve a nessuna competenza',
  cycle: 'I prerequisiti formano un ciclo. Controlla i collegamenti di questi nodi',
  performance_without_required_concepts: 'Competenza non coperta da alcun nodo',
  duplicate_normalized_title: 'Titoli di nodo quasi identici',
  unverified_code_reference: 'Riferimento al codice rimosso: non verificato nel repository',
  ambiguous_code_reference_verification: 'Riferimento al codice rimosso: verifica ambigua nel repository',
  invalid_code_reference: 'Riferimento al codice rimosso: il repository non lo conferma',
};

type RoadmapIssue = NonNullable<ProjectSnapshot['roadmap']>['issues'][number];

/** One line per kind of finding, naming the concepts it touches, instead of one identical line per concept. */
export function groupedIssues(issues: readonly RoadmapIssue[], titles: ReadonlyMap<string, string>): { key: string; text: string }[] {
  const groups = new Map<string, { text: string; names: string[]; count: number }>();
  for (const issue of issues) {
    const key = ISSUE_TEXT[issue.code] ? issue.code : `${issue.code}:${issue.message}`;
    const group = groups.get(key) ?? { text: ISSUE_TEXT[issue.code] ?? issue.message, names: [], count: 0 };
    group.count += 1;
    for (const place of issue.affected) {
      const name = place.kind === 'concept' && place.id ? titles.get(place.id) : undefined;
      if (name && !group.names.includes(name)) group.names.push(name);
    }
    groups.set(key, group);
  }
  return [...groups].map(([key, { text, names, count }]) => ({
    key,
    text: names.length > 0 ? `${text}: ${names.join(', ')}.` : count > 1 ? `${text} (×${count}).` : `${text}${/[.!?]$/.test(text) ? '' : '.'}`,
  }));
}

function elapsedWords(seconds: number): string {
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${String(seconds % 60).padStart(2, '0')} s`;
}

/**
 * The wait for a roadmap: what was asked, the draft being written, the checks it must pass, and each discarded draft said as it happens.
 * A generation takes one to three minutes; a spinner alone left the learner unsure whether anything was moving.
 */
function RoadmapWait({ projectId, performances, client }: { projectId: string; performances: number; client: MentatClient }) {
  // The server says how long the generation has run; the seconds between two readings are counted here.
  const [progress, setProgress] = useState<RoadmapProgress | null>(null);
  const [sinceRead, setSinceRead] = useState(0);
  useEffect(() => {
    let live = true;
    const read = () => {
      void client.getRoadmapProgress(projectId)
        .then((value) => { if (live) { setProgress(value); setSinceRead(0); } })
        .catch(() => undefined);
    };
    read();
    const poll = window.setInterval(read, 5_000);
    const tick = window.setInterval(() => setSinceRead((seconds) => seconds + 1), 1_000);
    return () => { live = false; window.clearInterval(poll); window.clearInterval(tick); };
  }, [client, projectId]);
  const elapsed = progress?.elapsedSeconds == null ? null : progress.elapsedSeconds + sinceRead;
  const discarded = progress?.discarded ?? 0;
  const reasons = (progress?.issueCodes ?? []).map((code) => ISSUE_TEXT[code]).filter((text): text is string => text !== undefined);
  return <div className="roadmap-wait" data-testid={`roadmap-wait-${projectId}`}>
    {/* The time ticks beside the status, not inside it: a live region that changes every second would be read aloud every second. */}
    <div className="roadmap-wait-head">
      <p className="setup-progress" role="status"><Spinner />Sto creando la roadmap.</p>
      {elapsed !== null && <span className="roadmap-wait-time" data-testid={`roadmap-wait-time-${projectId}`}>In corso da {elapsedWords(elapsed)}</span>}
    </div>
    <ol className="roadmap-wait-steps">
      <li data-state="done">Richiesta accettata: {performances === 1 ? 'parto dalla competenza confermata' : `parto dalle ${performances} competenze confermate`}.</li>
      {(progress?.reads ?? 0) > 0 && <li data-state="done">Repository: {progress!.reads === 1 ? '1 lettura' : `${progress!.reads} letture`} per ancorare i nodi al codice.</li>}
      <li data-state="now">Scrivo {discarded === 0 ? 'la bozza' : `la bozza ${discarded + 1}`}: nodi, obiettivi e prerequisiti.</li>
      <li data-state="next">Controlli automatici: ogni competenza coperta, nessun ciclo, obiettivi nel numero giusto.</li>
      <li data-state="next">Poi tocca a te: leggi la proposta e approvala.</li>
    </ol>
    {discarded > 0 && <p className="roadmap-wait-note">
      {discarded === 1 ? 'La prima bozza non ha superato i controlli' : `${discarded} bozze non hanno superato i controlli`}
      {reasons.length > 0 && <> ({reasons.join('; ').toLowerCase()})</>}: la sto riscrivendo, non devi fare nulla.
    </p>}
    <p className="setup-meta">Di solito servono da uno a tre minuti. Puoi chiudere la pagina: il lavoro continua e la proposta ti aspetta qui.</p>
  </div>;
}

export function RoadmapReview({ snapshot, client, onReload, hasDraft = false }: {
  snapshot: ProjectSnapshot;
  client: MentatClient;
  onReload: (snapshot: ProjectSnapshot) => void;
  hasDraft?: boolean;
}) {
  const [modification, setModification] = useState('');
  // The command in flight: its button shows the spinner, and every command waits for it.
  const [busy, setBusy] = useState<Pending['kind'] | null>(null);
  const [message, setMessage] = useState('');
  // The roadmap state a «waiting» line was written against: once the roadmap moves (generation started, proposal ready, approved) the line is stale.
  const [waitingOn, setWaitingOn] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const roadmap = snapshot.roadmap;
  const key = `mentat.roadmap-command.${snapshot.projectId}`;
  useEffect(() => {
    const saved = localStorage.getItem(key);
    if (saved) {
      try { setPending(JSON.parse(saved) as Pending); } catch { localStorage.removeItem(key); }
    }
  }, [key]);

  async function send(command: Pending) {
    setBusy(command.kind);
    setWaitingOn(roadmapState);
    setMessage(SENDING);
    const warning = window.setTimeout(() => setMessage(SLOW), 5_000);
    try {
      localStorage.setItem(key, JSON.stringify(command));
      setPending(command);
      if (command.kind === 'generate') {
        await client.generateRoadmap(snapshot.projectId, { commandId: command.commandId, expectedPerformanceVersion: command.expectedPerformanceVersion, ...(command.expectedRoadmapVersion !== undefined ? { expectedRoadmapVersion: command.expectedRoadmapVersion } : {}), ...(command.modification ? { modification: command.modification } : {}) });
        setMessage(GENERATE_PENDING);
      } else {
        await client.approveRoadmap(snapshot.projectId, { commandId: command.commandId, expectedVersion: command.expectedVersion });
        setMessage(APPROVE_PENDING);
      }
      localStorage.removeItem(key);
      setPending(null);
      onReload(await client.getProject(snapshot.projectId));
    } catch (error) {
      if (error instanceof MentatApiError && (error.code === 'stale' || error.code === 'conflict')) {
        localStorage.removeItem(key);
        setPending(null);
        onReload(await client.getProject(snapshot.projectId));
      }
      setWaitingOn(null);
      setMessage(error instanceof MentatApiError ? learnerError(error.code) : error instanceof Error ? error.message : learnerError(null));
    } finally {
      window.clearTimeout(warning);
      setBusy(null);
    }
  }

  async function issue(kind: 'generate' | 'approve') {
    const current = pending ? await client.getProject(snapshot.projectId) : snapshot;
    if (pending) onReload(current);
    const currentRoadmap = current.roadmap;
    if (currentRoadmap?.status === 'approved') {
      localStorage.removeItem(key);
      setPending(null);
      setMessage('La roadmap è già approvata.');
      return;
    }
    if (kind === 'generate') void send({ kind, commandId: newCommandId(), expectedPerformanceVersion: current.performances?.version ?? 0, ...(currentRoadmap ? { expectedRoadmapVersion: currentRoadmap.version } : {}), ...(modification.trim() ? { modification: modification.trim() } : {}) });
    else if (currentRoadmap) void send({ kind, commandId: newCommandId(), expectedVersion: currentRoadmap.version });
  }

  const applied = snapshot.roadmapPatch?.status === 'applied' && snapshot.roadmapPatch.appliedRoadmapVersion === roadmap?.version ? snapshot.roadmapPatch : null;
  const addedConcepts = new Set(applied?.effects.flatMap((effect) => effect.type === 'concept_added' ? [effect.conceptId] : effect.type === 'concepts_split' ? effect.newConceptIds : []) ?? []);
  const addedPerformances = new Set(applied?.effects.flatMap((effect) => effect.type === 'performance_changed' && effect.action === 'added' ? [effect.performanceId] : []) ?? []);
  const proposal = roadmap?.proposal;
  const proposed = roadmap?.status === 'proposed';
  const approved = roadmap?.status === 'approved';
  const roadmapState = `${roadmap?.version ?? 'none'}:${roadmap?.status ?? 'none'}`;
  const feedback = WAITING_LINES.has(message) && waitingOn !== null && waitingOn !== roadmapState ? '' : message;
  const hasPerformances = Boolean(snapshot.performances?.confirmed.length);
  const outdated = proposed && roadmap.performanceVersion !== snapshot.performances?.version;
  const blocked = busy !== null || hasDraft;
  const blocking = roadmap?.issues.some((issue) => issue.severity === 'blocking') ?? false;
  const titleOf = (id: string) => proposal?.concepts.find((concept) => concept.id === id)?.title ?? id;
  const coverage = proposal ? proposal.performances.map((performance) => ({ performance, conceptIds: performanceConcepts(proposal, performance) })) : [];
  const modificationId = `roadmap-modification-${snapshot.projectId}`;
  const concepts = proposal && <ul className="list-rows roadmap-concepts">{proposal.concepts.map((node) => <li key={node.id}>
    <div className="row-main">
      <span className="row-title"><strong>{node.title}</strong></span>
      <span className="row-meta">
        {node.estimatedMinutes} minuti
        {node.prerequisiteIds.length > 0 && <> · Prerequisiti: {node.prerequisiteIds.map(titleOf).join(', ')}</>}
      </span>
      <ConceptCodeRefs codeRefs={node.codeRefs} projectId={snapshot.projectId} />
      <ul className="roadmap-targets">{proposal.targets.filter((target) => target.conceptId === node.id).map((target) => <li key={target.id}>{target.statement}<span className="roadmap-level"> — livello minimo L{target.requiredLevel}</span></li>)}</ul>
    </div>
  </li>)}</ul>;
  // The roadmap waits for the learner once the performances are confirmed, until it is approved.
  const level = !approved && !hasDraft && hasPerformances ? 'active' : undefined;
  return <section className="card setup-step" data-level={level} aria-label={`Roadmap per ${snapshot.topic}`}>
    <header className="card-header">
      <div className="card-heading">
        <h3><span className="setup-step-number" aria-hidden="true">2</span>Roadmap</h3>
        {!roadmap && <p className="card-description">La roadmap: i nodi da imparare, in ordine, per arrivare alle competenze scelte.</p>}
        {proposed && <p className="card-description">Controlla nodi e obiettivi, poi approva o chiedi una modifica.</p>}
      </div>
      <div className="card-actions">
        {/* With the title «Roadmap» the badge reads as the step: «Roadmap: da creare», «in creazione», «da approvare». */}
        {!roadmap ? <Badge>Da creare</Badge>
          : roadmap.status === 'pending' ? <Badge tone="warning" dot>In creazione</Badge>
            : roadmap.status === 'failed' ? <Badge tone="danger" dot>Non riuscita</Badge>
              : proposed ? <Badge tone="accent" dot>Da approvare</Badge>
                : <Badge tone="success" dot>Approvata</Badge>}
      </div>
    </header>
    {roadmap?.status === 'pending' && <RoadmapWait projectId={snapshot.projectId} performances={snapshot.performances?.confirmed.length ?? 0} client={client} />}
    {roadmap?.status === 'failed' && <p role="alert">{learnerError(roadmap.failure)}</p>}
    {roadmap && proposal && <>
      <p className="roadmap-summary">{approved ? 'Roadmap approvata' : 'Roadmap da approvare'}. Durata totale: {proposal.concepts.reduce((sum, node) => sum + node.estimatedMinutes, 0)} minuti.</p>
      <div className="stat-grid">
        <Stat label="Nodi" value={proposal.concepts.length} />
        <Stat label="Obiettivi" value={proposal.targets.length} />
        <Stat label="Competenze coperte" value={`${coverage.filter(({ conceptIds }) => conceptIds.length > 0).length} su ${coverage.length}`} />
      </div>
      {roadmap.issues.length > 0 && <Callout tone="warning" role="status" title="Avvisi"><ul>{groupedIssues(roadmap.issues, new Map(proposal.concepts.map((concept) => [concept.id, concept.title]))).map(({ key, text }) => <li key={key}>{text}</li>)}</ul></Callout>}
      <h4>Nodi e obiettivi</h4>
      {/* The key comes before the list it explains: every objective names its level. */}
      <p className="setup-meta">Livello 2: richiamo e spiegazione diretta. Livello 3: applicazione o rielaborazione.</p>
      {concepts}
      <h4>Copertura delle competenze</h4>
      <ul className="list-rows roadmap-coverage">{coverage.map(({ performance, conceptIds }) => <li key={performance.id}>
        <div className="row-main">
          <span className="row-title">{performance.description}</span>
          {conceptIds.length > 0 && <ol className="roadmap-path">{conceptIds.map((id) => <li key={id} data-new={addedConcepts.has(id) || undefined}>{titleOf(id)}{addedConcepts.has(id) ? ' (nuovo nodo)' : ''}</li>)}</ol>}
        </div>
        <span className="row-actions">
          {conceptIds.length ? <Badge tone="success">{`${conceptIds.length} nodi necessari`}</Badge> : <Badge tone="warning">competenza non coperta</Badge>}
          {addedPerformances.has(performance.id) && <Badge tone="accent">nuova copertura</Badge>}
        </span>
      </li>)}</ul>
      {applied && <Callout tone="success">Copertura aggiornata dalla modifica della roadmap confermata (roadmap versione {applied.appliedRoadmapVersion}). Milestone e accessi già ottenuti restano invariati; i nuovi nodi partono senza evidenze ereditate.</Callout>}
    </>}
    {proposed && <div className="roadmap-change">
      <Field id={modificationId} label="Chiedi una modifica" count={modification.length} max={5000} hint="Descrivi che cosa cambiare: il Tutor propone una nuova versione.">
        <textarea id={modificationId} data-testid={`roadmap-modification-${snapshot.projectId}`} className="setup-textarea" maxLength={5000} value={modification}
          aria-describedby={fieldHintIds(modificationId, { hint: true })} onChange={(event) => setModification(event.target.value)} />
      </Field>
      <div className="actions">
        <button type="button" data-testid={`roadmap-generate-${snapshot.projectId}`} disabled={blocked || !hasPerformances}
          aria-busy={busy === 'generate'} onClick={() => void issue('generate')}>Richiedi modifica</button>
      </div>
    </div>}
    {/* The decision stays in view while the learner reads a long proposal: the approval is the one primary action of the step. */}
    <div className="roadmap-decide" data-sticky={proposed || undefined}>
      <div className="actions">
        {proposed && <>
          <button type="button" className="primary" data-testid={`roadmap-approve-${snapshot.projectId}`} disabled={blocked || blocking || outdated}
            aria-busy={busy === 'approve'} onClick={() => void issue('approve')}><Icon name="check" />Approva roadmap</button>
          <button type="button" className="ghost" data-testid={`roadmap-change-${snapshot.projectId}`} onClick={() => {
            const field = document.getElementById(modificationId);
            field?.scrollIntoView({ block: 'center' });
            field?.focus({ preventScroll: true });
          }}>Voglio cambiare qualcosa</button>
        </>}
        {(!roadmap || roadmap.status === 'failed') && <button type="button" className="primary" data-testid={`roadmap-generate-${snapshot.projectId}`} disabled={blocked || !hasPerformances}
          aria-busy={busy === 'generate'} onClick={() => void issue('generate')}>Crea la roadmap</button>}
        {pending && <button type="button" data-testid={`roadmap-retry-${snapshot.projectId}`} disabled={blocked} onClick={() => void send(pending)}>Ripeti {pending.kind === 'approve' ? 'approvazione' : 'richiesta di creazione'} non confermata</button>}
        <p className="setup-feedback" aria-live="polite">{feedback}</p>
      </div>
      {hasDraft && hasPerformances && <p className="setup-meta">Prima di continuare, conferma le competenze o annulla le modifiche.</p>}
      {!approved && !hasPerformances && <p className="setup-meta">Serve almeno una competenza confermata per creare la roadmap.</p>}
      {!hasDraft && outdated && <p className="setup-meta">Questa roadmap usa le competenze precedenti. Scegli «Richiedi modifica» per aggiornarla.</p>}
      {proposed && blocking && <p className="setup-meta">L’approvazione sarà possibile quando la proposta non avrà impedimenti: chiedi una modifica.</p>}
    </div>
  </section>;
}
