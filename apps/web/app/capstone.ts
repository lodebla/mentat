import type { ProjectSessionFocus, ProjectSnapshot } from '@mentat/contract';
import { performanceConcepts } from '@mentat/engine';
import { capstonePrefix } from './capstone-storage';
import type { Work } from './capstone-work';
import type { VerifyAnchor } from './verify-concept';

type Roadmap = ProjectSnapshot['roadmap'];
type Availability = ProjectSessionFocus['availability'];

export function competencies(roadmap: Roadmap, query: string) {
  const proposal = roadmap?.status === 'approved' && roadmap.proposal;
  if (!proposal) return [];
  const normalize = (text: string) => text.normalize('NFC').toLowerCase().trim().replace(/\s+/g, ' ');
  const wanted = normalize(query);
  return proposal.performances.flatMap(({ id, description, conceptIds }, index) => {
    if (!normalize(description).includes(wanted)) return [];
    const nodes = proposal.concepts.filter((node) => conceptIds.includes(node.id)).map((node) => node.title);
    return [{ id, description, number: index + 1, nodes }];
  });
}

export function assignment(roadmap: Roadmap, availability: Availability, id: string) {
  const proposal = roadmap?.status === 'approved' && roadmap.proposal;
  if (!proposal) return null;
  const goal = proposal.performances.find((item) => item.id === id);
  if (!goal) return null;
  const nodes = performanceConcepts(proposal, goal).map((conceptId) => {
    const node = proposal.concepts.find((item) => item.id === conceptId)!;
    const progress = availability.find((item) => item.conceptId === conceptId);
    const targets = proposal.targets.filter((item) => item.conceptId === conceptId);
    const ready = progress?.progress === 'learned' && targets.length > 0 && targets.length === progress.targetCount
      && targets.length === progress.learnedTargetCount && progress.reconfirmTargetIds.length === 0;
    return { id: conceptId, title: node.title, ready, targets, reconfirm: progress?.reconfirmTargetIds ?? [] };
  });
  return { goal, nodes, ready: nodes.length > 0 && nodes.every((node) => node.ready) };
}

export type Assignment = NonNullable<ReturnType<typeof assignment>>;

export function draftKey({ projectId, roadmapVersion, snapshotId }: VerifyAnchor, goalId: string) {
  return `${capstonePrefix}${JSON.stringify([projectId, roadmapVersion, snapshotId, goalId])}`;
}

export function workNotes({ goal, nodes }: Assignment, work: Work) {
  const notes = [
    `Compito finale · ${goal.description}`,
    'Criteri della roadmap',
    ...nodes.flatMap((node) => node.targets.map((target) => `${node.title} · ${target.statement}`)),
    work.phase === 'compose' ? 'Elaborato in bozza' : 'Prima versione', work.product,
    'Previsione', work.prediction,
  ];
  if (work.phase !== 'compose') {
    notes.push(work.phase === 'adapt' ? 'Adattamento in bozza' : 'Adattamento guidato', work.adaptation, 'Motivo della scelta', work.reason);
  }
  if (work.phase === 'recorded') notes.push('Riscontro riferito da chi ha svolto il compito', work.observation);
  else {
    notes.push('Nessun riscontro registrato.');
    if (work.phase === 'check' && work.observation) notes.push('Appunto da verificare', work.observation);
  }
  notes.push('Lavoro personale. Non è una prova autonoma di trasferimento o di memoria. Nessun voto.');
  return notes.join('\n\n');
}
