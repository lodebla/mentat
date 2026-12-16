import type { ProjectSnapshot } from '@mentat/contract';
import type { Tone } from './ui';

/** Where a project stands and what it asks next, in the learner's words. */
export interface ProjectState {
  /** The badge beside the project's title and in the list of «Oggi». */
  readonly label: string;
  readonly tone: Tone;
  /** What the learner does next in this project, or the step a project in preparation is at; null while there is only something to wait for. */
  readonly next: string | null;
}

export function learnedObjectives(learned: number, total: number): string {
  return `Obiettivi appresi: ${learned} di ${total}`;
}

/**
 * The state of a project read from its confirmed facts (creation, competences, roadmap, learned nodes): one sentence, the same in the
 * project's header and in «Oggi». «Pronto» was said of every created project, also of one with no roadmap or with a failed generation.
 * A project not ready yet has one badge, «In preparazione»; the step it is at («Competenze: da confermare», «Roadmap: in creazione»,
 * «Roadmap: da approvare») is said apart, never in the badge: as `next` in the list of «Oggi», and in the project by the set-up step cards.
 */
export function projectState(status: string, snapshot: ProjectSnapshot | undefined): ProjectState {
  if (status === 'creating') return { label: 'Creazione in corso', tone: 'warning', next: null };
  if (status !== 'ready') return { label: 'Creazione non riuscita', tone: 'danger', next: null };
  if (!snapshot) return { label: 'In caricamento', tone: 'neutral', next: null };
  const roadmap = snapshot.roadmap;
  if (roadmap?.status === 'approved') {
    const concepts = roadmap.proposal?.concepts ?? [];
    const entries = concepts.map((concept) => snapshot.focus.availability.find((entry) => entry.conceptId === concept.id));
    const learned = entries.filter((entry) => entry?.progress === 'learned').length;
    if (concepts.length > 0 && learned === concepts.length) return { label: 'Roadmap completata', tone: 'success', next: 'Ripassa quando «Oggi» lo propone' };
    const begun = Boolean(snapshot.focus.activeSessionId) || learned > 0 || entries.some((entry) => entry?.progress === 'learning');
    return begun
      ? { label: `In studio · Nodi appresi: ${learned} di ${concepts.length}`, tone: 'accent', next: 'Riprendi lo studio' }
      : { label: 'Pronto per lo studio', tone: 'success', next: 'Inizia a studiare' };
  }
  if (roadmap?.status === 'pending') return { label: 'In preparazione', tone: 'warning', next: 'Roadmap: in creazione' };
  if (roadmap?.status === 'proposed') return { label: 'In preparazione', tone: 'accent', next: 'Roadmap: da approvare' };
  if (roadmap?.status === 'failed') return { label: 'Roadmap non creata', tone: 'danger', next: 'Riprova a creare la roadmap' };
  if ((snapshot.performances?.confirmed.length ?? 0) > 0) return { label: 'In preparazione', tone: 'accent', next: 'Roadmap: da creare' };
  return { label: 'In preparazione', tone: 'accent', next: 'Competenze: da confermare' };
}
