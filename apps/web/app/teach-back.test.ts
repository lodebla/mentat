import { expect, it } from 'vitest';
import { canSubmit, recoverTeachBack, transition, type TeachBackState } from './teach-back';

const sessionId = '0190a9a4-0000-7000-8000-000000000001';
const afterTurnId = '0190a9a4-0000-7000-8000-000000000002';
const commandId = '0190a9a4-0000-7000-8000-000000000003';
const anchor = { sessionId, afterTurnId, expectedActivationVersion: 1, conceptId: 'nodo:a' };
const idle: TeachBackState = { phase: 'closed' };
const draft = transition(idle, { type: 'open', anchor, seed: { topic: 'Margine' } });
const written = transition(draft, { type: 'edit', patch: { text: 'Ricavo meno costo.', strategy: 'spiega' } });
const sending = transition(written, { type: 'send', anchor, commandId });

it('opens one point and sends only its reference, retaining the command if the acknowledgement is lost', () => {
  const question = { entryId: commandId, text: 'Su quale prezzo?', options: ['80', '100'] };
  const guide = transition(idle, { type: 'guide', anchor, point: { title: 'Sconto', question } });
  expect(transition(guide, { type: 'close' })).toEqual(idle);
  expect(transition(guide, { type: 'send', anchor: { ...anchor, afterTurnId: commandId }, commandId })).toEqual(guide);
  const result = transition(guide, { type: 'send', anchor, commandId });
  const request = { sessionId, commandId, expectedActivationVersion: 1, text: 'Spiegami la domanda selezionata.',
    teachBack: { conceptId: anchor.conceptId, afterTurnId, strategy: 'socratic', point: { questionEntryId: question.entryId } } };
  expect(result).toEqual({ phase: 'sending', request });
  expect(transition(result, { type: 'send', anchor, commandId: sessionId })).toEqual(result);
  const retry = transition(recoverTeachBack(JSON.stringify(request), anchor), { type: 'show' });
  expect(transition(retry, { type: 'send', anchor, commandId: sessionId })).toEqual(result);
  for (const [topic, point] of [['Sconto', 'topic'], ['Spiegami il concetto attuale.', 'topic'], [undefined, 'node']] as const) {
    const state = transition(idle, { type: 'guide', anchor, point: { title: 'Prezzo', topic } });
    expect(transition(state, { type: 'send', anchor, commandId })).toEqual({ phase: 'sending', request: {
      ...request, text: topic ?? 'Spiegami il concetto attuale.', teachBack: { conceptId: anchor.conceptId, afterTurnId, strategy: 'socratic', point },
    } });
  }
});

it('distinguishes a dismissed send, a reload and a refusal that arrives after dismissal', () => {
  const guide = transition(idle, { type: 'guide', anchor, point: { title: 'Prezzo' } });
  const posted = transition(guide, { type: 'send', anchor, commandId });
  if (posted.phase !== 'sending') throw new Error('Invio mancante');
  const hidden = transition(posted, { type: 'close' });
  expect(canSubmit(hidden, anchor)).toBe(false);
  expect(transition(hidden, { type: 'accepted', commandId })).toEqual(idle);
  const refused = transition(hidden, { type: 'refused', commandId, reason: 'exercise' });
  expect(refused).toMatchObject({ phase: 'refused', hidden: true });
  expect(transition(refused, { type: 'show' })).toMatchObject({ phase: 'refused', reason: 'exercise' });
  expect(canSubmit(transition(refused, { type: 'show' }), anchor)).toBe(false);
  const recovered = recoverTeachBack(JSON.stringify(posted.request), anchor);
  expect(transition(hidden, { type: 'uncertain', commandId })).toEqual(recovered);
  expect(canSubmit(transition(recovered, { type: 'show' }), anchor)).toBe(true);
});

it('prepares, switches role or exits without a command. Only an explicit send uses the edited text and the last choice', () => {
  expect(canSubmit(draft, anchor)).toBe(false);
  expect(transition(written, { type: 'close' })).toEqual(idle);
  const changed = transition(written, { type: 'edit', patch: { strategy: 'critico' } });
  expect(canSubmit(changed, anchor)).toBe(false);
  expect(transition(changed, { type: 'send', anchor, commandId })).toBe(changed);
  const choice = transition(changed, { type: 'edit', patch: { choice: '  Scelgo il margine.  ' } });
  expect(transition(choice, { type: 'send', anchor, commandId })).toEqual({ phase: 'sending', request: {
    sessionId, commandId, text: 'Scelgo il margine.', expectedActivationVersion: 1,
    teachBack: { afterTurnId, conceptId: 'nodo:a', strategy: 'critico', critic: 'choice' },
  } });
  const auto = transition(changed, { type: 'edit', patch: { strategy: undefined, topic: '  ' } });
  expect(transition(auto, { type: 'send', anchor, commandId })).toStrictEqual({ phase: 'sending', request: {
    sessionId, commandId, text: 'Ricavo meno costo.', expectedActivationVersion: 1, teachBack: { afterTurnId, conceptId: 'nodo:a' },
  } });
});

it('keeps a decision separate from the explanation and accepts only a single short line', () => {
  const choose = (choice: string) => transition(written, { type: 'edit', patch: { strategy: 'critico', choice } });
  for (const text of [' ', 'Scelgo\nil margine', 'x'.repeat(201), 'x\u0000y', 'x\u2029y', '\ud800']) {
    expect(canSubmit(choose(text), anchor)).toBe(false);
  }
  const picked = choose('x'.repeat(200));
  expect(canSubmit(picked, anchor)).toBe(true);
  const back = transition(picked, { type: 'edit', patch: { strategy: 'spiega' } });
  expect(transition(back, { type: 'send', anchor, commandId })).toEqual(sending);
  const again = transition(back, { type: 'edit', patch: { strategy: 'critico' } });
  expect(transition(again, { type: 'send', anchor, commandId })).toMatchObject({ request: { text: 'x'.repeat(200) } });
});

it('submits only the new answer, anchored to the question, and replays exactly that answer after reload', () => {
  const defense = { choice: 'Scelgo il margine.', question: 'Quale dato lo giustifica?' };
  const opened = transition(idle, { type: 'open', anchor, defense });
  expect(canSubmit(opened, anchor)).toBe(false);
  const answered = transition(opened, { type: 'edit', patch: { text: 'Il costo è variabile.' } });
  expect(canSubmit(answered, { ...anchor, afterTurnId: commandId })).toBe(false);
  const sent = transition(answered, { type: 'send', anchor, commandId });
  expect(sent).toStrictEqual({ phase: 'sending', request: { commandId, sessionId, expectedActivationVersion: 1,
    text: 'Il costo è variabile.', teachBack: { afterTurnId, conceptId: 'nodo:a', strategy: 'critico', critic: 'answer' } } });
  if (sent.phase !== 'sending') throw new Error('Missing answer');
  const shown = transition(recoverTeachBack(JSON.stringify(sent.request), anchor), { type: 'show' });
  expect(transition(shown, { type: 'send', anchor, commandId: sessionId })).toStrictEqual(sent);
});

it('keeps the previous feedback only while rewriting the same explanation and never sends it as evidence', () => {
  const feedback = 'Manca un passaggio.\n\nQuale costo sottrai?';
  const opened = transition(idle, { type: 'open', anchor, seed: { text: 'Tolgo il costo.', strategy: 'spiega' }, feedback });
  const revised = transition(opened, { type: 'edit', patch: { text: 'Tolgo il costo variabile.' } });
  expect(revised).toMatchObject({ phase: 'editing', feedback });
  for (const patch of [{ topic: 'Altro' }, { strategy: undefined }, { strategy: 'allievo' as const }]) {
    const changed = transition(revised, { type: 'edit', patch });
    expect(changed.phase === 'editing' && changed.feedback).toBeUndefined();
  }
  expect(transition(revised, { type: 'send', anchor, commandId })).toStrictEqual({ phase: 'sending', request: {
    commandId, expectedActivationVersion: 1, sessionId, text: 'Tolgo il costo variabile.',
    teachBack: { afterTurnId, conceptId: 'nodo:a', strategy: 'spiega' },
  } });
});

it('does not retarget an explanation or release it when submission is blocked', () => {
  for (const target of [null, { ...anchor, afterTurnId: commandId }, { ...anchor, sessionId: commandId }, { ...anchor, conceptId: 'b' }, { ...anchor, expectedActivationVersion: 3 }]) {
    expect(transition(written, { type: 'send', anchor: target, commandId })).toEqual(written);
  }
  for (const patch of [{ text: '  \n' }, { text: 'a'.repeat(10_001) }, { topic: 'a'.repeat(201) }, { topic: 'due\nrighe' }]) {
    const invalid = transition(written, { type: 'edit', patch });
    expect(canSubmit(invalid, anchor)).toBe(false);
    expect(transition(invalid, { type: 'send', anchor, commandId })).toEqual(invalid);
  }
  const limit = transition(written, { type: 'edit', patch: { text: 'a'.repeat(10_000), topic: 'a'.repeat(200) } });
  expect(canSubmit(limit, anchor)).toBe(true);
});

it('only replays an uncertain command verbatim, even when the response has advanced the conversation', () => {
  if (sending.phase !== 'sending') throw new Error('Missing send');
  const lost = transition(sending, { type: 'uncertain', commandId });
  expect(transition(sending, { type: 'send', anchor, commandId: sessionId })).toBe(sending);
  expect(transition(lost, { type: 'edit', patch: { text: 'Altro' } })).toBe(lost);
  expect(transition(lost, { type: 'send', commandId: afterTurnId, anchor: { ...anchor, afterTurnId: commandId } })).toEqual(sending);
  expect(transition(lost, { type: 'send', commandId, anchor: null })).toBe(lost);
  expect(transition(sending, { type: 'accepted', commandId: afterTurnId })).toBe(sending);
  expect(transition(sending, { type: 'accepted', commandId })).toEqual(idle);
  const refused = transition(sending, { type: 'refused', commandId });
  expect(canSubmit(refused, anchor)).toBe(false);
  const saved = JSON.stringify(sending.request);
  const restored = recoverTeachBack(saved, anchor);
  expect(restored).toMatchObject({ phase: 'uncertain', hidden: true, request: sending.request });
  expect(canSubmit(restored, anchor)).toBe(false);
  expect(transition(transition(restored, { type: 'show' }), { type: 'send', anchor, commandId: afterTurnId })).toEqual(sending);
  expect(recoverTeachBack(saved, { ...anchor, sessionId: commandId })).toEqual(idle);
  for (const other of [{ ...anchor, conceptId: 'altro' }, { ...anchor, expectedActivationVersion: 2 }]) {
    const shown = transition(recoverTeachBack(saved, other), { type: 'show' });
    expect(shown).toMatchObject({ request: sending.request });
    expect(canSubmit(shown, other)).toBe(false);
    expect(canSubmit(lost, other)).toBe(false);
  }
  for (const bad of [null, '{', '{}', JSON.stringify({ ...sending.request, replyToEntryId: commandId }), JSON.stringify({ ...sending.request, teachBack: undefined })]) {
    expect(recoverTeachBack(bad, anchor)).toEqual(idle);
  }
});

it('restores a pending notebook submission with the exact reference, never as a quote or a critic choice', () => {
  const reference = { sourceId: afterTurnId, version: 3, start: 17, end: 27 };
  const opened = transition(idle, { type: 'open', anchor, seed: { reference, text: 'Prima idea', strategy: 'spiega' } });
  expect(canSubmit(transition(opened, { type: 'edit', patch: { strategy: 'critico', choice: 'Una scelta' } }), anchor)).toBe(false);
  for (const strategy of ['allievo', 'spiega', undefined] as const) {
    const revised = transition(opened, { type: 'edit', patch: { text: 'Dopo il confronto', strategy } });
    const sent = transition(revised, { type: 'send', anchor, commandId });
    const request = { sessionId, commandId, expectedActivationVersion: 1, text: 'Dopo il confronto',
      teachBack: { afterTurnId, conceptId: anchor.conceptId, reference, ...(strategy ? { strategy } : {}) } };
    expect(sent).toStrictEqual({ phase: 'sending', request });
    const recovered = recoverTeachBack(JSON.stringify(request), anchor);
    expect(transition(transition(recovered, { type: 'show' }), { type: 'send', anchor, commandId: sessionId })).toStrictEqual(sent);
  }
});
