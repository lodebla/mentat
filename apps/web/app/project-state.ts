import type { ProjectSnapshot } from '@mentat/contract';
import type { Tone } from './ui';

/** Where a project stands and what it asks next, in the learner's words. */
export interface ProjectState {
  /** The badge beside the project's title and in the list of «Oggi». */
  readonly label: string;
  readonly tone: Tone;
  /** What the learner does next in this project; null while there is only something to wait for. */
  readonly next: string | null;
}

/**
 * The state of a project read from its confirmed facts (creation, performances, roadmap, learned nodes): one sentence, the same in the
 * project's header and in «Oggi». «Pronto» was said of every created project, also of one with no roadmap or with a failed generation.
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
    if (concepts.length > 0 && learned === concepts.length) return { label: 'Percorso completato', tone: 'success', next: 'Ripassa quando «Oggi» lo propone' };
    const begun = Boolean(snapshot.focus.activeSessionId) || learned > 0 || entries.some((entry) => entry?.progress === 'learning');
    return begun
      ? { label: `In studio · ${learned} di ${concepts.length} concetti`, tone: 'accent', next: 'Continua lo studio' }
      : { label: 'Pronto per lo studio', tone: 'success', next: 'Inizia a studiare' };
  }
  if (roadmap?.status === 'pending') return { label: 'Percorso in generazione', tone: 'warning', next: null };
  if (roadmap?.status === 'proposed') return { label: 'Percorso da approvare', tone: 'accent', next: 'Controlla e approva il percorso' };
  if (roadmap?.status === 'failed') return { label: 'Percorso non generato', tone: 'danger', next: 'Riprova a generare il percorso' };
  if ((snapshot.performances?.confirmed.length ?? 0) > 0) return { label: 'Percorso da generare', tone: 'accent', next: 'Genera il percorso' };
  return { label: 'Da preparare', tone: 'accent', next: 'Scegli che cosa vuoi saper fare' };
}
