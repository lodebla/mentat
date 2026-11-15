'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectSnapshot } from '@mentat/contract';
import { layoutRoadmapMap } from '@mentat/engine';
import { TutorConversation } from './tutor-conversation';
import type { ProvisionalDisplay } from './provisional-state';

type Proposal = NonNullable<NonNullable<ProjectSnapshot['roadmap']>['proposal']>;
export type NodeState = { progress: 'non iniziato' | 'in corso' | 'appreso'; availability: 'disponibile' | 'non ancora raccomandato' | 'consigliabile con riserva' | 'aperto con riserva'; mastery: 'non disponibile' | 'da riconfermare' | 'consolidata'; memory: 'non disponibile' | 'da ripassare' | 'consolidata'; recommended: boolean; learnedTargets: number; totalTargets: number };

export function describeMapState(state: NodeState): string {
  return `Progresso storico: ${state.progress}, ${state.learnedTargets} di ${state.totalTargets} obiettivi appresi. Disponibilità: ${state.availability}. Padronanza corrente: ${state.mastery}. Memoria: ${state.memory}. ${state.recommended ? 'Consigliato.' : 'Non consigliato.'}`;
}

export function Graph({ proposal, selected, onSelect, states, compact }: { proposal: Proposal; selected: string; onSelect: (id: string) => void; states: Record<string, NodeState>; compact?: boolean }) {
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
        {graph.nodes.map((node) => { const concept = proposal.concepts.find((item) => item.id === node.id)!; const state = states[node.id]!; return <button type="button" key={node.id} className="roadmap-node" data-availability={state.availability} aria-pressed={selected === node.id} aria-label={`${concept.title}. ${describeMapState(state)}`} onClick={() => onSelect(node.id)} style={{ left: node.row * 230 + 10, top: node.level * 240 + 20 }}><strong>{concept.title}</strong><span>{state.progress}{state.progress !== 'appreso' && ` · ${state.availability}`}</span><span>{state.learnedTargets}/{state.totalTargets} obiettivi appresi</span><progress max={Math.max(1, state.totalTargets)} value={state.learnedTargets} aria-hidden="true" />{state.recommended && <span>→ Consigliato</span>}<span>● Padronanza: {state.mastery}</span><span>● Memoria: {state.memory}</span></button>; })}
      </div>
    </div>
  </section>;
}

export function RoadmapMap({ snapshot, provisionals, onChoose }: { snapshot: ProjectSnapshot; provisionals: readonly ProvisionalDisplay[]; onChoose: (nodeId: string, access: 'recommendation' | 'learner_request') => void }) {
  const proposal = snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal : undefined;
  const active = snapshot.focus.sessions.find((session) => session.sessionId === snapshot.focus.activeSessionId)?.nodeId;
  const initial = proposal?.concepts.find((node) => node.id === active)?.id ?? proposal?.concepts.find((node) => node.prerequisiteIds.length === 0)?.id ?? proposal?.concepts[0]?.id ?? '';
  const [selected, setSelected] = useState(initial);
  const [view, setView] = useState<'project' | 'study' | 'map' | 'detail'>('project');
  const [origin, setOrigin] = useState<'project' | 'study'>('project');
  const [detailBack, setDetailBack] = useState<'map' | 'project'>('map');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (view !== 'project' && dialog.current && !dialog.current.open) dialog.current.showModal(); }, [view]);
  useEffect(() => { setSelected(initial); }, [initial]);
  if (!proposal) return null;
  const states = Object.fromEntries(proposal.concepts.map((node) => {
    const projection = snapshot.focus.availability.find((item) => item.conceptId === node.id);
    return [node.id, {
      progress: projection?.progress === 'learned' ? 'appreso' : projection?.progress === 'learning' ? 'in corso' : 'non iniziato',
      availability: projection?.availability === 'available' ? 'disponibile' : projection?.availability === 'available_relaxed'
        ? projection.isOpen ? 'aperto con riserva' : 'consigliabile con riserva' : 'non ancora raccomandato',
      mastery: 'non disponibile', memory: 'non disponibile', recommended: projection?.availability === 'available_relaxed' && !projection.isOpen,
      learnedTargets: projection?.learnedTargetCount ?? 0, totalTargets: projection?.targetCount ?? proposal.targets.filter((target) => target.conceptId === node.id).length,
    } satisfies NodeState];
  }));
  const node = proposal.concepts.find((item) => item.id === selected);
  const openMap = (from: 'project' | 'study') => { setOrigin(from); setView('map'); };
  return <>
    {view === 'project' && <div><button type="button" onClick={() => setView('study')}>Apri conversazione</button> <button type="button" onClick={() => openMap('project')}>Apri mappa</button>
      <ul aria-label="Nodi del percorso">{proposal.concepts.map((item) => <li key={item.id}><button type="button" onClick={() => { setSelected(item.id); setDetailBack('project'); setView('detail'); }}>{item.title}: {states[item.id]!.availability}</button></li>)}</ul>
    </div>}
    {view !== 'project' && <dialog ref={dialog} className="roadmap-screen" aria-label="Vista del percorso" onCancel={(event) => { event.preventDefault(); setView(view === 'detail' ? detailBack : view === 'map' ? origin : 'project'); }}>
      {view === 'study' && <><button type="button" onClick={() => setView('project')}>Indietro al progetto</button><div className="roadmap-study"><section><TutorConversation snapshot={snapshot} provisionals={provisionals} /><button type="button" onClick={() => openMap('study')}>Percorso</button></section><aside className="roadmap-mini"><Graph proposal={proposal} selected={selected} onSelect={(id) => { setSelected(id); openMap('study'); }} states={states} compact /></aside></div></>}
      {(view === 'map' || view === 'detail') && <><button type="button" onClick={() => setView(view === 'detail' ? detailBack : origin)}>Indietro</button><h2>{view === 'map' ? 'Mappa del percorso' : 'Dettaglio del nodo'}</h2>{view === 'map' && <><Graph proposal={proposal} selected={selected} onSelect={(id) => { setSelected(id); setDetailBack('map'); setView('detail'); }} states={states} /><section><h3>Legenda</h3><p>Il bordo indica la disponibilità; il testo distingue progresso storico e stato attuale. La freccia segnala il nodo consigliato. Le linee tratteggiate sono archi nascosti.</p></section></>}{node && <section><h3>{node.title}</h3><p>{describeMapState(states[node.id]!)}</p><h4>Prerequisiti effettivi</h4>{node.prerequisiteIds.length ? <ul>{node.prerequisiteIds.map((id) => {
        const prerequisite = snapshot.focus.availability.find((item) => item.conceptId === node.id)?.prerequisites.find((item) => item.conceptId === id);
        return <li key={id}><span>{proposal.concepts.find((item) => item.id === id)?.title ?? id}</span>{prerequisite && <p>{prerequisite.targetCount} target totali; {prerequisite.attemptedTargetCount} distinti affrontati; {prerequisite.learnedTargetCount} appresi; soglia richiesta: {prerequisite.requiredLearnedTargetCount}.{prerequisite.pretestClassification && ` Pretest: ${prerequisite.pretestClassification}.`}</p>}</li>;
      })}</ul> : <p>Nessun prerequisito.</p>}<h4>Obiettivi</h4><ul>{proposal.targets.filter((target) => target.conceptId === node.id).map((target) => <li key={target.id}>{target.statement}</li>)}</ul>
      {snapshot.focus.access.filter((grant) => grant.conceptId === node.id && grant.mode === 'relaxed').map((grant) => <p key={grant.requestId}>Accesso con riserva: {grant.reasons.map((reason) => `${proposal.concepts.find((item) => item.id === reason.prerequisiteId)?.title ?? reason.prerequisiteId}: ${reason.reason === 'learner_request' ? 'scelta del learner' : reason.reason === 'first_pass' ? 'prima esplorazione' : 'pretest'} (${reason.attemptedTargetCount}/${reason.targetCount} affrontati, ${reason.learnedTargetCount}/${reason.requiredLearnedTargetCount} appresi)`).join('; ')}.</p>)}
      <button type="button" onClick={() => onChoose(node.id, states[node.id]!.availability === 'non ancora raccomandato' ? 'learner_request' : 'recommendation')}>{states[node.id]!.availability === 'non ancora raccomandato' ? 'Prosegui comunque' : 'Studia questo nodo'}</button></section>}</>}
    </dialog>}
  </>;
}
