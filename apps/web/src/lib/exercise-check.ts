import type { ExerciseView } from '@mentat/contract';
import type { ExerciseReturnKind } from '@mentat/db';
import { resolveErrorCheck, type ErrorCheck, type ErrorCheckProposal } from '@mentat/engine';
import { exerciseFocus, isOpenToHelp } from './exercise-focus';

export type ReturnCheck = ErrorCheck | 'start' | 'gap' | 'extra' | 'space' | 'pair' | 'choice';

export const CHECK_INVITATION: Record<ReturnCheck, string> = {
  principle: 'Se vuoi, cerca un controesempio in cui la condizione resta la stessa ma il risultato cambia.',
  procedure: 'Se vuoi, ripercorri i passaggi in ordine e verifica che ogni passo usi i dati giusti.',
  execution: 'Se vuoi, rifai solo questa operazione e controlla il risultato a ritroso.',
  digits: 'Se vuoi, confronta le cifre dei due valori, una posizione alla volta. Verifica quale valore segue dai dati.',
  roles: 'Se vuoi, confronta i ruoli nelle due frasi e verifica se descrivono lo stesso rapporto.',
  completion: 'Se vuoi, confronta ciò che hai scritto con le risposte ammesse per ogni spazio. Qui conta anche la forma.',
  unknown: 'Se vuoi, ricostruisci l’ultimo passaggio che ti ha portato alla risposta.',
  start: 'Se vuoi, parti dalla consegna e scrivi con parole tue cosa devi trovare.',
  gap: 'Se vuoi, completa solo il punto «Da rivedere» con una frase tua.',
  extra: 'Se vuoi, spiega perché escluderesti l’opzione indicata.',
  space: 'Se vuoi, rileggi la frase attorno allo spazio indicato e spiega cosa ci va.',
  pair: 'Se vuoi, spiega il legame tra i due elementi dell’abbinamento indicato.',
  choice: 'Se vuoi, spiega perché includeresti l’opzione indicata.',
};

export function checkForReturn(
  view: ExerciseView | null,
  turn: { trigger: ExerciseReturnKind; hasQuestion: boolean },
  proposal?: ErrorCheckProposal,
): ReturnCheck | undefined {
  if (turn.trigger !== 'outcome' || turn.hasQuestion || !isOpenToHelp(view)) return;
  const { outcome, criteria } = view.evidence;
  const focus = exerciseFocus(view);
  if (focus?.kind === 'start') return 'start';
  if (view.answer.kind !== 'answer') return;
  const { response } = view.answer;
  if (outcome === 'fail') {
    if (!proposal) return;
    if (response.type === 'completion') return 'completion';
    if (response.type !== 'open_short' || typeof response.text !== 'string') return 'unknown';
    return resolveErrorCheck(response.text, criteria, proposal);
  }
  if (!focus) return;
  if (focus.kind === 'extra') return 'extra';
  if (response.type === 'completion') return 'space';
  if (response.type === 'matching') return 'pair';
  if (response.type === 'multiple_choice') return 'choice';
  if (response.type !== 'open_short') return;
  if (typeof response.text !== 'string' || !proposal || proposal.kind === 'unknown' || proposal.criterionId !== focus.criterionId) return 'gap';
  const check = resolveErrorCheck(response.text, criteria, proposal);
  return check === 'unknown' ? 'gap' : check;
}
