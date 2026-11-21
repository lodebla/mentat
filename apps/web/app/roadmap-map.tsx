'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ExerciseView, ProjectSnapshot } from '@mentat/contract';
import { layoutRoadmapMap } from '@mentat/engine';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { RoadmapPatchCard } from './roadmap-patch';
import { TutorConversation, type AwayView } from './tutor-conversation';
import { ExercisePanel } from './exercise-panel';
import { providerBusyNotice, type ProvisionalDisplay } from './provisional-state';
import { ExercisePreparationStatus } from './exercise-preparation-status';
import { TestOutPanel } from './assessment-panels';
import { ConceptCodeRefs } from './concept-code-refs';

type Proposal = NonNullable<NonNullable<ProjectSnapshot['roadmap']>['proposal']>;
export type NodeState = { progress: 'non iniziato' | 'in corso' | 'appreso'; availability: 'disponibile' | 'non ancora raccomandato' | 'consigliabile con riserva' | 'aperto con riserva'; mastery: 'non disponibile' | 'da riconfermare' | 'consolidata'; memory: 'non disponibile' | 'da ripassare' | 'consolidata'; recommended: boolean; learnedTargets: number; totalTargets: number };

export function describeMapState(state: NodeState): string {
  return `Progresso storico: ${state.progress}, ${state.learnedTargets} di ${state.totalTargets} obiettivi appresi. Disponibilità: ${state.availability}. Padronanza corrente: ${state.mastery}. Memoria: ${state.memory}. ${state.recommended ? 'Consigliato.' : 'Non consigliato.'}`;
}

type NodeProjection = NonNullable<ProjectSnapshot['focus']>['availability'][number];

/** The state shown for a node, from the learning projection the backend calculated: the UI repeats no rule of its own. */
export function nodeState(projection: NodeProjection | undefined, totalTargets: number): NodeState {
  return {
    progress: projection?.progress === 'learned' ? 'appreso' : projection?.progress === 'learning' ? 'in corso' : 'non iniziato',
    availability: projection?.availability === 'available' ? 'disponibile' : projection?.availability === 'available_relaxed'
      ? projection.isOpen ? 'aperto con riserva' : 'consigliabile con riserva' : 'non ancora raccomandato',
    mastery: (projection?.reconfirmTargetIds.length ?? 0) > 0 ? 'da riconfermare' : 'non disponibile', memory: 'non disponibile',
    recommended: projection?.availability === 'available_relaxed' && !projection.isOpen,
    learnedTargets: projection?.learnedTargetCount ?? 0, totalTargets: projection?.targetCount ?? totalTargets,
  };
}

/** The statement of a target of an archived node: removed with the node (archive) or transferred by a split or merge (active structure). */
export function archivedTargetStatement(proposal: Pick<Proposal, 'targets' | 'archivedTargets'>, targetId: string): string {
  return proposal.archivedTargets?.find((archived) => archived.target.id === targetId)?.target.statement
    ?? proposal.targets.find((target) => target.id === targetId)?.statement ?? targetId;
}

export function Graph({ proposal, selected, onSelect, states, compact, changes }: { proposal: Proposal; selected: string; onSelect: (id: string) => void; states: Record<string, NodeState>; compact?: boolean; changes?: Record<string, string> }) {
  const graph = useMemo(() => layoutRoadmapMap(proposal.concepts), [proposal]);
  const [showHidden, setShowHidden] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const width = Math.max(300, ...graph.nodes.map((node) => node.row * 230 + 220));
  const height = Math.max(220, ...graph.nodes.map((node) => node.level * 240 + 220));
  useEffect(() => {
    const node = graph.nodes.find((item) => item.id === selected);
    const element = viewport.current;
    if (node && element) { element.scrollLeft = node.row * 230 + 100 - element.clientWidth / 2; element.scrollTop = node.level * 240 + 90 - element.clientHeight / 2; }
  }, [graph, selected]);
  const positions = new Map(graph.nodes.map((node) => [node.id, { x: node.row * 230 + 110, y: node.level * 240 + 100 }]));
  return <section aria-label={compact ? 'Mappa ridotta' : 'Mappa del percorso'}>
    {!compact && <label><input type="checkbox" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} /> Mostra archi nascosti</label>}
    <p>Trascina la mappa per esplorare; usa Tab per scegliere un nodo.</p>
    <div className="roadmap-viewport" ref={viewport} tabIndex={0} aria-label="Area navigabile della mappa" onKeyDown={(event) => { const offsets: Record<string, [number, number]> = { ArrowLeft: [-100, 0], ArrowRight: [100, 0], ArrowUp: [0, -100], ArrowDown: [0, 100] }; const offset = offsets[event.key]; if (offset && event.target === event.currentTarget) { event.preventDefault(); event.currentTarget.scrollBy(offset[0], offset[1]); } }} onPointerDown={(event) => { if (event.target !== event.currentTarget && !(event.target instanceof SVGElement)) return; drag.current = { x: event.clientX, y: event.clientY, left: event.currentTarget.scrollLeft, top: event.currentTarget.scrollTop }; event.currentTarget.setPointerCapture(event.pointerId); }} onPointerMove={(event) => { if (drag.current) { event.currentTarget.scrollLeft = drag.current.left - event.clientX + drag.current.x; event.currentTarget.scrollTop = drag.current.top - event.clientY + drag.current.y; } }} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
      <div style={{ position: 'relative', width, height }}>
        <svg aria-hidden="true" width={width} height={height} style={{ position: 'absolute', inset: 0 }}>
          <defs><marker id={compact ? 'arrow-small' : 'arrow-full'} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="currentColor" /></marker></defs>
          {graph.edges.filter((edge) => showHidden || !edge.hidden).map((edge) => { const from = positions.get(edge.from)!; const to = positions.get(edge.to)!; return <line key={`${edge.from}-${edge.to}`} data-testid={edge.hidden ? 'hidden-edge' : 'edge'} x1={from.x} y1={from.y + 80} x2={to.x} y2={to.y - 80} stroke="currentColor" strokeDasharray={edge.hidden ? '5 4' : undefined} markerEnd={`url(#${compact ? 'arrow-small' : 'arrow-full'})`} />; })}
        </svg>
        {graph.nodes.map((node) => { const concept = proposal.concepts.find((item) => item.id === node.id)!; const state = states[node.id]!; const change = changes?.[node.id]; return <button type="button" key={node.id} className="roadmap-node" data-availability={state.availability} aria-pressed={selected === node.id} aria-label={`${concept.title}. ${change ? `Anteprima: ${change}.` : describeMapState(state)}`} onClick={() => onSelect(node.id)} style={{ left: node.row * 230 + 10, top: node.level * 240 + 20 }}><strong>{concept.title}</strong>{change ? <span>Anteprima: {change}</span> : <><span>{state.progress}{state.progress !== 'appreso' && ` · ${state.availability}`}</span><span>{state.learnedTargets}/{state.totalTargets} obiettivi appresi</span><progress max={Math.max(1, state.totalTargets)} value={state.learnedTargets} aria-hidden="true" />{state.recommended && <span>→ Consigliato</span>}<span>● Padronanza: {state.mastery}</span><span>● Memoria: {state.memory}</span></>}</button>; })}
      </div>
    </div>
  </section>;
}

/** Every administration whose evaluation failed and was never resumed. */
export function resumableEvaluations(snapshot: ProjectSnapshot): readonly ExerciseView[] {
  const views = new Map<string, ExerciseView>();
  for (const session of snapshot.focus.sessions) for (const activity of session.activities) views.set(activity.exerciseId, activity);
  for (const exercise of snapshot.exercises ?? []) views.set(exercise.exerciseId, exercise);
  return [...views.values()].filter((view) => view.phase === 'error');
}

export function RoadmapMap({ snapshot, provisionals, client, onReload, onChoose, resume, away, onFollow }: { away: AwayView | null; onFollow: (stale: boolean) => void; snapshot: ProjectSnapshot; provisionals: readonly ProvisionalDisplay[]; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void; onChoose: (nodeId: string, access: 'recommendation' | 'learner_request') => Promise<string>; resume?: { readonly exerciseId: string; readonly nonce: number } | null }) {
  const proposal = snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal : undefined;
  const active = snapshot.focus.sessions.find((session) => session.sessionId === snapshot.focus.activeSessionId)?.nodeId;
  const initial = proposal?.concepts.find((node) => node.id === active)?.id ?? proposal?.concepts.find((node) => node.prerequisiteIds.length === 0)?.id ?? proposal?.concepts[0]?.id ?? '';
  const [selected, setSelected] = useState(initial);
  const [view, setView] = useState<'project' | 'study' | 'map' | 'detail' | 'resume'>('project');
  const [resuming, setResuming] = useState<{ exerciseId: string; back: 'project' | 'detail'; archived?: boolean } | null>(null);
  const [origin, setOrigin] = useState<'project' | 'study'>('project');
  const [detailBack, setDetailBack] = useState<'map' | 'project'>('map');
  // The modal makes the dashboard status unreachable, so node-change outcomes are shown here.
  const [choice, setChoice] = useState<{ busy: boolean; message: string }>({ busy: false, message: '' });
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (view !== 'project' && dialog.current && !dialog.current.open) dialog.current.showModal(); }, [view]);
  useEffect(() => { setSelected(initial); }, [initial]);
  useEffect(() => {
    if (!resume) return;
    setResuming({ exerciseId: resume.exerciseId, back: 'project' });
    setView('resume');
  }, [resume]);
  useEffect(() => { setChoice({ busy: false, message: '' }); }, [selected, view]);
  if (!proposal) return null;
  const preview = snapshot.roadmapPatch?.status === 'proposed' ? snapshot.roadmapPatch.preview : null;
  const changes: Record<string, string> = {};
  if (preview) {
    for (const item of preview.concepts) {
      const original = proposal.concepts.find((concept) => concept.id === item.id);
      if (!original) changes[item.id] = 'nodo aggiunto';
      else if (JSON.stringify(original) !== JSON.stringify(item) || JSON.stringify(proposal.targets.filter((target) => target.conceptId === item.id)) !== JSON.stringify(preview.targets.filter((target) => target.conceptId === item.id))) changes[item.id] = 'nodo modificato';
    }
    for (const item of proposal.concepts) if (!preview.concepts.some((concept) => concept.id === item.id)) changes[item.id] = 'nodo archiviato';
  }
  const displayed: Proposal = preview ? { ...preview, concepts: [...preview.concepts, ...proposal.concepts.filter((item) => changes[item.id] === 'nodo archiviato').map((item) => ({ ...item, prerequisiteIds: [] }))] } : proposal;
  const states = Object.fromEntries(displayed.concepts.map((item) => [item.id, nodeState(
    snapshot.focus.availability.find((entry) => entry.conceptId === item.id), displayed.targets.filter((target) => target.conceptId === item.id).length,
  )]));
  const node = displayed.concepts.find((item) => item.id === selected);
  const activeNode = proposal.concepts.find((item) => item.id === selected);
  const openMap = (from: 'project' | 'study') => { setOrigin(from); setView('map'); };
  const resumable = resumableEvaluations(snapshot);
  const nodeResumable = node ? resumable.filter((exercise) => displayed.targets.some((target) => target.conceptId === node.id && target.id === exercise.targetId)) : [];
  const openResume = (exerciseId: string, back: 'project' | 'detail') => { setResuming({ exerciseId, back }); setView('resume'); };
  const resumed = resuming ? (snapshot.exercises ?? []).find((exercise) => exercise.exerciseId === resuming.exerciseId)
    ?? snapshot.focus.sessions.flatMap((session) => session.activities).find((activity) => activity.exerciseId === resuming.exerciseId) : undefined;
  const resumeList = (exercises: readonly ExerciseView[], back: 'project' | 'detail') => <ul>{exercises.map((exercise) => <li key={exercise.exerciseId}>
    <button type="button" data-testid={`resume-evaluation-${exercise.exerciseId}`} onClick={() => openResume(exercise.exerciseId, back)}>Riprendi la valutazione: {exercise.item?.prompt ?? exercise.exerciseId}</button>
  </li>)}</ul>;
  return <>
    {view === 'project' && <div>{snapshot.roadmapPatch && <button type="button" onClick={() => setView('study')}>Patch in attesa — apri la proposta {snapshot.roadmapPatch.version}</button>} <button type="button" onClick={() => setView('study')}>Apri conversazione</button> <button type="button" onClick={() => openMap('project')}>Apri mappa</button>
      <ul aria-label="Nodi del percorso">{proposal.concepts.map((item) => <li key={item.id}><button type="button" onClick={() => { setSelected(item.id); setDetailBack('project'); setView('detail'); }}>{item.title}: {states[item.id]!.availability}</button></li>)}</ul>
      {(snapshot.roadmap?.proposal?.archivedConcepts?.length ?? 0) > 0 && <section aria-label="Archiviati"><h3>Archiviati</h3><p>Nodi tolti dal percorso attivo: restano consultabili con i loro obiettivi e le prove già fatte, ma non entrano nelle nuove attività.</p><ul>{snapshot.roadmap!.proposal!.archivedConcepts!.map((entry) => <li key={entry.concept.id}><strong>{entry.concept.title}</strong> (archiviato il {new Date(entry.archivedAt).toLocaleDateString('it-IT')})<ul>{entry.targetIds.map((targetId) => {
        // Outcomes of archived nodes stay consultable and contestable through the same panel; no new activity starts here.
        const trials = (snapshot.exercises ?? []).filter((exercise) => exercise.targetId === targetId && exercise.phase === 'evaluated');
        return <li key={targetId}>{archivedTargetStatement(snapshot.roadmap!.proposal!, targetId)}: {trials.length === 1 ? '1 prova valutata' : `${trials.length} prove valutate`}{trials.length > 0 && <ul>{trials.map((exercise) => <li key={exercise.exerciseId}>
          <button type="button" data-testid={`archived-outcome-${exercise.exerciseId}`} onClick={() => { setResuming({ exerciseId: exercise.exerciseId, back: 'project', archived: true }); setView('resume'); }}>Apri l’esito: {exercise.item?.prompt ?? exercise.exerciseId}</button>
        </li>)}</ul>}</li>;
      })}</ul></li>)}</ul></section>}
      {resumable.length > 0 && <section aria-label="Valutazioni da riprendere" data-testid="evaluations-to-resume"><h3>{resumable.length} {resumable.length === 1 ? 'valutazione' : 'valutazioni'} da riprendere</h3>{resumeList(resumable, 'project')}</section>}
    </div>}
    {view !== 'project' && <dialog ref={dialog} className="roadmap-screen" aria-label="Vista del percorso" onCancel={(event) => { event.preventDefault(); setView(view === 'detail' ? detailBack : view === 'map' ? origin : view === 'resume' ? resuming?.back ?? 'project' : 'project'); }}>
      {view === 'resume' && <><button type="button" onClick={() => setView(resuming?.back ?? 'project')}>Indietro</button><h2>{resuming?.archived ? 'Esito di un nodo archiviato' : 'Valutazione da riprendere'}</h2>{resumed
        ? <ExercisePanel key={resumed.exerciseId} exercise={resumed} client={client} providerBusy={providerBusyNotice(provisionals, 'workId' in resumed ? resumed.workId : undefined)} />
        : <p>Questa valutazione non è più disponibile.</p>}</>}
      {view === 'study' && <><button type="button" onClick={() => setView('project')}>Indietro al progetto</button><div className="roadmap-study"><section><TutorConversation snapshot={snapshot} provisionals={provisionals} away={away} onFollow={onFollow} />{proposal.targets.filter((target) => target.conceptId === active).map((target) => <div key={target.id}>{([1, 2, 3] as const).map((level) => <ExercisePreparationStatus key={level} snapshot={snapshot} targetId={target.id} level={level} client={client} onReload={onReload} />)}</div>)}<RoadmapPatchCard snapshot={snapshot} client={client} onReload={onReload} /><button type="button" onClick={() => openMap('study')}>Percorso</button></section><aside className="roadmap-mini"><Graph proposal={displayed} selected={selected} onSelect={(id) => { setSelected(id); openMap('study'); }} states={states} changes={changes} compact /></aside></div></>}
      {(view === 'map' || view === 'detail') && <><button type="button" onClick={() => setView(view === 'detail' ? detailBack : origin)}>Indietro</button><h2>{view === 'map' ? 'Mappa del percorso' : 'Dettaglio del nodo'}</h2>{preview && <p>Anteprima della patch: le modifiche non sono applicate alla roadmap.</p>}{view === 'map' && <><Graph proposal={displayed} selected={selected} onSelect={(id) => { setSelected(id); setDetailBack('map'); setView('detail'); }} states={states} changes={changes} /><section><h3>Legenda</h3><p>Il bordo indica la disponibilità; il testo distingue progresso storico e stato attuale. La freccia segnala il nodo consigliato. Le linee tratteggiate sono archi nascosti.</p></section></>}{node && <section><h3>{node.title}</h3>{changes[node.id] && <p>Anteprima: {changes[node.id]}.</p>}{activeNode && <p>{describeMapState(states[node.id]!)}</p>}<h4>{activeNode ? 'Prerequisiti effettivi' : 'Prerequisiti proposti'}</h4>{(activeNode ?? node).prerequisiteIds.length ? <ul>{(activeNode ?? node).prerequisiteIds.map((id) => {
        const prerequisite = snapshot.focus.availability.find((item) => item.conceptId === node.id)?.prerequisites.find((item) => item.conceptId === id);
        return <li key={id}><span>{displayed.concepts.find((item) => item.id === id)?.title ?? id}</span>{prerequisite && <p>{prerequisite.targetCount} target totali; {prerequisite.attemptedTargetCount} distinti affrontati; {prerequisite.learnedTargetCount} appresi; soglia richiesta: {prerequisite.requiredLearnedTargetCount}.{prerequisite.pretestClassification && ` Pretest: ${prerequisite.pretestClassification}.`}</p>}</li>;
      })}</ul> : <p>Nessun prerequisito.</p>}<h4>Obiettivi</h4><ul>{(changes[node.id] === 'nodo archiviato' ? proposal.targets : displayed.targets).filter((target) => target.conceptId === node.id).map((target) => <li key={target.id}>{target.statement}</li>)}</ul>
      <ConceptCodeRefs codeRefs={node.codeRefs} projectId={snapshot.projectId} />
      {activeNode && <TestOutPanel snapshot={snapshot} conceptId={node.id} provisionals={provisionals} client={client} onReload={onReload} />}
      {nodeResumable.length > 0 && <><h4>Valutazioni da riprendere</h4>{resumeList(nodeResumable, 'detail')}</>}
      {activeNode && proposal.targets.filter((target) => target.conceptId === node.id).map((target) => <div key={target.id}>
        <button type="button" disabled={choice.busy} onClick={() => {
          setChoice({ busy: true, message: '' });
          void client.administerExercise(snapshot.projectId, { commandId: newCommandId(), targetId: target.id, level: target.requiredLevel, testOut: true })
            .then(() => client.getProject(snapshot.projectId)).then(onReload)
            .then(() => setChoice({ busy: false, message: '' }))
            .catch((error: unknown) => setChoice({ busy: false, message: error instanceof MentatApiError && error.details && 'conflictType' in error.details && error.details.conflictType === 'exercise_answer_required'
              ? 'Hai già una prova aperta: rispondi prima a quella.' : 'Verifica non disponibile. Puoi continuare con la chat.' }));
        }}>Verifica questo obiettivo: {target.statement}</button>
        <ExercisePreparationStatus snapshot={snapshot} targetId={target.id} level={target.requiredLevel} client={client} onReload={onReload} />
        {snapshot.exercises?.filter((exercise) => exercise.targetId === target.id && !exercise.sessionId && exercise.exerciseId !== snapshot.testOut?.currentExerciseId && exercise.exerciseId !== snapshot.pretest?.currentExerciseId).slice(-1).map((exercise) => <ExercisePanel key={exercise.exerciseId} exercise={exercise} client={client} providerBusy={providerBusyNotice(provisionals, 'workId' in exercise ? exercise.workId : undefined)} />)}
      </div>)}
      {snapshot.focus.access.filter((grant) => grant.conceptId === node.id && grant.mode === 'relaxed').map((grant) => <p key={grant.requestId}>Accesso con riserva: {grant.reasons.map((reason) => `${proposal.concepts.find((item) => item.id === reason.prerequisiteId)?.title ?? reason.prerequisiteId}: ${reason.reason === 'learner_request' ? 'scelta del learner' : reason.reason === 'first_pass' ? 'prima esplorazione' : 'pretest'} (${reason.attemptedTargetCount}/${reason.targetCount} affrontati, ${reason.learnedTargetCount}/${reason.requiredLearnedTargetCount} appresi)`).join('; ')}.</p>)}
      {activeNode && <><button type="button" disabled={choice.busy} onClick={() => {
        if (node.id === active) { setView('study'); return; }
        setChoice({ busy: true, message: '' });
        void onChoose(node.id, states[node.id]!.availability === 'non ancora raccomandato' ? 'learner_request' : 'recommendation').then((message) => setChoice({ busy: false, message }));
      }}>{states[node.id]!.availability === 'non ancora raccomandato' ? 'Prosegui comunque' : 'Studia questo nodo'}</button><p role="status" aria-live="polite">{choice.busy ? 'Cambio del nodo in corso…' : choice.message}</p></>}</section>}</>}
    </dialog>}
  </>;
}
