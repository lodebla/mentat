'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProjectSnapshot } from '@mentat/contract';
import { layoutRoadmapMap } from '@mentat/engine';
import type { MentatClient } from '@mentat/sdk';
import { RoadmapPatchCard } from './roadmap-patch';

type Proposal = NonNullable<NonNullable<ProjectSnapshot['roadmap']>['proposal']>;
export type NodeState = { progress: 'non iniziato' | 'in corso' | 'appreso'; availability: 'disponibile' | 'non disponibile' | 'consigliabile con riserva' | 'aperto con riserva'; mastery: 'non disponibile' | 'da riconfermare' | 'consolidata'; memory: 'non disponibile' | 'da ripassare' | 'consolidata'; recommended: boolean; learnedTargets: number; totalTargets: number };

export function describeMapState(state: NodeState): string {
  return `Progresso storico: ${state.progress}, ${state.learnedTargets} di ${state.totalTargets} obiettivi appresi. Disponibilità: ${state.availability}. Padronanza corrente: ${state.mastery}. Memoria: ${state.memory}. ${state.recommended ? 'Consigliato.' : 'Non consigliato.'}`;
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

export function RoadmapMap({ snapshot, client, onReload }: { snapshot: ProjectSnapshot; client: MentatClient; onReload: (snapshot: ProjectSnapshot) => void }) {
  const proposal = snapshot.roadmap?.status === 'approved' ? snapshot.roadmap.proposal : undefined;
  const active = snapshot.focus.sessions.find((session) => session.sessionId === snapshot.focus.activeSessionId)?.nodeId;
  const initial = proposal?.concepts.find((node) => node.id === active)?.id ?? proposal?.concepts.find((node) => node.prerequisiteIds.length === 0)?.id ?? proposal?.concepts[0]?.id ?? '';
  const [selected, setSelected] = useState(initial);
  const [view, setView] = useState<'project' | 'study' | 'map' | 'detail'>('project');
  const [origin, setOrigin] = useState<'project' | 'study'>('project');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (view !== 'project' && dialog.current && !dialog.current.open) dialog.current.showModal(); }, [view]);
  useEffect(() => { setSelected(initial); }, [initial]);
  if (!proposal) return null;
  const preview = snapshot.roadmapPatch?.status === 'proposed' ? snapshot.roadmapPatch.preview : null;
  const changes: Record<string, string> = {};
  if (preview) {
    for (const node of preview.concepts) {
      const original = proposal.concepts.find((item) => item.id === node.id);
      if (!original) changes[node.id] = 'nodo aggiunto';
      else if (JSON.stringify(original) !== JSON.stringify(node) || JSON.stringify(proposal.targets.filter((target) => target.conceptId === node.id)) !== JSON.stringify(preview.targets.filter((target) => target.conceptId === node.id))) changes[node.id] = 'nodo modificato';
    }
    for (const node of proposal.concepts) if (!preview.concepts.some((item) => item.id === node.id)) changes[node.id] = 'nodo archiviato';
  }
  const displayed: Proposal = preview ? { ...preview, concepts: [...preview.concepts, ...proposal.concepts.filter((node) => changes[node.id] === 'nodo archiviato').map((node) => ({ ...node, prerequisiteIds: [] }))] } : proposal;
  const states = Object.fromEntries(displayed.concepts.map((node) => [node.id, { progress: 'non iniziato', availability: node.prerequisiteIds.length ? 'non disponibile' : 'disponibile', mastery: 'non disponibile', memory: 'non disponibile', recommended: false, learnedTargets: 0, totalTargets: displayed.targets.filter((target) => target.conceptId === node.id).length } satisfies NodeState]));
  const node = displayed.concepts.find((item) => item.id === selected);
  const archivedNode = node && changes[node.id] === 'nodo archiviato' ? proposal.concepts.find((item) => item.id === node.id) : undefined;
  const openMap = (from: 'project' | 'study') => { setOrigin(from); setView('map'); };
  return <>
    {view === 'project' && <div>{snapshot.roadmapPatch && <button type="button" onClick={() => setView('study')}>Patch in attesa — apri la proposta {snapshot.roadmapPatch.version}</button>} <button type="button" onClick={() => setView('study')}>Apri conversazione</button> <button type="button" onClick={() => openMap('project')}>Apri mappa</button></div>}
    {view !== 'project' && <dialog ref={dialog} className="roadmap-screen" aria-label="Vista del percorso" onCancel={(event) => { event.preventDefault(); setView(view === 'detail' ? 'map' : view === 'map' ? origin : 'project'); }}>
      {view === 'study' && <><button type="button" onClick={() => setView('project')}>Indietro al progetto</button><div className="roadmap-study"><section><h2>Conversazione</h2><RoadmapPatchCard snapshot={snapshot} client={client} onReload={onReload} /><button type="button" onClick={() => openMap('study')}>Percorso</button></section><aside className="roadmap-mini"><Graph proposal={displayed} selected={selected} onSelect={(id) => { setSelected(id); openMap('study'); }} states={states} changes={changes} compact /></aside></div></>}
      {(view === 'map' || view === 'detail') && <><button type="button" onClick={() => setView(view === 'detail' ? 'map' : origin)}>Indietro</button><h2>{view === 'map' ? 'Mappa del percorso' : 'Dettaglio del nodo'}</h2>{preview && <p>Anteprima della patch: le modifiche non sono applicate alla roadmap.</p>}{view === 'map' && <><Graph proposal={displayed} selected={selected} onSelect={(id) => { setSelected(id); setView('detail'); }} states={states} changes={changes} /><section><h3>Legenda</h3><p>Il bordo indica la disponibilità; il testo distingue progresso storico e stato attuale. La freccia segnala il nodo consigliato. Le linee tratteggiate sono archi nascosti.</p></section></>}{node && <section><h3>{node.title}</h3><p>{changes[node.id] ? `Anteprima: ${changes[node.id]}.` : describeMapState(states[node.id]!)}</p><h4>{archivedNode ? 'Prerequisiti prima dell’archiviazione' : 'Prerequisiti effettivi'}</h4>{(archivedNode ?? node).prerequisiteIds.length ? <ul>{(archivedNode ?? node).prerequisiteIds.map((id) => <li key={id}>{displayed.concepts.find((item) => item.id === id)?.title ?? id}</li>)}</ul> : <p>Nessun prerequisito.</p>}<h4>Obiettivi</h4><ul>{(archivedNode ? proposal.targets : displayed.targets).filter((target) => target.conceptId === node.id).map((target) => <li key={target.id}>{target.statement}</li>)}</ul></section>}</>}
    </dialog>}
  </>;
}
