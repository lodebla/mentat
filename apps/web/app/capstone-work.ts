import { canonical, substantive } from './verify-evidence';

type Compose = { readonly phase: 'compose'; readonly product: string; readonly prediction: string };
type Adapt = Omit<Compose, 'phase'> & { readonly phase: 'adapt'; readonly adaptation: string; readonly reason: string };
type Check = Omit<Adapt, 'phase'> & { readonly phase: 'check'; readonly observation: string };
type Recorded = Omit<Check, 'phase'> & { readonly phase: 'recorded' };
export type Work = Compose | Adapt | Check | Recorded;

type Field = Exclude<keyof Recorded, 'phase'>;
type Confirm = { readonly type: 'submit' | 'apply' | 'record' };
export type WorkEvent = { readonly type: 'write'; readonly field: Field; readonly text: string } | Confirm;

const stages: Record<Exclude<Work['phase'], 'recorded'>, { fields: readonly Field[]; confirm: Confirm }> = {
  compose: { fields: ['product', 'prediction'], confirm: { type: 'submit' } },
  adapt: { fields: ['adaptation', 'reason'], confirm: { type: 'apply' } },
  check: { fields: ['observation'], confirm: { type: 'record' } },
};

export function startWork(): Work {
  return { phase: 'compose', product: '', prediction: '' };
}

function distinct(fresh: readonly string[], fixed: readonly string[]) {
  if (!fresh.every(substantive)) return false;
  const seen = new Set(fixed.map(canonical));
  for (const text of fresh) {
    const key = canonical(text);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
}

export function advanceWork(state: Work, event: WorkEvent): Work {
  if (state.phase === 'recorded') return state;
  const stage = stages[state.phase];
  if (event.type === 'write') {
    return stage.fields.includes(event.field) ? { ...state, [event.field]: event.text } : state;
  }
  if (event.type !== stage.confirm.type) return state;
  switch (state.phase) {
    case 'compose':
      if (!distinct([state.product, state.prediction], [])) return state;
      return { ...state, phase: 'adapt', adaptation: '', reason: '' };
    case 'adapt':
      if (!distinct([state.adaptation, state.reason], [state.product, state.prediction])) return state;
      return { ...state, phase: 'check', observation: '' };
    case 'check':
      if (!distinct([state.observation], [state.product, state.prediction, state.adaptation, state.reason])) return state;
      return { ...state, phase: 'recorded' };
  }
}

export function restoreWork(raw: string): Work | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return null;
  const saved = new Map<string, unknown>(Object.entries(data));
  let work = startWork();
  while (work.phase !== 'recorded') {
    const { fields, confirm } = stages[work.phase];
    for (const field of fields) {
      const text = saved.get(field);
      if (typeof text !== 'string') return null;
      work = advanceWork(work, { type: 'write', field, text });
    }
    if (saved.get('phase') === work.phase) break;
    const next = advanceWork(work, confirm);
    if (next === work) return null;
    work = next;
  }
  const entries = Object.entries(work);
  return entries.length === saved.size && entries.every(([key, value]) => saved.get(key) === value) ? work : null;
}
