type Asking =
  | { phase: 'start'; attempts: readonly [] }
  | { phase: 'reason'; attempts: readonly [string] }
  | { phase: 'clue'; attempts: readonly [] };
export type Socratic = Asking | { phase: 'pause'; attempts: readonly string[] } | { phase: 'explain' } | { phase: 'closed' };
export type SocraticEvent = { type: 'write'; text: string } | { type: 'stuck' | 'tell' | 'exit' | 'invalidate' };

export const initial: Socratic = { phase: 'start', attempts: [] };

const questions: Record<Asking['phase'], string> = {
  start: 'Quale primo passo proveresti?',
  reason: 'Su quale dato si basa questo passo?',
  clue: 'Quale parola o dato riconosci nel testo?',
};

const explainCommand = /^(?:per favore(?:, *| ))?(?:dimmelo|spiegamelo|spiegami)(?:(?: *, *| )per favore)? *[.!?…]*$/i;
const difficulty = /^(?:(?:non (?:lo )?so)(?: proprio)?|mi blocco|non so da dove partire|boh) *[.!?…]*$/i;

export function advance(state: Socratic, event: SocraticEvent): Socratic {
  if (!('attempts' in state)) return state;
  if (event.type === 'exit' || event.type === 'invalidate') return { phase: 'closed' };
  if (event.type === 'tell') return { phase: 'explain' };
  if (state.phase === 'pause') return state;

  let attempt: string | undefined;
  if (event.type === 'write') {
    const text = event.text.trim();
    if (!text) return state;
    const command = text.replace(/\s+/gu, ' ');
    if (explainCommand.test(command)) return { phase: 'explain' };
    const split = command.search(/[,;:.!?…]/u);
    if (split > 0 && difficulty.test(command.slice(0, split)) && explainCommand.test(command.slice(split + 1).trim())) return { phase: 'explain' };
    if (!difficulty.test(command)) attempt = text;
  }
  if (state.phase === 'start') return attempt ? { phase: 'reason', attempts: [attempt] } : { phase: 'clue', attempts: [] };
  return { phase: 'pause', attempts: attempt ? [...state.attempts, attempt] : state.attempts };
}

export function question(state: Socratic): string | null {
  return 'attempts' in state && state.phase !== 'pause' ? questions[state.phase] : null;
}
