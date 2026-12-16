'use client';

import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { EndSessionRequest, ExerciseView, NextNodeRequest, ProjectSnapshot, ReviewPlanView, SessionClosure } from '@mentat/contract';
import { isRecommendedNode, layoutRoadmapMap, recommendedNextNodes } from '@mentat/engine';
import { MentatApiError, newCommandId, type MentatClient } from '@mentat/sdk';
import { openWorkspace, screenTrail, workspaceHash, workspaceScreen, workspaceScreenUrl, type WorkspaceTab } from './workspace-nav';
import { RoadmapPatchCard } from './roadmap-patch';
import { learnedObjectives } from './project-state';
import { chatExercise, chatNodesSlotId, TutorConversation, type AwayView } from './tutor-conversation';
import { ExercisePanel } from './exercise-panel';
import { providerBusyNotice, type ProvisionalDisplay } from './provisional-state';
import { ExercisePreparationStatus } from './exercise-preparation-status';
import { StudyPractice } from './study-practice';
import { AttachmentsView } from './attachments-view';
import { classificationLabels, PretestPanel, TestOutPanel } from './assessment-panels';
import { ReturnPlanPrompt, useReturnPlanGate } from './return-plan';
import { ConceptCodeRefs } from './concept-code-refs';
import { LeaveExerciseDialog } from './leave-exercise-dialog';
import { SessionClosureCard, SessionMenu } from './session-closure';
import { Badge, Callout, Disclosure, EmptyState, type Tone } from './ui';
import { Icon, type IconName } from './icons';
import { StudyReviewCard, StudyStartCard } from './study-thread';
import { openNavigation } from './app-shell';

/** The sections of the project reached from the conversation: each one is a page of the project, and Back returns to the conversation. */
const STUDY_SECTIONS: readonly { readonly tab: WorkspaceTab; readonly label: string; readonly icon: IconName }[] = [
  { tab: 'ripasso', label: 'Ripasso', icon: 'repeat' },
  { tab: 'progressi', label: 'Progressi', icon: 'chart' },
  { tab: 'obiettivi', label: 'Competenze', icon: 'target' },
  { tab: 'repository', label: 'Repository', icon: 'branch' },
  { tab: 'sessioni', label: 'Sessioni', icon: 'clock' },
];

/** The panel beside the conversation (reduced map, exercises, changes to the roadmap): docked on a wide window, where it is open until
 *  the learner closes it; over the conversation on a narrower one, where it opens on request. The learner's own choice is kept. */
const SIDE_KEY = 'mentat.study-side';
const WIDE_WINDOW = '(min-width: 1500px)';
function subscribeWideWindow(notify: () => void): () => void {
  const media = window.matchMedia(WIDE_WINDOW);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
}

type Proposal = NonNullable<NonNullable<ProjectSnapshot['roadmap']>['proposal']>;
export type NodeState = { progress: 'da iniziare' | 'in corso' | 'appreso'; availability: 'disponibile' | 'più avanti' | 'con riserva'; mastery: 'non disponibile' | 'da riconfermare' | 'consolidata'; memory: 'non disponibile' | 'da ripassare' | 'consolidata'; recommended: boolean; learnedTargets: number; totalTargets: number };

export function describeMapState(state: NodeState): string {
  return `Progresso storico: ${state.progress}. ${learnedObjectives(state.learnedTargets, state.totalTargets)}. Disponibilità: ${state.availability}. Padronanza corrente: ${state.mastery}. Memoria: ${state.memory}. ${state.recommended ? 'Consigliato.' : 'Non consigliato.'}`;
}

/** Outcomes to see, by the node of their exercise (a suspended chat's, or one its chat left, ONECHAT): a discreet mark, never an announcement. */
export function outcomesToSee(snapshot: ProjectSnapshot): Record<string, number> {
  const counts: Record<string, number> = {};
  const targets = snapshot.roadmap?.proposal?.targets ?? [];
  for (const session of snapshot.focus.sessions) {
    if (session.kind !== 'study') continue;
    for (const exerciseId of session.outcomesToSee ?? []) {
      const targetId = session.activities.find((activity) => activity.exerciseId === exerciseId)?.targetId;
      const nodeId = targets.find((target) => target.id === targetId)?.conceptId ?? session.nodeId;
      counts[nodeId] = (counts[nodeId] ?? 0) + 1;
    }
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
    progress: projection?.progress === 'learned' ? 'appreso' : projection?.progress === 'learning' ? 'in corso' : 'da iniziare',
    // A node open with reserve and one advisable with reserve read the same: «con riserva»; the reasons are in the node's detail.
    availability: projection?.availability === 'available' ? 'disponibile' : projection?.availability === 'available_relaxed' ? 'con riserva' : 'più avanti',
    mastery: (projection?.reconfirmTargetIds.length ?? 0) > 0 ? 'da riconfermare' : 'non disponibile', memory: 'non disponibile',
    // «Consigliato» is the engine's one decision (isRecommendedNode): «Prossimo nodo» lists the same nodes, the one in study aside.
    recommended: projection ? isRecommendedNode(projection) : false,
    learnedTargets: projection?.learnedTargetCount ?? 0, totalTargets: projection?.targetCount ?? totalTargets,
  };
}

/** The statement of a target of an archived node: removed with the node (archive) or transferred by a split or merge (active structure). */
export function archivedTargetStatement(proposal: Pick<Proposal, 'targets' | 'archivedTargets'>, targetId: string): string {
  return proposal.archivedTargets?.find((archived) => archived.target.id === targetId)?.target.statement
    ?? proposal.targets.find((target) => target.id === targetId)?.statement ?? targetId;
}

type PrerequisiteReadiness = ProjectSnapshot['focus']['availability'][number]['prerequisites'][number];
/** What the node detail says of one prerequisite: its targets, what was done on them, and what the pretest found. */
export function prerequisiteReadiness(prerequisite: PrerequisiteReadiness): string {
  return `Obiettivi affrontati: ${prerequisite.attemptedTargetCount} su ${prerequisite.targetCount}. Appresi: ${prerequisite.learnedTargetCount}.`
    + ` Prima esplorazione: affrontali tutti e superane almeno ${prerequisite.requiredLearnedTargetCount}.`
    + (prerequisite.pretestClassification ? ` Pretest: ${classificationLabels[prerequisite.pretestClassification]}.` : '');
}

/** The tone of each availability: the same colour on the node's dot, in the node list and in the legend. */
export const AVAILABILITY_TONE: Record<NodeState['availability'], Tone> = {
  disponibile: 'success', 'con riserva': 'warning', 'più avanti': 'neutral',
};

const stateTone = (value: string): Tone | undefined => value === 'consolidata' ? 'success' : value === 'da riconfermare' || value === 'da ripassare' ? 'warning' : undefined;

const clampZoom = (value: number) => Math.min(1.6, Math.max(0.4, Math.round(value * 100) / 100));
/** Below this scale the node titles are too small to read: the map opens no smaller than this; «Adatta» and the learner's own zoom may go further out. */
const READABLE_ZOOM = 0.7;

export function Graph({ proposal, selected, onSelect, states, compact, changes, outcomes }: { proposal: Proposal; selected: string; onSelect: (id: string) => void; states: Record<string, NodeState>; compact?: boolean; changes?: Record<string, string>; outcomes?: Record<string, number> }) {
  const graph = useMemo(() => layoutRoadmapMap(proposal.concepts), [proposal]);
  const [showHidden, setShowHidden] = useState(false);
  const viewport = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const width = Math.max(300, ...graph.nodes.map((node) => node.row * 230 + 220));
  const height = Math.max(220, ...graph.nodes.map((node) => node.level * 240 + 220));
  // The full map opens at the scale that fits the graph in its area, never above 1 and never below the scale at which the titles
  // still read (a taller or wider graph is then panned, centred on the selected node). «Adatta» fits the whole graph, down to the
  // smallest zoom; the learner's own zoom replaces both.
  // The reduced map beside the conversation keeps its size and stays centred on the node in study.
  const [fit, setFit] = useState({ opening: 1, whole: 1 });
  const [zoom, setZoom] = useState<number | 'fit' | null>(null);
  const scale = compact ? 1 : zoom === 'fit' ? fit.whole : zoom ?? fit.opening;
  const fitted = zoom === 'fit' || (zoom === null && fit.opening === fit.whole);
  const scaleNow = useRef(scale);
  scaleNow.current = scale;
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || compact) return;
    const measure = () => {
      if (element.clientWidth <= 0 || element.clientHeight <= 0) return;
      const ratio = Math.min(1, element.clientWidth / width, element.clientHeight / height);
      // Rounded down: a scale rounded up would leave the graph a few pixels larger than its area.
      const whole = Math.max(0.4, Math.floor(ratio * 100) / 100);
      const opening = Math.max(READABLE_ZOOM, whole);
      setFit((current) => current.whole === whole && current.opening === opening ? current : { opening, whole });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [compact, width, height]);
  const zoomBy = (factor: number) => setZoom(clampZoom(scaleNow.current * factor));
  // Ctrl+wheel (and the pinch of a trackpad, which arrives as Ctrl+wheel) zooms the map instead of the page.
  useEffect(() => {
    const element = viewport.current;
    if (!element || compact) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      setZoom(clampZoom(scaleNow.current * (event.deltaY < 0 ? 1.1 : 1 / 1.1)));
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, [compact]);
  // Two fingers on the map zoom it; one drags it. While they zoom, the point of the map between them stays between them.
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ distance: number; scale: number; x: number; y: number; mapX: number; mapY: number } | null>(null);
  const spread = () => { const [first, second] = [...pointers.current.values()]; return first && second ? Math.hypot(first.x - second.x, first.y - second.y) : 0; };
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    if (pinch.current) { element.scrollLeft = pinch.current.mapX * scale - pinch.current.x; element.scrollTop = pinch.current.mapY * scale - pinch.current.y; return; }
    const node = graph.nodes.find((item) => item.id === selected);
    if (node) { element.scrollLeft = (node.row * 230 + 100) * scale - element.clientWidth / 2; element.scrollTop = (node.level * 240 + 90) * scale - element.clientHeight / 2; }
  }, [graph, selected, scale]);
  const positions = new Map(graph.nodes.map((node) => [node.id, { x: node.row * 230 + 110, y: node.level * 240 + 100 }]));
  return <section className={compact ? 'roadmap-graph roadmap-graph-compact' : 'roadmap-graph'} aria-label={compact ? 'Mappa ridotta' : 'Mappa della roadmap'}>
    <div className="roadmap-graph-bar">
      {!compact && <label className="roadmap-hidden-toggle"><input type="checkbox" className="switch" data-testid="roadmap-show-hidden-edges" checked={showHidden} onChange={(event) => setShowHidden(event.target.checked)} /> Mostra archi nascosti</label>}
      {!compact && <div className="roadmap-zoom" role="group" aria-label="Zoom della mappa">
        <button type="button" className="icon-button" data-testid="roadmap-zoom-out" aria-label="Riduci la mappa" disabled={scale <= 0.4} onClick={() => zoomBy(1 / 1.25)}>−</button>
        <button type="button" className="small" data-testid="roadmap-zoom-fit" aria-pressed={fitted} onClick={() => setZoom('fit')}>Adatta</button>
        <button type="button" className="icon-button" data-testid="roadmap-zoom-in" aria-label="Ingrandisci la mappa" disabled={scale >= 1.6} onClick={() => zoomBy(1.25)}><Icon name="plus" /></button>
        <output className="roadmap-zoom-value" aria-label="Scala della mappa">{Math.round(scale * 100)}%</output>
      </div>}
      <p className="roadmap-graph-hint">Trascina la mappa per esplorare; usa Tab per scegliere un nodo{compact ? '' : ', + e − per lo zoom'}.</p>
    </div>
    <div className="roadmap-viewport" data-testid={compact ? 'roadmap-mini-viewport' : 'roadmap-map-viewport'} ref={viewport} tabIndex={0} aria-label="Area navigabile della mappa" style={compact ? { maxHeight: height + 2 } : undefined}
      onKeyDown={(event) => {
        if (event.target !== event.currentTarget) return;
        const offsets: Record<string, [number, number]> = { ArrowLeft: [-100, 0], ArrowRight: [100, 0], ArrowUp: [0, -100], ArrowDown: [0, 100] };
        const offset = offsets[event.key];
        if (offset) { event.preventDefault(); event.currentTarget.scrollBy(offset[0], offset[1]); }
        else if (!compact && (event.key === '+' || event.key === '=')) { event.preventDefault(); zoomBy(1.25); }
        else if (!compact && event.key === '-') { event.preventDefault(); zoomBy(1 / 1.25); }
        else if (!compact && event.key === '0') { event.preventDefault(); setZoom('fit'); }
      }}
      onPointerDown={(event) => {
        if (!compact && event.pointerType === 'touch') {
          pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
          if (pointers.current.size === 2) {
            const [first, second] = [...pointers.current.values()];
            const box = event.currentTarget.getBoundingClientRect();
            const x = (first!.x + second!.x) / 2 - box.left;
            const y = (first!.y + second!.y) / 2 - box.top;
            drag.current = null;
            pinch.current = { distance: spread(), scale: scaleNow.current, x, y, mapX: (event.currentTarget.scrollLeft + x) / scaleNow.current, mapY: (event.currentTarget.scrollTop + y) / scaleNow.current };
            return;
          }
        }
        if (event.target !== event.currentTarget && !(event.target instanceof SVGElement)) return;
        drag.current = { x: event.clientX, y: event.clientY, left: event.currentTarget.scrollLeft, top: event.currentTarget.scrollTop };
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={(event) => {
        if (pointers.current.has(event.pointerId)) pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
        if (pinch.current) { if (pinch.current.distance > 0) setZoom(clampZoom(pinch.current.scale * spread() / pinch.current.distance)); return; }
        if (drag.current) { event.currentTarget.scrollLeft = drag.current.left - event.clientX + drag.current.x; event.currentTarget.scrollTop = drag.current.top - event.clientY + drag.current.y; }
      }}
      onPointerUp={(event) => { pointers.current.delete(event.pointerId); pinch.current = null; drag.current = null; }}
      onPointerCancel={(event) => { pointers.current.delete(event.pointerId); pinch.current = null; drag.current = null; }}>
      <div className="roadmap-canvas" style={{ position: 'relative', width, height, zoom: scale }}>
        <svg aria-hidden="true" width={width} height={height} style={{ position: 'absolute', inset: 0 }}>
          <defs><marker id={compact ? 'arrow-small' : 'arrow-full'} markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="currentColor" /></marker></defs>
          {/* A card is as tall as its content (70–160 px): each line starts inside its card, at half the smallest height, and the opaque card above it hides the part inside, so the arrow leaves from the card's real lower edge. */}
          {graph.edges.filter((edge) => showHidden || !edge.hidden).map((edge) => { const from = positions.get(edge.from)!; const to = positions.get(edge.to)!; return <line key={`${edge.from}-${edge.to}`} data-testid={edge.hidden ? 'hidden-edge' : 'edge'} x1={from.x} y1={from.y - 45} x2={to.x} y2={to.y - 80} stroke="currentColor" strokeWidth="1.25" strokeDasharray={edge.hidden ? '5 4' : undefined} markerEnd={`url(#${compact ? 'arrow-small' : 'arrow-full'})`} />; })}
        </svg>
        {graph.nodes.map((node) => {
          const concept = proposal.concepts.find((item) => item.id === node.id)!;
          const state = states[node.id]!;
          const change = changes?.[node.id];
          const outcome = change ? 0 : outcomes?.[node.id] ?? 0;
          return <button type="button" key={node.id} data-testid={`${compact ? 'roadmap-mini-node' : 'roadmap-map-node'}-${node.id}`} className="roadmap-node" data-availability={state.availability} data-progress={state.progress} data-change={change}
            aria-pressed={selected === node.id} aria-label={`${concept.title}. ${change ? `Anteprima: ${change}.` : describeMapState(state)}${outcome ? ` ${outcomesWords(outcome)}.` : ''}`} onClick={() => onSelect(node.id)} style={{ left: node.row * 230 + 10, top: node.level * 240 + 20 }}>
            <span className="node-title"><span className="node-dot" aria-hidden="true" /><strong>{concept.title}</strong>{state.progress === 'appreso' && !change && <Icon name="check" />}</span>
            {change ? <span className="node-tag" data-tone="warning">Anteprima: {change}</span> : <>
              <span className="node-state">{state.progress}{state.progress !== 'appreso' && ` · ${state.availability}`}</span>
              <span className="node-progress"><progress max={Math.max(1, state.totalTargets)} value={state.learnedTargets} aria-hidden="true" /><span>Obiettivi: {state.learnedTargets}/{state.totalTargets}</span></span>
              <span className="node-tags">
                {state.recommended && <span className="node-tag" data-tone="accent">Consigliato</span>}
                {outcome > 0 && <span className="node-tag" data-tone="info">{outcomesWords(outcome)}</span>}
                {state.mastery !== 'non disponibile' && <span className="node-tag" data-tone={stateTone(state.mastery)}>Padronanza: {state.mastery}</span>}
                {state.memory !== 'non disponibile' && <span className="node-tag" data-tone={stateTone(state.memory)}>Memoria: {state.memory}</span>}
              </span>
            </>}
          </button>;
        })}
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
export function RoadmapMap({ snapshot, notice = '', provisionals, client, onReload, onChoose, resume, onResumeHandled, study, onStudyHandled, open, onOpenHandled, away, onFollow, onReview, closures, onToday, qa, onDialogChange }: { away: AwayView | null; onFollow: (stale: boolean) => void; snapshot: ProjectSnapshot; /** The page's status message: the page under the sheet is out of sight, so the study view says it. */ notice?: string; provisionals: readonly ProvisionalDisplay[]; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void; onChoose: (nodeId: string, access: 'recommendation' | 'learner_request', next: NextChoice | undefined, onConfirmation: (message: string) => void, newChat?: true) => Promise<string>; resume?: { readonly exerciseId: string; readonly nonce: number } | null; onResumeHandled?: () => void; study?: { readonly nodeId: string; readonly atVersion: number } | null; onStudyHandled?: () => void; open?: { readonly nodeId: string } | null; onOpenHandled?: () => void; onReview: (destination: { projectId: string; plan: ReviewPlanView }) => void; closures: ReadonlyMap<string, SessionClosure>; onToday: () => void; qa?: ReactNode; onDialogChange?: (open: boolean) => void }) {
  const proposal = snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal : undefined;
  const active = snapshot.focus.sessions.find((session) => session.sessionId === snapshot.focus.activeSessionId)?.nodeId;
  const chatActive = snapshot.focus.sessions.some((session) => session.sessionId === snapshot.focus.activeSessionId && session.kind === 'study');
  const initial = proposal?.concepts.find((node) => node.id === active)?.id ?? proposal?.concepts.find((node) => node.prerequisiteIds.length === 0)?.id ?? proposal?.concepts[0]?.id ?? '';
  const [selected, setSelected] = useState(initial);
  const [view, setView] = useState<'project' | 'study' | 'map' | 'detail' | 'resume' | 'next' | 'closed'>('project');
  const [resuming, setResuming] = useState<{ exerciseId: string; back: 'project' | 'detail'; archived?: boolean } | null>(null);
  const [origin, setOrigin] = useState<'project' | 'study' | 'next'>('project');
  const [detailBack, setDetailBack] = useState<'map' | 'project'>('map');
  // The modal makes the dashboard status unreachable, so node-change outcomes are shown here.
  const [choice, setChoice] = useState<{ busy: boolean; message: string }>({ busy: false, message: '' });
  const choiceAttempt = useRef<symbol | undefined>(undefined);
  // The target whose «Verifica questo obiettivo» is in flight: its button, not «Studia questo nodo», shows the work.
  const [verifying, setVerifying] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const sectionsId = useId();
  const [sectionsOpen, setSectionsOpen] = useState(false);
  const sectionsToggle = useRef<HTMLButtonElement>(null);
  const practiceToggle = useRef<HTMLButtonElement>(null);
  const activeSessionId = snapshot.focus.activeSessionId;
  const ofChat = chatExercise(snapshot, activeSessionId, snapshot.conversation?.sessionId === activeSessionId ? snapshot.conversation.sections?.at(-1)?.seq ?? 0 : 0);
  const openExercise = snapshot.exercises?.findLast((exercise) => ofChat(exercise) && exercise.phase !== 'evaluated' && exercise.phase !== 'error');
  const panelContext = `${activeSessionId}:${active}:${openExercise?.exerciseId}`;
  // Docked on a wide window, the panel keeps the learner's choice; over the conversation on a narrower one, it closes at each move.
  const [dockChoice, setDockChoice] = useState<'open' | 'closed' | null>(() => {
    const saved = typeof window === 'undefined' ? null : window.localStorage.getItem(SIDE_KEY);
    return saved === 'open' || saved === 'closed' ? saved : null;
  });
  const [overlayFor, setOverlayFor] = useState<string>();
  const setOverlayOpen = (open: boolean) => setOverlayFor(open ? panelContext : undefined);
  useEffect(() => { setOverlayFor(undefined); }, [panelContext]);
  const wideWindow = useSyncExternalStore(subscribeWideWindow, () => window.matchMedia(WIDE_WINDOW).matches, () => false);
  const sideShown = wideWindow ? dockChoice !== 'closed' : overlayFor === panelContext;
  const chooseSide = (open: boolean) => {
    if (!wideWindow) { setOverlayOpen(open); return; }
    setDockChoice(open ? 'open' : 'closed');
    window.localStorage.setItem(SIDE_KEY, open ? 'open' : 'closed');
  };
  const closeSide = () => {
    chooseSide(false);
    requestAnimationFrame(() => {
      const toggle = practiceToggle.current;
      (toggle?.getClientRects().length ? toggle : sectionsToggle.current)?.focus();
    });
  };
  /** A command of the head leaves what lies over the conversation: the list of sections, the panel on a narrower window. */
  const fromHead = (run: () => void) => () => { setSectionsOpen(false); setOverlayOpen(false); run(); };
  const [nextChoice, setNextChoice] = useState<NextChoice>();
  const [leaveToChoose, setLeaveToChoose] = useState<NextChoice>();
  // `since`: the outcome of a node change, read once on arrival (the project seq then); it goes away at the learner's next message, or after a while.
  const [nextStatus, setNextStatus] = useState<{ busy: boolean; message: string; since?: number }>({ busy: false, message: '' });
  const lastLearnerSeq = snapshot.conversation?.sessionId === snapshot.focus.activeSessionId ? snapshot.conversation?.entries.findLast((entry) => entry.author === 'learner')?.seq ?? 0 : 0;
  const asOf = useRef(snapshot.asOfSeq);
  asOf.current = snapshot.asOfSeq;
  useEffect(() => {
    if (nextStatus.since === undefined) return;
    if (lastLearnerSeq > nextStatus.since) { setNextStatus({ busy: false, message: '' }); return; }
    const timer = setTimeout(() => setNextStatus((current) => (current === nextStatus ? { busy: false, message: '' } : current)), 15000);
    return () => clearTimeout(timer);
  }, [lastLearnerSeq, nextStatus]);
  const nextCommand = useRef<NextNodeRequest>(undefined);
  const inNextChoice = view === 'next' || (origin === 'next' && (view === 'map' || (view === 'detail' && detailBack === 'map')));
  // T19: «Metti in pausa». The command is sent again with the same commandId while its answer is unknown; the card comes from the
  // stream (`session_ended`), so every tab showing the session turns into the same card.
  const endCommand = useRef<EndSessionRequest>(undefined);
  const [leaveToEnd, setLeaveToEnd] = useState<string>();
  const [closed, setClosed] = useState<SessionClosure>();
  const studied = useRef<{ readonly sessionId: string; readonly activationVersion: number }>(undefined);
  const todayRequested = useRef(false);
  // V10: the «se… allora» box of the study session on screen; the Tutor's first turn waits for it when it is due.
  const returnPlan = useReturnPlanGate(client, (view === 'study' || inNextChoice) && !away ? snapshot.focus.activeSessionId ?? null : null);
  // Not a modal: the conversation is the project's own page, and the menu beside it stays in reach. What it covers is hidden by the style sheet.
  useEffect(() => { if (view !== 'project' && dialog.current && !dialog.current.open) dialog.current.show(); }, [view]);
  const dialogOpen = view !== 'project';
  const dialogChange = useRef(onDialogChange);
  dialogChange.current = onDialogChange;
  useEffect(() => {
    if (!dialogOpen) return;
    dialogChange.current?.(true);
    return () => dialogChange.current?.(false);
  }, [dialogOpen]);
  useEffect(() => { setSelected(initial); }, [initial]);
  // A resume request is consumed once: the map remounts when its tab is shown again and must not reopen an exercise left behind.
  useEffect(() => {
    if (!resume) return;
    onResumeHandled?.();
    setResuming({ exerciseId: resume.exerciseId, back: 'project' });
    setView('resume');
  }, [resume, onResumeHandled]);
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
    // «Ora stai studiando «…».» names the session the view now shows: once it is open, the line has nothing left to say.
    const outcome = choice.message.startsWith('Ora stai studiando') ? '' : choice.message;
    setNextStatus({ busy: false, message: outcome, ...(outcome ? { since: asOf.current } : {}) });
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
  // The address names the view on screen (`:studio`, `:mappa`, `:nodo/<id>`). Every history entry this page adds carries the trail of the
  // views open down to the project page, so the «Indietro» of the interface is the same step as the Back of the browser: going to a view
  // already in the trail goes back in the history, a new view is one entry more.
  const leaving = useRef(false);
  const restoring = useRef(false);
  const showScreen = (screen: string) => {
    const nodeId = screen.startsWith('nodo/') ? decodeURIComponent(screen.slice(5)) : undefined;
    // «Apri conversazione» opens the study also before a node is chosen: the address does the same.
    if (screen === 'studio') { setOrigin('study'); setView('study'); return true; }
    if (screen === 'mappa') { setView('map'); return true; }
    if (nodeId !== undefined && proposal?.concepts.some((concept) => concept.id === nodeId)) { setSelected(nodeId); setView('detail'); return true; }
    nextCommand.current = undefined;
    studyOutcome.current = undefined;
    setView('project');
    return false;
  };
  const show = useRef(showScreen);
  show.current = showScreen;
  const hasProposal = proposal !== undefined;
  useEffect(() => {
    if (!hasProposal) return;
    // A reload, or a link to a view: the address is read once and the view it names opens. A link has no project page under it in the
    // history: it is put there, so that Back from the view is the project and not the page before the link.
    const screen = workspaceScreen(snapshot.projectId);
    if (!screen) return;
    if (!show.current(screen)) { window.history.replaceState({ mentatTrail: [] }, '', workspaceScreenUrl(snapshot.projectId, '')); return; }
    if (screenTrail().length === 0) {
      window.history.replaceState({ mentatTrail: [] }, '', workspaceScreenUrl(snapshot.projectId, ''));
      window.history.pushState({ mentatTrail: [screen] }, '', workspaceScreenUrl(snapshot.projectId, screen));
    }
    restoring.current = true;
  }, [hasProposal, snapshot.projectId]);
  useEffect(() => {
    const onPop = () => {
      leaving.current = false;
      const base = workspaceHash(snapshot.projectId);
      if (window.location.hash !== base && !window.location.hash.startsWith(`${base}:`)) return;
      const screen = workspaceScreen(snapshot.projectId);
      if (!show.current(screen)) { if (screen) window.history.replaceState({ mentatTrail: [] }, '', workspaceScreenUrl(snapshot.projectId, '')); return; }
      // A link followed with the project already on screen (the menu, the palette): like a link from elsewhere, it gets the project page under it.
      if (screenTrail().length === 0) {
        window.history.replaceState({ mentatTrail: [] }, '', workspaceScreenUrl(snapshot.projectId, ''));
        window.history.pushState({ mentatTrail: [screen] }, '', workspaceScreenUrl(snapshot.projectId, screen));
        restoring.current = true;
      }
    };
    window.addEventListener('popstate', onPop);
    window.addEventListener('hashchange', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('hashchange', onPop);
    };
  }, [snapshot.projectId]);
  // The views of a flow in progress (the next node, the closing of a session, a resumed review) have no address of their own.
  const screenOnView = view === 'study' ? 'studio' : view === 'map' ? 'mappa' : view === 'detail' ? `nodo/${encodeURIComponent(selected)}` : view === 'project' ? '' : undefined;
  useEffect(() => {
    if (!hasProposal || screenOnView === undefined || leaving.current) return;
    if (restoring.current) { restoring.current = false; return; }
    const base = workspaceHash(snapshot.projectId);
    if (window.location.hash !== base && !window.location.hash.startsWith(`${base}:`)) return;
    const current = workspaceScreen(snapshot.projectId);
    if (screenOnView === current) return;
    const trail = screenTrail();
    const back = screenOnView === '' ? trail.length : trail.includes(screenOnView) ? trail.length - 1 - trail.lastIndexOf(screenOnView) : 0;
    if (back > 0) { leaving.current = true; window.history.go(-back); return; }
    const url = workspaceScreenUrl(snapshot.projectId, screenOnView);
    if (screenOnView === '') window.history.replaceState({ mentatTrail: [] }, '', url);
    // The detail of a node leads to its study: the study takes the detail's place, and Back from the study is the page before both.
    else if (screenOnView === 'studio' && current.startsWith('nodo/') && trail.length > 0) window.history.replaceState({ mentatTrail: [...trail.slice(0, -1), screenOnView] }, '', url);
    else window.history.pushState({ mentatTrail: [...trail, screenOnView] }, '', url);
  }, [hasProposal, screenOnView, snapshot.projectId]);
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
      setNextStatus({ busy: false, message: 'Sessione in pausa.' });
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
        setNextStatus({ busy: false, message: 'Questa sessione non è più attiva: è stata messa in pausa o lasciata in un’altra scheda.' });
      } else setNextStatus({ busy: false, message: 'Non è stato possibile mettere in pausa la sessione. Riprova.' });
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
        setNextStatus({ busy: false, message: 'Il piano di oggi non propone più ripassi da iniziare.' });
        return;
      }
      setNextStatus({ busy: false, message: '' });
      setView('project');
      onReview({ projectId: proposed.projectId, plan });
    } catch {
      setNextStatus({ busy: false, message: 'Non è stato possibile aprire il piano di oggi. Riprova.' });
    }
  }
  function pickNode(nodeId: string, access: 'recommendation' | 'learner_request', newChat?: true) {
    const attempt = Symbol();
    choiceAttempt.current = attempt;
    setChoice({ busy: true, message: '' });
    const showOutcome = (message: string) => {
      if (studyOutcome.current === attempt) { if (!message.startsWith('Ora stai studiando')) setNextStatus({ busy: false, message, since: asOf.current }); }
      else if (choiceAttempt.current === attempt) setChoice({ busy: false, message });
    };
    let confirmed = false;
    void onChoose(nodeId, access, inNextChoice ? nextChoice : undefined, (message) => {
      confirmed = true;
      showOutcome(message);
    }, newChat).then((message) => {
      if (!confirmed) showOutcome(message);
    });
  }
  const resumable = resumableEvaluations(snapshot);
  const nodeResumable = node ? resumable.filter((exercise) => displayed.targets.some((target) => target.conceptId === node.id && target.id === exercise.targetId)) : [];
  const openResume = (exerciseId: string, back: 'project' | 'detail') => { setResuming({ exerciseId, back }); setView('resume'); };
  const resumed = resuming ? (snapshot.exercises ?? []).find((exercise) => exercise.exerciseId === resuming.exerciseId)
    ?? snapshot.focus.sessions.flatMap((session) => session.activities).find((activity) => activity.exerciseId === resuming.exerciseId) : undefined;
  const resumeList = (exercises: readonly ExerciseView[], back: 'project' | 'detail') => <ul className="list-rows roadmap-resume-list">{exercises.map((exercise) => <li key={exercise.exerciseId}>
    <Icon name="alert" />
    <button type="button" className="ghost" data-testid={`resume-evaluation-${exercise.exerciseId}`} onClick={() => openResume(exercise.exerciseId, back)}>Riprendi la valutazione: {exercise.item?.prompt ?? exercise.exerciseId}</button>
  </li>)}</ul>;
  const activeState = active ? states[active] : undefined;
  const backButton = (testId: string, onClick: () => void, label = 'Indietro') => <button type="button" className="ghost roadmap-back" data-testid={testId} onClick={onClick}><Icon name="arrowLeft" />{label}</button>;
  return <>
    {leaveToEnd && <LeaveExerciseDialog ending busy={nextStatus.busy}
      onBack={() => setLeaveToEnd(undefined)}
      onDontKnow={() => { const exerciseId = leaveToEnd; setLeaveToEnd(undefined); void endSession(exerciseId); }} />}
    {leaveToChoose && <LeaveExerciseDialog choosingNode busy={nextStatus.busy}
      onBack={() => setLeaveToChoose(undefined)}
      onDontKnow={() => { const confirmed = leaveToChoose; setLeaveToChoose(undefined); void requestNext(confirmed); }} />}
    {view === 'project' && <div className="roadmap-entry">
      <div className="roadmap-entry-bar">
        {/* The overview above carries the one primary action («Studia ora» / «Riprendi»): these are the quieter ways in. */}
        <button type="button" data-testid={`roadmap-open-conversation-${snapshot.projectId}`} onClick={() => setView('study')}><Icon name="chat" />Apri conversazione</button>
        <button type="button" data-testid={`roadmap-open-map-${snapshot.projectId}`} onClick={() => openMap('project')}><Icon name="map" />Apri mappa</button>
        {snapshot.roadmapPatch && <button type="button" className="roadmap-patch-open" data-testid={`roadmap-open-patch-${snapshot.projectId}`} onClick={() => { chooseSide(true); setView('study'); }}><Icon name="bell" />Modifica della roadmap in attesa — apri la proposta {snapshot.roadmapPatch.version}</button>}
      </div>
      <ul className="roadmap-node-list" aria-label="Nodi della roadmap">{proposal.concepts.map((item) => {
        const state = states[item.id]!;
        const mark = marks[item.id];
        return <li key={item.id}><button type="button" className="roadmap-node-row" data-availability={state.availability} data-testid={`roadmap-node-detail-${snapshot.projectId}-${item.id}`}
          aria-label={`${item.title}: ${state.availability}${mark ? `, ${outcomesWords(mark)}` : ''}`} onClick={() => { setSelected(item.id); setDetailBack('project'); setView('detail'); }}>
          <span className="node-dot" aria-hidden="true" />
          <span className="row-main"><span className="row-title">{item.title}{item.id === active && <Badge tone="accent">in studio</Badge>}</span><span className="row-meta">{state.progress} · {learnedObjectives(state.learnedTargets, state.totalTargets)}</span></span>
          <span className="roadmap-node-row-badges">
            {mark ? <Badge tone="info" dot>{outcomesWords(mark)}</Badge> : null}
            {state.recommended && <Badge tone="accent">Consigliato</Badge>}
            <Badge tone={AVAILABILITY_TONE[state.availability]}>{state.availability}</Badge>
          </span>
          <Icon name="chevronRight" />
        </button></li>;
      })}</ul>
      {resumable.length > 0 && <section className="roadmap-entry-section" aria-label="Valutazioni da riprendere" data-testid="evaluations-to-resume"><h3>{resumable.length} {resumable.length === 1 ? 'valutazione' : 'valutazioni'} da riprendere</h3>{resumeList(resumable, 'project')}</section>}
      {(snapshot.roadmap?.proposal?.archivedConcepts?.length ?? 0) > 0 && <section className="roadmap-entry-section roadmap-archived" aria-label="Archiviati"><h3>Archiviati</h3><p className="muted">Nodi tolti dalla roadmap attiva: restano consultabili con i loro obiettivi e le prove già fatte, ma non entrano nelle nuove attività.</p><ul className="list-rows">{snapshot.roadmap!.proposal!.archivedConcepts!.map((entry) => <li key={entry.concept.id}><div className="row-main"><span className="row-title"><strong>{entry.concept.title}</strong> <span className="row-meta">(archiviato il {new Date(entry.archivedAt).toLocaleDateString('it-IT')})</span></span><ul className="roadmap-archived-targets">{entry.targetIds.map((targetId) => {
        // Outcomes of archived nodes stay consultable and contestable through the same panel; no new activity starts here.
        const trials = (snapshot.exercises ?? []).filter((exercise) => exercise.targetId === targetId && exercise.phase === 'evaluated');
        return <li key={targetId}>{archivedTargetStatement(snapshot.roadmap!.proposal!, targetId)}: {trials.length === 1 ? '1 prova valutata' : `${trials.length} prove valutate`}{trials.length > 0 && <ul>{trials.map((exercise) => <li key={exercise.exerciseId}>
          <button type="button" className="small" data-testid={`archived-outcome-${exercise.exerciseId}`} onClick={() => { setResuming({ exerciseId: exercise.exerciseId, back: 'project', archived: true }); setView('resume'); }}>Apri l’esito: {exercise.item?.prompt ?? exercise.exerciseId}</button>
        </li>)}</ul>}</li>;
      })}</ul></div></li>)}</ul></section>}
    </div>}
    {view !== 'project' && <dialog ref={dialog} className="roadmap-screen" aria-label="Vista della roadmap" data-view={view}
      onKeyDown={(event) => {
        // Escape goes one step back, as it did when this view was a modal: first out of what is open over the conversation.
        if (event.key !== 'Escape' || event.defaultPrevented) return;
        event.preventDefault();
        if (view === 'study' && sectionsOpen) {
          setSectionsOpen(false);
          sectionsToggle.current?.focus();
        } else if (view === 'study' && sideShown && !wideWindow) closeSide();
        else goBack();
      }}>
      {view === 'resume' && (() => {
        const graded = resumed?.phase === 'evaluated';
        // A graded outcome leads back to studying its node: the same path as «Studia questo nodo».
        const resumedNode = resumed && !resuming?.archived ? displayed.targets.find((target) => target.id === resumed.targetId)?.conceptId : undefined;
        const toStudy = graded && resumedNode && states[resumedNode] ? resumedNode : undefined;
        return <div className="roadmap-screen-page">
          <div className="roadmap-screen-bar">{backButton(`roadmap-resume-back-${snapshot.projectId}`, () => setView(resuming?.back ?? 'project'))}<h2>{resuming?.archived ? 'Esito di un nodo archiviato' : graded ? 'Esito della prova' : 'Valutazione da riprendere'}</h2>
            {toStudy && <button type="button" className="primary roadmap-screen-bar-action" data-testid={`roadmap-resume-study-${snapshot.projectId}`} disabled={choice.busy} aria-busy={choice.busy} onClick={() => {
              if (toStudy === active) { setView('study'); return; }
              pickNode(toStudy, states[toStudy]!.availability === 'più avanti' ? 'learner_request' : 'recommendation');
            }}><Icon name="chat" />Torna alla conversazione</button>}</div>
          {resumed
            ? <ExercisePanel key={resumed.exerciseId} exercise={resumed} client={client} showQuestion providerBusy={providerBusyNotice(provisionals, 'workId' in resumed ? resumed.workId : undefined)} />
            : <EmptyState icon="info" title="Questa valutazione non è più disponibile." />}
          {toStudy && <p role="status">{choice.busy ? 'Cambio del nodo in corso…' : choice.message}</p>}
        </div>;
      })()}
      {(view === 'study' || inNextChoice) && <div className="roadmap-study-view" hidden={view !== 'study'}>
        <header className="roadmap-session-header" aria-label="Azioni della sessione">
          <button type="button" className="icon-button session-nav-toggle" data-testid={`study-open-nav-${snapshot.projectId}`} aria-label="Apri il menu" onClick={openNavigation}><Icon name="menu" /></button>
          <div className="session-heading">
            <p className="session-project">{snapshot.topic}</p>
            {activeTitle && <p className="session-node" data-testid="study-active-node"><span className="session-node-label">Nodo attivo:</span> <strong>{activeTitle}</strong></p>}
            {activeState && !away && <span className="session-progress"><progress max={Math.max(1, activeState.totalTargets)} value={activeState.learnedTargets} aria-hidden="true" /><span>{learnedObjectives(activeState.learnedTargets, activeState.totalTargets)}</span></span>}
          </div>
          <div className="session-actions">
            {/* On a phone the conversation puts here the control of the chat's nodes (ONECHAT). */}
            <div className="session-chat-nodes" id={chatNodesSlotId(snapshot.projectId)} />
            <button type="button" ref={sectionsToggle} className="ghost session-sections-toggle" data-testid={`study-sections-${snapshot.projectId}`} aria-expanded={sectionsOpen} aria-controls={sectionsId} onClick={() => setSectionsOpen((open) => !open)}>Sezioni<Icon name="chevronDown" /></button>
            {active && !away && <button type="button" data-testid={`study-next-node-${snapshot.projectId}`} disabled={nextStatus.busy} onClick={() => void requestNext()}><Icon name="arrowRight" /><span className="session-action-label">Prossimo nodo</span></button>}
            {active && !away && <SessionMenu projectId={snapshot.projectId} disabled={nextStatus.busy} onEnd={() => void endSession()} />}
          </div>
          {/* The sections of the project, one command each: a row on a wide window, a list under «Sezioni» on a phone. */}
          <nav id={sectionsId} className="session-sections" aria-label="Sezioni del progetto" data-open={sectionsOpen || undefined}>
            <button type="button" data-testid={`study-back-${snapshot.projectId}`} onClick={fromHead(leaveStudy)}><Icon name="map" />Roadmap</button>
            <button type="button" data-testid={`study-open-map-${snapshot.projectId}`} onClick={fromHead(() => openMap('study'))}><Icon name="external" />Mappa</button>
            <button type="button" ref={practiceToggle} data-testid={`study-side-toggle-${snapshot.projectId}`} aria-pressed={sideShown} onClick={() => { setSectionsOpen(false); chooseSide(!sideShown); }}><Icon name="bolt" />Esercizi</button>
            {STUDY_SECTIONS.map((section) => <button key={section.tab} type="button" data-testid={`study-section-${section.tab}-${snapshot.projectId}`} onClick={fromHead(() => openWorkspace(snapshot.projectId, section.tab))}><Icon name={section.icon} />{section.label}</button>)}
          </nav>
        </header>
        {(nextStatus.message || notice) && <p className="session-status" role="status">{nextStatus.message || notice}</p>}
        <div className="roadmap-study" data-side={sideShown || undefined}><section className="roadmap-study-main">
          {!away && <ReturnPlanPrompt client={client} gate={returnPlan} />}
          <TutorConversation key={away?.sessionId ?? snapshot.focus.activeSessionId ?? ''} snapshot={snapshot} provisionals={provisionals} away={away} onFollow={onFollow} holdStart={returnPlan.holdTutor}
            start={<StudyStartCard busy={choice.busy} message={choice.message} onPick={pickNode} onMap={() => openMap('study')}
              nodes={recommendations.slice(0, 3).map(({ conceptId, access }) => ({ conceptId, access, title: proposal.concepts.find((item) => item.id === conceptId)?.title ?? conceptId }))} />}
            // The blocks of the thread that are not messages, in the order they matter: today's review, a change to the roadmap waiting for
            // an answer, the pretest, the step after a finished node. One of them at most asks for an action with the accent.
            cards={<>
              {!away && nextStep?.kind !== 'review' && <StudyReviewCard snapshot={snapshot} client={client} busy={nextStatus.busy} onOpen={(plan) => {
                if (!plan) { openWorkspace(snapshot.projectId, 'ripasso'); return; }
                setView('project');
                onReview({ projectId: snapshot.projectId, plan });
              }} />}
              {!sideShown && snapshot.roadmapPatch && snapshot.roadmapPatch.status !== 'applied' && <section className="thread-card" data-level="proposal" aria-label="Modifica della roadmap in attesa" data-testid="study-patch-card">
                <span className="thread-card-icon" aria-hidden="true"><Icon name="bell" /></span>
                <div className="thread-card-body">
                  <p className="thread-card-title">Modifica della roadmap (proposta {snapshot.roadmapPatch.version})</p>
                  <p className="thread-card-text">{snapshot.roadmapPatch.status === 'proposed' ? 'Da confermare: nulla cambia finché non la confermi.' : snapshot.roadmapPatch.status === 'pending' ? 'In preparazione.' : 'Non riuscita: puoi chiederne un’altra.'}</p>
                </div>
                <button type="button" data-testid={`study-patch-open-${snapshot.projectId}`} onClick={() => chooseSide(true)}>Apri la proposta</button>
              </section>}
              {!away && snapshot.pretest && (snapshot.pretest.status === 'running' || (!active && ['offered', 'concluded'].includes(snapshot.pretest.status))) && <PretestPanel snapshot={snapshot} provisionals={provisionals} client={client} onReload={onReload}
                onChoose={(nodeId, access, _startHere, onConfirmation) => onChoose(nodeId, access, undefined, onConfirmation)} />}
              {nextStep && <section className="next-step" aria-label="Passo proposto">
                <p role="status">{nextStep.kind === 'review' ? 'Hai ripassi in scadenza nel tempo di oggi.'
                  : nextStep.kind === 'optional_recap' ? 'Se vuoi, puoi chiedere al Tutor un breve ripasso prima di proseguire.'
                  : nextStep.kind === 'choose_node' ? 'Scegli su quale nodo proseguire.' : 'Puoi continuare con un nodo consigliato.'}</p>
                {nextStep.kind === 'review' && <button type="button" className="primary" data-testid={`study-show-review-${snapshot.projectId}`} disabled={nextStatus.busy} aria-busy={nextStatus.busy} onClick={() => void showReview()}><Icon name="repeat" />Vedi i ripassi di oggi</button>}
                {(nextStep.kind === 'recommended_nodes' || nextStep.kind === 'choose_node') && <button type="button" className="primary" data-testid={`study-choose-node-${snapshot.projectId}`} disabled={nextStatus.busy} aria-busy={nextStatus.busy} onClick={() => void requestNext()}><Icon name="arrowRight" />Scegli un nodo</button>}
              </section>}
            </>} />
        </section>
        {/* Beside the conversation on a wide window, over it on a narrower one: the reduced map, the exercises of the node, the project's attachments, the changes to the roadmap. */}
        {sideShown && <aside className="study-panel" aria-label="Mappa ed esercizi">
          <div className="study-panel-head"><h2>Mappa ed esercizi</h2><button type="button" autoFocus={!wideWindow} className="icon-button" data-testid={`study-side-close-${snapshot.projectId}`} aria-label="Chiudi il pannello" onClick={closeSide}><Icon name="x" /></button></div>
          <div className="roadmap-mini"><Graph proposal={displayed} selected={selected} onSelect={(id) => { setSelected(id); setOverlayOpen(false); openMap('study'); }} states={states} changes={changes} outcomes={marks} compact /></div>
          <div className="roadmap-study-side">
            <StudyPractice key={`${activeSessionId}:${active}`} snapshot={snapshot} conceptId={active} client={client} onReload={onReload} disabled={away !== null || !!openExercise} />
            <AttachmentsView snapshot={snapshot} client={client} />
            <RoadmapPatchCard snapshot={snapshot} client={client} onReload={onReload} />
          </div>
        </aside>}
        </div>
      </div>}
      {view === 'closed' && closed && <div className="roadmap-screen-page"><SessionClosureCard closure={closed} nodeTitle={proposal.concepts.find((item) => item.id === closed.nodeId)?.title ?? closed.nodeId}
        onProject={() => setView('project')} onToday={() => { todayRequested.current = true; setView('project'); }} /></div>}
      {view === 'next' && <section className="roadmap-screen-page next-choice" aria-label="Scelta del prossimo nodo">
        <div className="roadmap-screen-bar">{backButton(`next-choice-back-${snapshot.projectId}`, leaveNextChoice, 'Torna alla conversazione')}<h2>Scegli il prossimo nodo</h2></div>
        {recommendations.length > 0 ? <ul className="next-choice-list" aria-label="Nodi consigliati">{recommendations.map(({ conceptId, access }) => <li key={conceptId}>
          <button type="button" className="next-choice-node" data-availability={states[conceptId]?.availability} data-testid={`next-choice-node-${conceptId}`} disabled={choice.busy} onClick={() => pickNode(conceptId, access)}><span className="node-dot" aria-hidden="true" />{proposal.concepts.find((node) => node.id === conceptId)?.title ?? conceptId}<Icon name="chevronRight" /></button>
        </li>)}</ul> : <p className="muted">Nessun altro nodo è consigliato al momento. Puoi comunque sceglierne uno dalla mappa.</p>}
        <div className="actions"><button type="button" data-testid={`next-choice-open-map-${snapshot.projectId}`} onClick={() => openMap('next')}><Icon name="map" />Scegli dalla mappa</button></div>
        <p role="status">{choice.busy ? 'Cambio del nodo in corso…' : choice.message}</p>
      </section>}
      {view === 'map' && <div className="roadmap-screen-page">
        <div className="roadmap-screen-bar">{backButton(`roadmap-map-back-${snapshot.projectId}`, () => setView(origin))}<h2>Mappa della roadmap</h2></div>
        {preview && <Callout tone="warning">Anteprima della modifica: le modifiche non sono applicate alla roadmap.</Callout>}
        <div className="roadmap-map-layout">
          <Graph proposal={displayed} selected={selected} onSelect={(id) => { setSelected(id); setDetailBack('map'); setView('detail'); }} states={states} changes={changes} outcomes={marks} />
          <section className="roadmap-legend"><h3>Legenda</h3>
            <ul className="roadmap-legend-list">
              {(Object.keys(AVAILABILITY_TONE) as NodeState['availability'][]).map((availability) => <li key={availability}><span className="node-dot" data-availability={availability} aria-hidden="true" />{availability}</li>)}
              <li><span className="node-tag" data-tone="accent">Consigliato</span> nodo consigliato</li>
              <li><span className="node-tag" data-tone="info">esiti</span> esiti da vedere</li>
              <li><svg className="roadmap-legend-edge" aria-hidden="true" width="28" height="8"><line x1="0" y1="4" x2="28" y2="4" stroke="currentColor" strokeWidth="1.25" strokeDasharray="5 4" /></svg> arco nascosto</li>
            </ul>
            <Disclosure summary="Come leggere la mappa"><p>Il pallino colorato e il bordo indicano la disponibilità; il testo distingue progresso storico e stato attuale. L’etichetta «Consigliato» segnala il nodo consigliato. Le linee tratteggiate sono archi nascosti. L’etichetta «esiti da vedere» segnala valutazioni concluse su una sessione in pausa: le trovi riprendendo il nodo.</p></Disclosure>
          </section>
        </div>
      </div>}
      {view === 'detail' && <div className="roadmap-screen-page roadmap-detail-page">
        <div className="roadmap-screen-bar">{backButton(`roadmap-detail-back-${snapshot.projectId}`, () => setView(detailBack))}<h2>Dettaglio del nodo</h2></div>
        {preview && <Callout tone="warning">Anteprima della modifica: le modifiche non sono applicate alla roadmap.</Callout>}
        {node && <div className="node-detail">
          <section className="node-detail-head" data-availability={states[node.id]?.availability}>
            <div className="node-detail-title">
              <div className="node-detail-titlebar"><h3><span className="node-dot" aria-hidden="true" />{node.title}</h3>{activeNode && states[node.id]!.progress === 'appreso' ? <Badge tone="success" dot>Appreso</Badge> : activeNode && states[node.id]!.recommended ? <Badge tone="accent" dot>Consigliato</Badge> : null}</div>
              {changes[node.id] && <p><Badge tone="warning">Anteprima: {changes[node.id]}.</Badge></p>}
              {/* One headline badge in the title; the state in words below, each fact only when it says something. */}
              {activeNode && (() => { const state = states[node.id]!; return <dl className="node-facts">
                <div><dt>Disponibilità:</dt> <dd>{state.availability}</dd></div>
                <div><dt>Progresso storico:</dt> <dd>{state.progress}</dd></div>
                <div><dt>Obiettivi appresi:</dt> <dd>{state.learnedTargets} di {state.totalTargets}</dd></div>
                {state.mastery !== 'non disponibile' && <div><dt>Padronanza corrente:</dt> <dd>{state.mastery}</dd></div>}
                {state.memory !== 'non disponibile' && <div><dt>Memoria:</dt> <dd>{state.memory}</dd></div>}
                {marks[node.id] ? <div><dt>Esiti:</dt> <dd>{outcomesWords(marks[node.id]!)} alla ripresa del nodo</dd></div> : null}
              </dl>; })()}
            </div>
            {activeNode && <div className="node-detail-cta">
              <button type="button" className="primary large" data-testid={`study-node-${node.id}`} disabled={choice.busy} aria-busy={choice.busy && verifying === undefined} onClick={() => {
                if (node.id === active) { if (inNextChoice) leaveNextChoice(); else setView('study'); return; }
                pickNode(node.id, states[node.id]!.availability === 'più avanti' ? 'learner_request' : 'recommendation');
              }}><Icon name={states[node.id]!.availability === 'più avanti' ? 'arrowRight' : 'book'} />{states[node.id]!.availability === 'più avanti' ? 'Prosegui comunque' : 'Studia questo nodo'}</button>
              {/* ONECHAT: «Studia questo nodo» moves the chat in course; «Nuova chat» leaves it in pause and starts another on this node. */}
              {chatActive && <button type="button" data-testid={`new-chat-node-${node.id}`} disabled={choice.busy} onClick={() => pickNode(node.id, states[node.id]!.availability === 'più avanti' ? 'learner_request' : 'recommendation', true)}><Icon name="plus" />Nuova chat</button>}
              <p role="status" aria-live="polite">{choice.busy ? 'Cambio del nodo in corso…' : choice.message}</p>
            </div>}
          </section>
          {snapshot.focus.access.filter((grant) => grant.conceptId === node.id && grant.mode === 'relaxed').map((grant) => <Callout key={grant.requestId} tone="warning" icon="lock"><p>Accesso con riserva. {grant.reasons.map((reason) => {
            const title = proposal.concepts.find((item) => item.id === reason.prerequisiteId)?.title ?? reason.prerequisiteId;
            const why = reason.reason === 'learner_request' ? 'hai scelto di proseguire' : reason.reason === 'first_pass' ? 'prima esplorazione' : 'indicazione del pretest';
            return `${title}: ${why} (affrontati ${reason.attemptedTargetCount}/${reason.targetCount}, appresi ${reason.learnedTargetCount}/${reason.targetCount})`;
          }).join('; ')}.</p></Callout>)}
          <div className="node-detail-grid">
            <section className="node-section">
              <h4>Obiettivi</h4>
              <ul className="list-rows node-targets">{(changes[node.id] === 'nodo archiviato' ? proposal.targets : displayed.targets).filter((target) => target.conceptId === node.id).map((target) => <li key={target.id}><Icon name="target" />{target.statement}</li>)}</ul>
            </section>
            <section className="node-section">
              <h4>{activeNode ? 'Prerequisiti effettivi' : 'Prerequisiti proposti'}</h4>
              {(activeNode ?? node).prerequisiteIds.length ? <ul className="list-rows node-prerequisites">{(activeNode ?? node).prerequisiteIds.map((id) => {
                const prerequisite = snapshot.focus.availability.find((item) => item.conceptId === node.id)?.prerequisites.find((item) => item.conceptId === id);
                return <li key={id}><div className="row-main"><span className="row-title">{displayed.concepts.find((item) => item.id === id)?.title ?? id}</span>{prerequisite && <>
                  <progress max={Math.max(1, prerequisite.requiredLearnedTargetCount)} value={Math.min(prerequisite.learnedTargetCount, prerequisite.requiredLearnedTargetCount)} aria-hidden="true" />
                  <p className="row-meta">{prerequisiteReadiness(prerequisite)}</p>
                </>}</div></li>;
              })}</ul> : <p className="muted">Nessun prerequisito.</p>}
            </section>
          </div>
          <ConceptCodeRefs codeRefs={node.codeRefs} projectId={snapshot.projectId} />
          {nodeResumable.length > 0 && <section className="node-section"><h4>Valutazioni da riprendere</h4>{resumeList(nodeResumable, 'detail')}</section>}
          {activeNode && <section className="node-section node-checks">
            <h4>Conosci già questo argomento?</h4>
            <p className="node-checks-lede">Puoi verificare tutto il nodo o un solo obiettivo. Supera la prova senza aiuti per segnare l’obiettivo come appreso. Per esercitarti durante lo studio, scegli «Mettiti alla prova» nella conversazione.</p>
            <TestOutPanel snapshot={snapshot} conceptId={node.id} provisionals={provisionals} client={client} onReload={onReload} />
          {proposal.targets.filter((target) => target.conceptId === node.id).map((target) => {
            const last = snapshot.exercises?.findLast((exercise) => exercise.targetId === target.id && !exercise.sessionId);
            return <div className="node-check" key={target.id}>
              <button type="button" data-testid={`verify-target-${target.id}`} disabled={choice.busy} aria-busy={choice.busy && verifying === target.id} onClick={() => {
                setVerifying(target.id);
                setChoice({ busy: true, message: '' });
                void client.administerExercise(snapshot.projectId, { commandId: newCommandId(), targetId: target.id, testOut: true })
                  .then(() => client.getProject(snapshot.projectId)).then(onReload)
                  .then(() => setChoice({ busy: false, message: '' }))
                  .catch((error: unknown) => setChoice({ busy: false, message: error instanceof MentatApiError && error.details && 'conflictType' in error.details && error.details.conflictType === 'exercise_answer_required'
                    ? 'Hai già una prova aperta: rispondi prima a quella.' : 'Verifica non disponibile. Puoi continuare con la chat.' }))
                  .finally(() => setVerifying(undefined));
              }}><Icon name="check" />Verifica questo obiettivo: {target.statement}</button>
              <ExercisePreparationStatus snapshot={snapshot} targetId={target.id} level={target.requiredLevel} client={client} onReload={onReload} />
              {last && last.exerciseId !== snapshot.testOut?.currentExerciseId && last.exerciseId !== snapshot.pretest?.currentExerciseId &&
                <ExercisePanel key={last.exerciseId} exercise={last} client={client} focusOnOpen={false} providerBusy={providerBusyNotice(provisionals, 'workId' in last ? last.workId : undefined)} />}
            </div>;
          })}
          </section>}
        </div>}
      </div>}
      {qa}
    </dialog>}
  </>;
}
