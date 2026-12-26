import { describe, expect, it } from 'vitest';
import { advance, initial, question, type Socratic, type SocraticEvent } from './socratic';

const write = (text: string): SocraticEvent => ({ type: 'write', text });
const run = (...events: SocraticEvent[]) => events.reduce(advance, initial);
const reason = run(write('Divido tutto per due'));
const clue = run({ type: 'stuck' });
const pause = run(write('Divido tutto per due'), write('Il totale è pari'));
const live: Socratic[] = [initial, reason, clue, pause];
const asking: Socratic[] = [initial, reason, clue];

describe('one question at a time', () => {
  it('asks for a first step, then for one fact behind it, without repeating or judging the attempt', () => {
    expect(question(initial)).toMatch(/^[^?]+\?$/);
    expect(run(write('  Divido tutto per due  '))).toEqual({ phase: 'reason', attempts: ['Divido tutto per due'] });
    expect(question(reason)).toMatch(/^[^?]+\?$/);
    expect(question(reason)).toMatch(/dato/);
    expect(question(reason)).not.toMatch(/giust|corrett|bene/i);
  });

  it('narrows a difficulty at the start to recognizing a word or fact, keeping nothing as an attempt', () => {
    for (const stuck of [{ type: 'stuck' } as const, write('non so'), write(' Non lo so. '), write('MI BLOCCO!'), write('non lo so proprio'), write('boh…'), write('Non so da dove partire')]) {
      expect(run(stuck)).toEqual({ phase: 'clue', attempts: [] });
    }
    expect(question(clue)).toMatch(/^[^?]+\?$/);
    expect(question(clue)).not.toBe(question(initial));
  });

  it('pauses after the narrowed step with the learner’s own notes in order, and asks nothing more', () => {
    expect(pause).toEqual({ phase: 'pause', attempts: ['Divido tutto per due', 'Il totale è pari'] });
    expect(advance(reason, { type: 'stuck' })).toEqual({ phase: 'pause', attempts: ['Divido tutto per due'] });
    expect(advance(reason, write('non so'))).toEqual({ phase: 'pause', attempts: ['Divido tutto per due'] });
    expect(advance(clue, write('Il totale'))).toEqual({ phase: 'pause', attempts: ['Il totale'] });
    expect(advance(clue, write('non lo so'))).toEqual({ phase: 'pause', attempts: [] });
    expect(question(pause)).toBeNull();
    expect(advance(pause, write('Un altro tentativo'))).toEqual(pause);
    expect(advance(pause, write('dimmelo'))).toEqual(pause);
    expect(advance(pause, { type: 'stuck' })).toEqual(pause);
  });

  it('ignores an empty answer on every step with a question', () => {
    for (const state of asking) {
      expect(advance(state, write(''))).toEqual(state);
      expect(advance(state, write('   \n '))).toEqual(state);
    }
  });
});

describe('explaining on request', () => {
  const commands = ['Dimmelo', '  spiegamelo!  ', 'Spiegami.', 'dimmelo per favore', 'Per favore, dimmelo?', 'DIMMELO,  per favore!', 'spiegami  per favore', 'Dimmelo,per favore!', 'Per favore,dimmelo',
    'non so, dimmelo', 'non lo so, spiegami', 'Mi blocco. Spiegamelo!', 'Non so da dove partire, per favore dimmelo'];

  it('goes to explain from any step with a question, even immediately, without carrying the private attempts', () => {
    for (const state of asking) {
      for (const text of commands) expect(advance(state, write(text))).toEqual({ phase: 'explain' });
    }
  });

  it('keeps negations, quotes, examples, longer sentences and difficulties as attempts', () => {
    for (const text of ['non dimmelo', '«dimmelo»', '"spiegami"', 'spiegami il secondo passo', 'per esempio dimmelo', 'dimmelo tu se sbaglio',
      'non so, non dirmelo', 'non lo so, «spiegami»', 'non so, dimmelo se sbaglio', 'non lo so perché il dato manca', 'Non dirmelo', 'So che hai scritto «dimmelo»']) {
      expect(run(write(text))).toEqual({ phase: 'reason', attempts: [text] });
    }
  });
});

describe('leaving', () => {
  it('lets every live step ask for the explanation or close, and keeps the terminals absorbing', () => {
    for (const state of live) {
      expect(advance(state, { type: 'tell' })).toEqual({ phase: 'explain' });
      expect(advance(state, { type: 'exit' })).toEqual({ phase: 'closed' });
      expect(advance(state, { type: 'invalidate' })).toEqual({ phase: 'closed' });
    }
    const events: SocraticEvent[] = [write('dimmelo'), write('Un tentativo'), { type: 'stuck' }, { type: 'tell' }, { type: 'exit' }, { type: 'invalidate' }];
    for (const terminal of [run({ type: 'tell' }), run({ type: 'exit' })]) {
      expect(question(terminal)).toBeNull();
      expect(terminal).not.toHaveProperty('attempts');
      for (const event of events) expect(advance(terminal, event)).toEqual(terminal);
    }
  });
});
