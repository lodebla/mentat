import type { ExerciseView } from '@mentat/contract';
import type { ExerciseReturnKind } from '@mentat/db';
import { resolveErrorCheck, type ErrorCheck, type ErrorCheckProposal } from '@mentat/engine';

export const CHECK_INVITATION: Record<ErrorCheck, string> = {
  principle: 'Se vuoi, cerca un controesempio in cui la condizione resta la stessa ma il risultato cambia.',
  procedure: 'Se vuoi, ripercorri i passaggi in ordine e verifica che ogni passo usi i dati giusti.',
  execution: 'Se vuoi, rifai solo questa operazione e controlla il risultato a ritroso.',
  digits: 'Se vuoi, confronta le cifre dei due valori, una posizione alla volta. Verifica quale valore segue dai dati.',
  roles: 'Se vuoi, confronta i ruoli nelle due frasi e verifica se descrivono lo stesso rapporto.',
  completion: 'Se vuoi, confronta ciò che hai scritto con le risposte ammesse per ogni spazio. Qui conta anche la forma.',
  unknown: 'Se vuoi, ricostruisci l’ultimo passaggio che ti ha portato alla risposta.',
};

export function checkForReturn(view: ExerciseView | null, turn: { trigger: ExerciseReturnKind; hasQuestion: boolean }, proposal: ErrorCheckProposal): ErrorCheck | undefined {
  if (turn.trigger !== 'outcome' || turn.hasQuestion || view?.phase !== 'evaluated' || view.contestation || view.answer.kind !== 'answer') return;
  const { outcome, criteria, detail } = view.evidence;
  if (outcome === 'pass' || (Array.isArray(detail?.flags) && detail.flags.length)) return;
  const { response } = view.answer;
  if (response.type === 'completion') return 'completion';
  if (response.type !== 'open_short' || typeof response.text !== 'string') return 'unknown';
  return resolveErrorCheck(response.text, criteria, proposal);
}
