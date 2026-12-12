import type { ProjectSnapshot } from '@mentat/contract';

type Preparation = NonNullable<ProjectSnapshot['exercisePreparations']>[number];

/**
 * The preparation whose end decides whether a learner's request may start a new one, of the entries of one target and level in request
 * order: the latest, leaving out automatic work that failed or was held (`automatic`), which never stops a learner's request. The panel
 * says «Verifica non disponibile» only when this one ended in `hold` or failed.
 */
export function stoppingPreparation(preparations: readonly Preparation[]): Preparation | undefined {
  return preparations.findLast((entry) => !(entry.automatic && (entry.status === 'failed' || entry.status === 'hold')));
}
