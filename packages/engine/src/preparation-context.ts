/**
 * What the Tutor reads about a project still in preparation (mode `preparation`): the goal the learner wrote, the competenze proposed or
 * confirmed, where the roadmap stands and, when there is one, its proposal as node titles with their prerequisites. `passo` is the one
 * step the learner has to take now; the Tutor explains and points to it, the step itself stays a command of the cards.
 */
export interface PreparationProjectFacts {
  readonly goal: { readonly expectedKnowledge: string; readonly expectedCapabilities: string } | null;
  readonly performances?: {
    readonly confirmed: readonly { readonly statement: string }[];
    readonly proposed?: readonly { readonly statement: string }[];
    readonly proposalStatus?: 'pending' | 'completed' | 'failed';
  };
  readonly roadmap?: {
    readonly status: 'pending' | 'proposed' | 'failed' | 'approved';
    readonly proposal: { readonly concepts: readonly { readonly id: string; readonly title: string; readonly prerequisiteIds: readonly string[] }[] } | null;
  };
}

export interface PreparationContext {
  readonly obiettivo: { readonly cosaVuoleSapere: string; readonly cosaVuoleSaperFare: string } | null;
  readonly competenze: { readonly stato: string; readonly confermate: readonly string[]; readonly proposte: readonly string[] };
  readonly roadmap: { readonly stato: string; readonly nodi?: readonly { readonly titolo: string; readonly prerequisiti: readonly string[] }[] };
  readonly passo: string;
}

export function preparationContext(facts: PreparationProjectFacts): PreparationContext {
  const confirmed = facts.performances?.confirmed.map((performance) => performance.statement) ?? [];
  const proposed = facts.performances?.proposed?.map((performance) => performance.statement) ?? [];
  const proposalStatus = facts.performances?.proposalStatus;
  const competenze = confirmed.length > 0 ? 'confermate'
    : proposalStatus === 'pending' ? 'in proposta'
      : proposalStatus === 'failed' ? 'proposta non riuscita'
        : proposed.length > 0 ? 'proposte, da confermare' : 'da scegliere';
  const roadmap = facts.roadmap;
  const concepts = roadmap?.proposal?.concepts ?? [];
  const roadmapState = !roadmap ? 'da creare'
    : roadmap.status === 'pending' ? 'in creazione'
      : roadmap.status === 'failed' ? 'creazione non riuscita'
        : roadmap.status === 'proposed' ? 'da approvare' : 'approvata';
  const passo = confirmed.length === 0
    ? (proposalStatus === 'pending' ? 'Attendere le competenze proposte, poi correggerle e confermarle.' : 'Scegliere e confermare le competenze.')
    : !roadmap ? 'Generare la roadmap.'
      : roadmap.status === 'pending' ? 'Attendere: la roadmap è in creazione.'
        : roadmap.status === 'failed' ? 'Generare di nuovo la roadmap.'
          : roadmap.status === 'proposed' ? 'Guardare la mappa della roadmap e approvarla, oppure chiedere una modifica.' : 'Nessuno: la roadmap è approvata.';
  return {
    obiettivo: facts.goal ? { cosaVuoleSapere: facts.goal.expectedKnowledge, cosaVuoleSaperFare: facts.goal.expectedCapabilities } : null,
    competenze: { stato: competenze, confermate: confirmed, proposte: confirmed.length > 0 ? [] : proposed },
    roadmap: { stato: roadmapState, ...(concepts.length > 0 ? { nodi: concepts.map((concept) => ({ titolo: concept.title,
      prerequisiti: concept.prerequisiteIds.map((id) => concepts.find((other) => other.id === id)?.title ?? id) })) } : {}) },
    passo,
  };
}
