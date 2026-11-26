'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { EndSessionRequest, ExerciseView, NextNodeRequest, ProjectSnapshot, ReviewPlanView, SessionClosure } from '@mentat/contract';
import { layoutRoadmapMap, recommendedNextNodes } from '@mentat/engine';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { RoadmapPatchCard } from './roadmap-patch';
import { TutorConversation, type AwayView } from './tutor-conversation';
import { ExercisePanel } from './exercise-panel';
import { providerBusyNotice, type ProvisionalDisplay } from './provisional-state';
import { ExercisePreparationStatus } from './exercise-preparation-status';
import { TestOutPanel } from './assessment-panels';
import { ReturnPlanPrompt, useReturnPlanGate } from './return-plan';
import { ConceptCodeRefs } from './concept-code-refs';
import { LeaveExerciseDialog } from './leave-exercise-dialog';
import { SessionClosureCard, SessionMenu } from './session-closure';

type Proposal = NonNullable<NonNullable<ProjectSnapshot['roadmap']>['proposal']>;
export type NodeState = { progress: 'non iniziato' | 'in corso' | 'appreso'; availability: 'disponibile' | 'non ancora raccomandato' | 'consigliabile con riserva' | 'aperto con riserva'; mastery: 'non disponibile' | 'da riconfermare' | 'consolidata'; memory: 'non disponibile' | 'da ripassare' | 'consolidata'; recommended: boolean; learnedTargets: number; totalTargets: number };

export function describeMapState(state: NodeState): string {
  return `Progresso storico: ${state.progress}, ${state.learnedTargets} di ${state.totalTargets} obiettivi appresi. Disponibilità: ${state.availability}. Padronanza corrente: ${state.mastery}. Memoria: ${state.memory}. ${state.recommended ? 'Consigliato.' : 'Non consigliato.'}`;
}

/** Outcomes concluded on a node's suspended sessions, by node: a discreet mark, never an announcement. */
export function outcomesToSee(snapshot: ProjectSnapshot): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const session of snapshot.focus.sessions) {
    if (session.kind === 'study' && session.outcomesToSee) counts[session.nodeId] = (counts[session.nodeId] ?? 0) + session.outcomesToSee.length;
  }
  return counts;
}

export function outcomesWords(count: number): string {
  return `${count} ${count === 1 ? 'esito' : 'esiti'} da vedere`;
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

export function Graph({ proposal, selected, onSelect, states, compact, changes, outcomes }: { proposal: Proposal; selected: string; onSelect: (id: string) => void; states: Record<string, NodeState>; compact?: boolean; changes?: Record<string, string>; outcomes?: Record<string, number> }) {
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
    {!compact && <label><input type="checkbox" data-testid="roadmap-show-hidden-edges" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} /> Mostra archi nascosti</label>}
    <p>Trascina la mappa per esplorare; usa Tab per scegliere un nodo.</p>
    <div className="roadmap-viewport" data-testid={compact ? 'roadmap-mini-viewport' : 'roadmap-map-viewport'} ref={viewport} tabIndex={0} aria-label="Area navigabile della mappa" onKeyDown={(event) => { const offsets: Record<string, [number, number]> = { ArrowLeft: [-100, 0], ArrowRight: [100, 0], ArrowUp: [0, -100], ArrowDown: [0, 100] }; const offset = offsets[event.key]; if (offset && event.target === event.currentTarget) { event.preventDefault(); event.currentTarget.scrollBy(offset[0], offset[1]); } }} onPointerDown={(event) => { if (event.target !== event.currentTarget && !(event.target instanceof SVGElement)) return; drag.current = { x: event.clientX, y: event.clientY, left: event.currentTarget.scrollLeft, top: event.currentTarget.scrollTop }; event.currentTarget.setPointerCapture(event.pointerId); }} onPointerMove={(event) => { if (drag.current) { event.currentTarget.scrollLeft = drag.current.left - event.clientX + drag.current.x; event.currentTarget.scrollTop = drag.current.top - event.clientY + drag.current.y; } }} onPointerUp={() => { drag.current = null; }} onPointerCancel={() => { drag.current = null; }}>
      <div style={{ position: 'relative', width, height }}>
        <svg aria-hidden="true" width={width} height={height} style={{ position: 'absolute', inset: 0 }}>
          <defs><marker id={compact ? 'arrow-small' : 'arrow-full'} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="currentColor" /></marker></defs>
          {graph.edges.filter((edge) => showHidden || !edge.hidden).map((edge) => { const from = positions.get(edge.from)!; const to = positions.get(edge.to)!; return <line key={`${edge.from}-${edge.to}`} data-testid={edge.hidden ? 'hidden-edge' : 'edge'} x1={from.x} y1={from.y + 80} x2={to.x} y2={to.y - 80} stroke="currentColor" strokeDasharray={edge.hidden ? '5 4' : undefined} markerEnd={`url(#${compact ? 'arrow-small' : 'arrow-full'})`} />; })}
        </svg>
        {graph.nodes.map((node) => { const concept = proposal.concepts.find((item) => item.id === node.id)!; const state = states[node.id]!; const change = changes?.[node.id]; const outcome = change ? 0 : outcomes?.[node.id] ?? 0; return <button type="button" key={node.id} data-testid={`${compact ? 'roadmap-mini-node' : 'roadmap-map-node'}-${node.id}`} className="roadmap-node" data-availability={state.availability} aria-pressed={selected === node.id} aria-label={`${concept.title}. ${change ? `Anteprima: ${change}.` : describeMapState(state)}${outcome ? ` ${outcomesWords(outcome)}.` : ''}`} onClick={() => onSelect(node.id)} style={{ left: node.row * 230 + 10, top: node.level * 240 + 20 }}><strong>{concept.title}</strong>{change ? <span>Anteprima: {change}</span> : <><span>{state.progress}{state.progress !== 'appreso' && ` · ${state.availability}`}</span><span>{state.learnedTargets}/{state.totalTargets} obiettivi appresi</span><progress max={Math.max(1, state.totalTargets)} value={state.learnedTargets} aria-hidden="true" />{state.recommended && <span>→ Consigliato</span>}<span>● Padronanza: {state.mastery}</span><span>● Memoria: {state.memory}</span>{outcome > 0 && <span>● {outcomesWords(outcome)}</span>}</>}</button>; })}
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

type NextChoice = Omit<NextNodeRequest, 'commandId'>;

/**
 * `qa` is the tester view's QA surface (I20), shown inside the modal while it is open, since everything outside it is inert then;
 * `onDialogChange` says when the modal opens and closes.
 */
export function RoadmapMap({ snapshot, provisionals, client, onReload, onChoose, resume, study, onStudyHandled, open, onOpenHandled, away, onFollow, onReview, closures, onToday, qa, onDialogChange }: { away: AwayView | null; onFollow: (stale: boolean) => void; snapshot: ProjectSnapshot; provisionals: readonly ProvisionalDisplay[]; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void; onChoose: (nodeId: string, access: 'recommendation' | 'learner_request', next: NextChoice | undefined, onConfirmation: (message: string) => void) => Promise<string>; resume?: { readonly exerciseId: string; readonly nonce: number } | null; study?: { readonly nodeId: string; readonly atVersion: number } | null; onStudyHandled?: () => void; open?: { readonly nodeId: string } | null; onOpenHandled?: () => void; onReview: (destination: { projectId: string; plan: ReviewPlanView }) => void; closures: ReadonlyMap<string, SessionClosure>; onToday: () => void; qa?: ReactNode; onDialogChange?: (open: boolean) => void }) {
  const proposal = snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal : undefined;
  const active = snapshot.focus.sessions.find((session) => session.sessionId === snapshot.focus.activeSessionId)?.nodeId;
  const initial = proposal?.concepts.find((node) => node.id === active)?.id ?? proposal?.concepts.find((node) => node.prerequisiteIds.length === 0)?.id ?? proposal?.concepts[0]?.id ?? '';
  const [selected, setSelected] = useState(initial);
  const [view, setView] = useState<'project' | 'study' | 'map' | 'detail' | 'resume' | 'next' | 'closed'>('project');
  const [resuming, setResuming] = useState<{ exerciseId: string; back: 'project' | 'detail'; archived?: boolean } | null>(null);
  const [origin, setOrigin] = useState<'project' | 'study' | 'next'>('project');
  const [detailBack, setDetailBack] = useState<'map' | 'project'>('map');
  // The modal makes the dashboard status unreachable, so node-change outcomes are shown here.
  const [choice, setChoice] = useState<{ busy: boolean; message: string }>({ busy: false, message: '' });
  const choiceAttempt = useRef<symbol | undefined>(undefined);
  const dialog = useRef<HTMLDialogElement>(null);
  const [nextChoice, setNextChoice] = useState<NextChoice>();
  const [leaveToChoose, setLeaveToChoose] = useState<NextChoice>();
  const [nextStatus, setNextStatus] = useState({ busy: false, message: '' });
  const nextCommand = useRef<NextNodeRequest>(undefined);
  const inNextChoice = view === 'next' || (origin === 'next' && (view === 'map' || (view === 'detail' && detailBack === 'map')));
  // T19: «Termina sessione». The command is sent again with the same commandId while its answer is unknown; the card comes from the
  // stream (`session_ended`), so every tab showing the session turns into the same card.
  const endCommand = useRef<EndSessionRequest>(undefined);
  const [leaveToEnd, setLeaveToEnd] = useState<string>();
  const [closed, setClosed] = useState<SessionClosure>();
  const studied = useRef<{ readonly sessionId: string; readonly activationVersion: number }>(undefined);
  const todayRequested = useRef(false);
  // V10: the «se… allora» box of the study session on screen; the Tutor's first turn waits for it when it is due.
  const returnPlan = useReturnPlanGate(client, (view === 'study' || inNextChoice) && !away ? snapshot.focus.activeSessionId ?? null : null);
  useEffect(() => { if (view !== 'project' && dialog.current && !dialog.current.open) dialog.current.showModal(); }, [view]);
  const dialogOpen = view !== 'project';
  const dialogChange = useRef(onDialogChange);
  dialogChange.current = onDialogChange;
  useEffect(() => {
    if (!dialogOpen) return;
    dialogChange.current?.(true);
    return () => dialogChange.current?.(false);
  }, [dialogOpen]);
  useEffect(() => { setSelected(initial); }, [initial]);
  useEffect(() => {
    if (!resume) return;
    setResuming({ exerciseId: resume.exerciseId, back: 'project' });
    setView('resume');
  }, [resume]);
  // I11: a node asked by its id (the «vai al nodo» of the personal dashboard) opens in its detail; an id the roadmap in force does not have opens nothing.
  useEffect(() => {
    if (!open || !proposal) return;
    onOpenHandled?.();
    if (!proposal.concepts.some((concept) => concept.id === open.nodeId)) return;
    setSelected(open.nodeId);
    setDetailBack('project');
    setView('detail');
  }, [open, onOpenHandled, proposal]);
  // The study view opens on the node the confirmed focus shows at the requested version; a different confirmed outcome drops the request.
  // A change asked from the detail keeps its outcome readable there: the study view shows it, and any later outcome of the same attempt.
  const studyOutcome = useRef<symbol | undefined>(undefined);
  useEffect(() => {
    if (!study || snapshot.focus.activationVersion < study.atVersion) return;
    onStudyHandled?.();
    if (snapshot.focus.activationVersion !== study.atVersion || active !== study.nodeId) return;
    studyOutcome.current = choiceAttempt.current;
    setNextStatus({ busy: false, message: choice.message });
    setView('study');
  }, [active, choice.message, onStudyHandled, snapshot.focus.activationVersion, study]);
  useEffect(() => {
    choiceAttempt.current = undefined;
    setChoice({ busy: false, message: '' });
  }, [selected, view]);
  useEffect(() => {
    if (!nextChoice || nextChoice.expectedActivationVersion === snapshot.focus.activationVersion) return;
    setNextChoice(undefined);
    if (inNextChoice) setView('study');
  }, [inNextChoice, nextChoice, snapshot.focus.activationVersion]);
  // The session the study view shows, at the version it was seen active; its closure, when it comes, replaces the view with the card.
  const activeSessionId = snapshot.focus.activeSessionId;
  useEffect(() => {
    if ((view === 'study' || inNextChoice) && activeSessionId && !away) studied.current = { sessionId: activeSessionId, activationVersion: snapshot.focus.activationVersion };
  }, [activeSessionId, away, inNextChoice, snapshot.focus.activationVersion, view]);
  useEffect(() => {
    const shown = studied.current;
    if (!shown || (view !== 'study' && !inNextChoice)) return;
    const closure = closures.get(shown.sessionId);
    if (!closure || closure.activationVersion <= shown.activationVersion) return;
    studied.current = undefined;
    setLeaveToEnd(undefined);
    setNextChoice(undefined);
    setClosed(closure);
    setView('closed');
  }, [closures, inNextChoice, view]);
  useEffect(() => {
    if (view !== 'project' || !todayRequested.current) return;
    todayRequested.current = false;
    onToday();
  }, [onToday, view]);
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
  const openMap = (from: 'project' | 'study' | 'next') => { setOrigin(from); setView('map'); };
  const nextStep = !away && snapshot.conversation?.sessionId === snapshot.focus.activeSessionId ? snapshot.conversation?.nextStep?.proposal : undefined;
  const recommendations = recommendedNextNodes(active ?? '', snapshot.focus.availability);
  const marks = outcomesToSee(snapshot);
  const activeTitle = active ? proposal.concepts.find((item) => item.id === active)?.title ?? active : undefined;
  const backView = view === 'detail' ? detailBack : view === 'map' ? origin : view === 'resume' ? resuming?.back ?? 'project' : view === 'next' ? 'study' : 'project';
  function leaveNextChoice() {
    setNextChoice(undefined);
    setOrigin('study');
    setView('study');
  }
  function leaveStudy() {
    nextCommand.current = undefined;
    studyOutcome.current = undefined;
    setNextStatus({ busy: false, message: '' });
    setView('project');
  }
  function goBack() {
    if (view === 'next') leaveNextChoice();
    else if (view === 'study') leaveStudy();
    else setView(backView);
  }
  async function endSession(dontKnowExerciseId?: string) {
    const sessionId = snapshot.focus.activeSessionId;
    if (!sessionId) return;
    const version = snapshot.focus.activationVersion;
    const prior = endCommand.current;
    const command: EndSessionRequest = prior?.sessionId === sessionId && prior.expectedActivationVersion === version && prior.dontKnowExerciseId === dontKnowExerciseId
      ? prior : { commandId: newCommandId(), sessionId, expectedActivationVersion: version, ...(dontKnowExerciseId ? { dontKnowExerciseId } : {}) };
    endCommand.current = command;
    setNextStatus({ busy: true, message: '' });
    try {
      await client.endSession(snapshot.projectId, command);
      if (endCommand.current !== command) return;
      endCommand.current = undefined;
      setNextStatus({ busy: false, message: 'Sessione terminata.' });
    } catch (error) {
      if (endCommand.current !== command) return;
      if (error instanceof MentatApiError && error.status < 500) endCommand.current = undefined;
      const conflict = error instanceof MentatApiError && error.details && 'conflictType' in error.details ? error.details : undefined;
      if (error instanceof MentatApiError && error.code === 'stale') {
        onFollow(true);
        setNextStatus({ busy: false, message: 'Questa scheda non era aggiornata. Riprova nella sessione attiva.' });
      } else if (conflict?.conflictType === 'exercise_answer_required' && typeof conflict.factId === 'string') {
        setLeaveToEnd(conflict.factId);
        setNextStatus({ busy: false, message: '' });
      } else if (conflict?.conflictType === 'session_not_active') {
        setNextStatus({ busy: false, message: 'Questa sessione non è più attiva: è stata terminata o lasciata in un’altra scheda.' });
      } else setNextStatus({ busy: false, message: 'Non è stato possibile terminare la sessione. Riprova.' });
    }
  }
  async function requestNext(confirmed?: NextChoice) {
    const prior = nextCommand.current;
    const version = snapshot.focus.activationVersion;
    const options = confirmed ?? {
      expectedActivationVersion: version,
      ...(prior?.expectedActivationVersion === version && prior.dontKnowExerciseId ? { dontKnowExerciseId: prior.dontKnowExerciseId } : {}),
    };
    const command = prior?.expectedActivationVersion === options.expectedActivationVersion && prior.dontKnowExerciseId === options.dontKnowExerciseId
      ? prior : { commandId: newCommandId(), ...options };
    nextCommand.current = command;
    setNextStatus({ busy: true, message: '' });
    try {
      await client.nextNode(snapshot.projectId, command);
      if (nextCommand.current !== command) return;
      nextCommand.current = undefined;
      setNextChoice(options);
      setView('next');
      setNextStatus({ busy: false, message: '' });
    } catch (error) {
      if (nextCommand.current !== command) return;
      if (error instanceof MentatApiError && error.status < 500) nextCommand.current = undefined;
      if (error instanceof MentatApiError && error.code === 'stale') {
        onFollow(true);
        setNextStatus({ busy: false, message: 'Questa scheda non era aggiornata. Riprova nella sessione attiva.' });
      } else if (error instanceof MentatApiError && error.details && 'conflictType' in error.details
        && error.details.conflictType === 'exercise_answer_required' && typeof error.details.factId === 'string') {
        setLeaveToChoose({ ...options, dontKnowExerciseId: error.details.factId });
        setNextStatus({ busy: false, message: '' });
      } else setNextStatus({ busy: false, message: 'Non è stato possibile aprire la scelta del nodo. Riprova.' });
    }
  }
  async function showReview() {
    setNextStatus({ busy: true, message: '' });
    try {
      const plan = await client.getReviewPlan();
      const proposed = plan.projects.find((project) => project.status === 'proposed');
      if (!proposed) {
        setNextStatus({ busy: false, message: 'Il piano di oggi non propone più review da iniziare.' });
        return;
      }
      setNextStatus({ busy: false, message: '' });
      setView('project');
      onReview({ projectId: proposed.projectId, plan });
    } catch {
      setNextStatus({ busy: false, message: 'Non è stato possibile aprire il piano di oggi. Riprova.' });
    }
  }
  function pickNode(nodeId: string, access: 'recommendation' | 'learner_request') {
    const attempt = Symbol();
    choiceAttempt.current = attempt;
    setChoice({ busy: true, message: '' });
    const showOutcome = (message: string) => {
      if (studyOutcome.current === attempt) setNextStatus({ busy: false, message });
      else if (choiceAttempt.current === attempt) setChoice({ busy: false, message });
    };
    let confirmed = false;
    void onChoose(nodeId, access, inNextChoice ? nextChoice : undefined, (message) => {
      confirmed = true;
      showOutcome(message);
    }).then((message) => {
      if (!confirmed) showOutcome(message);
    });
  }
  const resumable = resumableEvaluations(snapshot);
  const nodeResumable = node ? resumable.filter((exercise) => displayed.targets.some((target) => target.conceptId === node.id && target.id === exercise.targetId)) : [];
  const openResume = (exerciseId: string, back: 'project' | 'detail') => { setResuming({ exerciseId, back }); setView('resume'); };
  const resumed = resuming ? (snapshot.exercises ?? []).find((exercise) => exercise.exerciseId === resuming.exerciseId)
    ?? snapshot.focus.sessions.flatMap((session) => session.activities).find((activity) => activity.exerciseId === resuming.exerciseId) : undefined;
  const resumeList = (exercises: readonly ExerciseView[], back: 'project' | 'detail') => <ul>{exercises.map((exercise) => <li key={exercise.exerciseId}>
    <button type="button" data-testid={`resume-evaluation-${exercise.exerciseId}`} onClick={() => openResume(exercise.exerciseId, back)}>Riprendi la valutazione: {exercise.item?.prompt ?? exercise.exerciseId}</button>
  </li>)}</ul>;
  return <>
    {leaveToEnd && <LeaveExerciseDialog ending busy={nextStatus.busy}
      onBack={() => setLeaveToEnd(undefined)}
      onDontKnow={() => { const exerciseId = leaveToEnd; setLeaveToEnd(undefined); void endSession(exerciseId); }} />}
    {leaveToChoose && <LeaveExerciseDialog choosingNode busy={nextStatus.busy}
      onBack={() => setLeaveToChoose(undefined)}
      onDontKnow={() => { const confirmed = leaveToChoose; setLeaveToChoose(undefined); void requestNext(confirmed); }} />}
    {view === 'project' && <div>{snapshot.roadmapPatch && <button type="button" data-testid={`roadmap-open-patch-${snapshot.projectId}`} onClick={() => setView('study')}>Patch in attesa — apri la proposta {snapshot.roadmapPatch.version}</button>} <button type="button" data-testid={`roadmap-open-conversation-${snapshot.projectId}`} onClick={() => setView('study')}>Apri conversazione</button> <button type="button" data-testid={`roadmap-open-map-${snapshot.projectId}`} onClick={() => openMap('project')}>Apri mappa</button>
      <ul aria-label="Nodi del percorso">{proposal.concepts.map((item) => <li key={item.id}><button type="button" data-testid={`roadmap-node-detail-${snapshot.projectId}-${item.id}`} onClick={() => { setSelected(item.id); setDetailBack('project'); setView('detail'); }}>{item.title}: {states[item.id]!.availability}{marks[item.id] ? `, ${outcomesWords(marks[item.id]!)}` : ''}</button></li>)}</ul>
      {(snapshot.roadmap?.proposal?.archivedConcepts?.length ?? 0) > 0 && <section aria-label="Archiviati"><h3>Archiviati</h3><p>Nodi tolti dal percorso attivo: restano consultabili con i loro obiettivi e le prove già fatte, ma non entrano nelle nuove attività.</p><ul>{snapshot.roadmap!.proposal!.archivedConcepts!.map((entry) => <li key={entry.concept.id}><strong>{entry.concept.title}</strong> (archiviato il {new Date(entry.archivedAt).toLocaleDateString('it-IT')})<ul>{entry.targetIds.map((targetId) => {
        // Outcomes of archived nodes stay consultable and contestable through the same panel; no new activity starts here.
        const trials = (snapshot.exercises ?? []).filter((exercise) => exercise.targetId === targetId && exercise.phase === 'evaluated');
        return <li key={targetId}>{archivedTargetStatement(snapshot.roadmap!.proposal!, targetId)}: {trials.length === 1 ? '1 prova valutata' : `${trials.length} prove valutate`}{trials.length > 0 && <ul>{trials.map((exercise) => <li key={exercise.exerciseId}>
          <button type="button" data-testid={`archived-outcome-${exercise.exerciseId}`} onClick={() => { setResuming({ exerciseId: exercise.exerciseId, back: 'project', archived: true }); setView('resume'); }}>Apri l’esito: {exercise.item?.prompt ?? exercise.exerciseId}</button>
        </li>)}</ul>}</li>;
      })}</ul></li>)}</ul></section>}
      {resumable.length > 0 && <section aria-label="Valutazioni da riprendere" data-testid="evaluations-to-resume"><h3>{resumable.length} {resumable.length === 1 ? 'valutazione' : 'valutazioni'} da riprendere</h3>{resumeList(resumable, 'project')}</section>}
    </div>}
    {view !== 'project' && <dialog ref={dialog} className="roadmap-screen" aria-label="Vista del percorso" onCancel={(event) => { event.preventDefault(); goBack(); }}>
      {view === 'resume' && <><button type="button" data-testid={`roadmap-resume-back-${snapshot.projectId}`} onClick={() => setView(resuming?.back ?? 'project')}>Indietro</button><h2>{resuming?.archived ? 'Esito di un nodo archiviato' : 'Valutazione da riprendere'}</h2>{resumed
        ? <ExercisePanel key={resumed.exerciseId} exercise={resumed} client={client} providerBusy={providerBusyNotice(provisionals, 'workId' in resumed ? resumed.workId : undefined)} />
        : <p>Questa valutazione non è più disponibile.</p>}</>}
      {(view === 'study' || inNextChoice) && <div hidden={view !== 'study'}>
        <header className="roadmap-session-header" aria-label="Azioni della sessione">
          <button type="button" data-testid={`study-back-${snapshot.projectId}`} onClick={leaveStudy}>Indietro al progetto</button>
          {active && !away && <button type="button" data-testid={`study-next-node-${snapshot.projectId}`} disabled={nextStatus.busy} onClick={() => void requestNext()}>Prossimo nodo</button>}
          {active && !away && <SessionMenu projectId={snapshot.projectId} disabled={nextStatus.busy} onEnd={() => void endSession()} />}
        </header>
        {activeTitle && <p data-testid="study-active-node">Nodo attivo: {activeTitle}</p>}
        {nextStatus.message && <p role="status">{nextStatus.message}</p>}
        <div className="roadmap-study"><section>
          {!away && <ReturnPlanPrompt client={client} gate={returnPlan} />}
          {nextStep && <section aria-label="Passo proposto">
            <p role="status">{nextStep.kind === 'review' ? 'Hai review in scadenza nel budget di oggi.'
              : nextStep.kind === 'optional_recap' ? 'Se vuoi, puoi chiedere al Tutor un breve ripasso prima di proseguire.'
              : nextStep.kind === 'choose_node' ? 'Scegli su quale nodo proseguire.' : 'Puoi continuare con un nodo consigliato.'}</p>
            {nextStep.kind === 'review' && <button type="button" data-testid={`study-show-review-${snapshot.projectId}`} disabled={nextStatus.busy} onClick={() => void showReview()}>Vedi le review di oggi</button>}
            {(nextStep.kind === 'recommended_nodes' || nextStep.kind === 'choose_node') && <button type="button" data-testid={`study-choose-node-${snapshot.projectId}`} disabled={nextStatus.busy} onClick={() => void requestNext()}>Scegli un nodo</button>}
          </section>}
          <TutorConversation key={away?.sessionId ?? snapshot.focus.activeSessionId ?? ''} snapshot={snapshot} provisionals={provisionals} away={away} onFollow={onFollow} holdStart={returnPlan.holdTutor} />
          {proposal.targets.filter((target) => target.conceptId === active).map((target) => <div key={target.id}>{([1, 2, 3] as const).map((level) => <ExercisePreparationStatus key={level} snapshot={snapshot} targetId={target.id} level={level} client={client} onReload={onReload} />)}</div>)}
          <RoadmapPatchCard snapshot={snapshot} client={client} onReload={onReload} />
          <button type="button" data-testid={`study-open-map-${snapshot.projectId}`} onClick={() => openMap('study')}>Percorso</button>
        </section><aside className="roadmap-mini"><Graph proposal={displayed} selected={selected} onSelect={(id) => { setSelected(id); openMap('study'); }} states={states} changes={changes} outcomes={marks} compact /></aside></div>
      </div>}
      {view === 'closed' && closed && <SessionClosureCard closure={closed} nodeTitle={proposal.concepts.find((item) => item.id === closed.nodeId)?.title ?? closed.nodeId}
        onProject={() => setView('project')} onToday={() => { todayRequested.current = true; setView('project'); }} />}
      {view === 'next' && <section aria-label="Scelta del prossimo nodo">
        <button type="button" data-testid={`next-choice-back-${snapshot.projectId}`} onClick={leaveNextChoice}>Torna alla conversazione</button>
        <h2>Scegli il prossimo nodo</h2>
        {recommendations.length > 0 ? <ul aria-label="Nodi consigliati">{recommendations.map(({ conceptId, access }) => <li key={conceptId}>
          <button type="button" data-testid={`next-choice-node-${conceptId}`} disabled={choice.busy} onClick={() => pickNode(conceptId, access)}>{proposal.concepts.find((node) => node.id === conceptId)?.title ?? conceptId}</button>
        </li>)}</ul> : <p>Nessun altro nodo è consigliato al momento. Puoi comunque sceglierne uno dalla mappa.</p>}
        <button type="button" data-testid={`next-choice-open-map-${snapshot.projectId}`} onClick={() => openMap('next')}>Scegli dalla mappa</button>
        <p role="status">{choice.busy ? 'Cambio del nodo in corso…' : choice.message}</p>
      </section>}
      {(view === 'map' || view === 'detail') && <><button type="button" data-testid={`roadmap-${view}-back-${snapshot.projectId}`} onClick={() => setView(view === 'detail' ? detailBack : origin)}>Indietro</button><h2>{view === 'map' ? 'Mappa del percorso' : 'Dettaglio del nodo'}</h2>{preview && <p>Anteprima della patch: le modifiche non sono applicate alla roadmap.</p>}{view === 'map' && <><Graph proposal={displayed} selected={selected} onSelect={(id) => { setSelected(id); setDetailBack('map'); setView('detail'); }} states={states} changes={changes} outcomes={marks} /><section><h3>Legenda</h3><p>Il bordo indica la disponibilità; il testo distingue progresso storico e stato attuale. La freccia segnala il nodo consigliato. Le linee tratteggiate sono archi nascosti. Il pallino «esiti da vedere» segnala valutazioni concluse su una sessione sospesa: le trovi riprendendo il nodo.</p></section></>}{node && <section><h3>{node.title}</h3>{changes[node.id] && <p>Anteprima: {changes[node.id]}.</p>}{activeNode && <p>{describeMapState(states[node.id]!)}{marks[node.id] ? ` ${outcomesWords(marks[node.id]!)} alla ripresa del nodo.` : ''}</p>}<h4>{activeNode ? 'Prerequisiti effettivi' : 'Prerequisiti proposti'}</h4>{(activeNode ?? node).prerequisiteIds.length ? <ul>{(activeNode ?? node).prerequisiteIds.map((id) => {
        const prerequisite = snapshot.focus.availability.find((item) => item.conceptId === node.id)?.prerequisites.find((item) => item.conceptId === id);
        return <li key={id}><span>{displayed.concepts.find((item) => item.id === id)?.title ?? id}</span>{prerequisite && <p>{prerequisite.targetCount} target totali; {prerequisite.attemptedTargetCount} distinti affrontati; {prerequisite.learnedTargetCount} appresi; soglia richiesta: {prerequisite.requiredLearnedTargetCount}.{prerequisite.pretestClassification && ` Pretest: ${prerequisite.pretestClassification}.`}</p>}</li>;
      })}</ul> : <p>Nessun prerequisito.</p>}<h4>Obiettivi</h4><ul>{(changes[node.id] === 'nodo archiviato' ? proposal.targets : displayed.targets).filter((target) => target.conceptId === node.id).map((target) => <li key={target.id}>{target.statement}</li>)}</ul>
      <ConceptCodeRefs codeRefs={node.codeRefs} projectId={snapshot.projectId} />
      {activeNode && <TestOutPanel snapshot={snapshot} conceptId={node.id} provisionals={provisionals} client={client} onReload={onReload} />}
      {nodeResumable.length > 0 && <><h4>Valutazioni da riprendere</h4>{resumeList(nodeResumable, 'detail')}</>}
      {activeNode && proposal.targets.filter((target) => target.conceptId === node.id).map((target) => <div key={target.id}>
        <button type="button" data-testid={`verify-target-${target.id}`} disabled={choice.busy} onClick={() => {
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
      {activeNode && <><button type="button" data-testid={`study-node-${node.id}`} disabled={choice.busy} onClick={() => {
        if (node.id === active) { if (inNextChoice) leaveNextChoice(); else setView('study'); return; }
        pickNode(node.id, states[node.id]!.availability === 'non ancora raccomandato' ? 'learner_request' : 'recommendation');
      }}>{states[node.id]!.availability === 'non ancora raccomandato' ? 'Prosegui comunque' : 'Studia questo nodo'}</button><p role="status" aria-live="polite">{choice.busy ? 'Cambio del nodo in corso…' : choice.message}</p></>}</section>}</>}
      {qa}
    </dialog>}
  </>;
}
