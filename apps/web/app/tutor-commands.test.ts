import { describe, expect, it } from 'vitest';
import type { Conversation } from '@mentat/contract';
import { cancelledDraft, commandDraft, commandTarget, isolatedOf, parseDraft, REPHRASE_COMMANDS, rephraseCommand } from './tutor-commands';

type Entry = Conversation['entries'][number];
const entry = (seq: number, author: Entry['author'], extra: Partial<Entry> = {}): Entry => ({
  entryId: `0190a9a4-0000-7000-8000-${String(seq).padStart(12, '0')}`, sessionId: '0190a9a4-0000-7000-8000-000000000999', seq, author, text: `voce ${seq}`, ...extra,
});
const tokens = (draft: string) => {
  const parsed = parseDraft(draft);
  return parsed.kind === 'menu' ? parsed.commands.map((command) => command.token) : parsed.kind;
};

describe('TUTOR_COMMANDS', () => {
  it('distinguishes a shorter answer from simpler language in the message menu', () => {
    for (const [token, label] of [['shorter', 'più breve'], ['simplify', 'più semplice']] as const) {
      expect(REPHRASE_COMMANDS.filter((command) => command.token === token)).toEqual([{ token, label, choice: token }]);
    }
  });
});

describe('parseDraft', () => {
  it('opens the whole menu on a lone slash and filters it by prefix', () => {
    expect(tokens('/')).toEqual(expect.arrayContaining(['shorter', 'example', 'diagram', 'detail', 'teachback', 'feynman', 'verify']));
    expect(tokens('/v')).toEqual(['verify']);
    expect(tokens('/verif')).toEqual(['verify']);
    expect(tokens('/fe')).toEqual(['feynman']);
    expect(tokens('/te')).toEqual(['teachback']);
    expect(tokens('/d')).toEqual(['diagram', 'detail']);
    expect(tokens('/sh')).toEqual(['shorter']);
    expect(tokens('/e')).toEqual(['example']);
    expect(tokens('/si')).toEqual(['simplify']);
  });

  it('keeps a recall topic local even when it contains a line break or another command', () => {
    expect(tokens('/re')).toEqual(['recall']);
    expect(parseDraft('/recall')).toMatchObject({ kind: 'command', command: { choice: 'recall' } });
    expect(parseDraft('/recall   costo marginale  ')).toMatchObject({ kind: 'command', topic: 'costo marginale' });
    expect(parseDraft(`/recall ${'𐀀'.repeat(100)}`).kind).toBe('command');
    for (const suffix of ['\n/verify', '\tarea', ' a\nb', ' a\u2028b', ' a\u2029b', ' a\0b', ` x${'𐀀'.repeat(100)}`]) {
      expect(parseDraft(`/recall${suffix}`).kind, suffix).toBe('invalid_topic');
    }
    expect(cancelledDraft('/recall /practice')).toBe(' /practice');
    expect(parseDraft('/recall/notes')).toEqual({ kind: 'text' });
    expect(parseDraft('«/recall»')).toEqual({ kind: 'text' });
  });

  it('distinguishes a final task from practice, quoted commands and filesystem paths', () => {
    expect(tokens('/pr')).toEqual(['practice', 'project']);
    expect(tokens('/pro')).toEqual(['project']);
    expect(parseDraft('/project')).toMatchObject({ kind: 'command', command: { choice: 'project' } });
    expect(parseDraft('/project   Scelta del modello  ')).toMatchObject({ kind: 'command', topic: 'Scelta del modello' });
    expect(parseDraft(`/project ${'𐀀'.repeat(100)}`).kind).toBe('command');
    for (const suffix of ['\n/verify', '\tarea', ' a\nb', ' a\u2028b', ' a\u2029b', ' a\0b', ` x${'𐀀'.repeat(100)}`]) {
      expect(parseDraft(`/project${suffix}`).kind, suffix).toBe('invalid_topic');
    }
    expect(cancelledDraft('/project /practice')).toBe(' /practice');
    for (const text of ['«/project»', '/project/notes', 'uso /project']) expect(parseDraft(text).kind).toBe('text');
  });

  it('finds a practice goal locally and does not send an invalid request as ordinary text', () => {
    expect(tokens('/pra')).toEqual(['practice']);
    expect(parseDraft('/practice')).toMatchObject({ kind: 'command', command: { choice: 'practice' } });
    expect(parseDraft('/practice   C++  ')).toMatchObject({ kind: 'command', topic: 'C++' });
    expect(parseDraft(`/practice ${'a'.repeat(200)}`).kind).toBe('command');
    for (const point of ['\n/verify', '\tJOIN', ' a\nb', ' a\u2028b', ' a\0b', ` ${'a'.repeat(201)}`]) {
      expect(parseDraft(`/practice${point}`).kind).toBe('invalid_topic');
    }
    expect(cancelledDraft('/practice /verify')).toBe(' /verify');
    for (const text of ['«/practice»', '/practice/file', 'uso /practice']) expect(parseDraft(text).kind).toBe('text');
  });

  it('keeps a guide command local, including invalid line breaks and cancellation', () => {
    expect(tokens('/so')).toEqual(['socratic']);
    expect(parseDraft('/socratic')).toMatchObject({ kind: 'command', command: { choice: 'socratic' } });
    expect(parseDraft('/socratic   la replica ')).toMatchObject({ kind: 'command', topic: 'la replica' });
    expect(parseDraft(`/socratic ${'𐀀'.repeat(100)}`).kind).toBe('command');
    expect(parseDraft(`/socratic x${'𐀀'.repeat(100)}`)).toEqual({ kind: 'invalid_topic', length: 201 });
    for (const draft of ['/socratic\nreplica', '/socratic a\nb', '/socratic\tfile', '/socratic a\u2028b', '/socratic \0']) {
      expect(parseDraft(draft).kind, draft).toBe('invalid_topic');
    }
    expect(cancelledDraft('/socratic\n/verify')).toBe(' /verify');
    for (const text of ['«/socratic»', '/socratic/nota', 'prima\n/socratic']) expect(parseDraft(text)).toEqual({ kind: 'text' });
  });

  it('prepares /contrast as a single-line command outside the forms of «Riformula»', () => {
    expect(REPHRASE_COMMANDS.map(({ choice }) => choice)).not.toContain('contrast');
    expect(parseDraft('/con')).toMatchObject({ kind: 'menu', commands: [{ token: 'contrast', choice: 'contrast', label: 'confronta due casi' }] });
    expect(tokens('/')).toContain('contrast');
    expect(parseDraft('/contrast')).toMatchObject({ kind: 'command', command: { choice: 'contrast' } });
    expect(parseDraft('/contrast')).not.toHaveProperty('topic');
    expect(parseDraft('/contrast   letture locali ')).toMatchObject({ kind: 'command', command: { choice: 'contrast' }, topic: 'letture locali' });
    expect(parseDraft(`/contrast ${'a'.repeat(201)}`)).toEqual({ kind: 'invalid_topic', length: 201 });
    for (const draft of ['/contrast\nletture', '/contrast a\nb', '/contrast\tqui', '/contrast a\u2028b', '/contrast \0'])
      expect(parseDraft(draft).kind, JSON.stringify(draft)).toBe('invalid_topic');
    expect(cancelledDraft('/contrast\n/verify')).toBe(' /verify');
    expect(cancelledDraft('/contrast  letture locali ')).toBe('letture locali');
    for (const draft of ['«/contrast»', '/contrast/nota', 'prima\n/contrast']) expect(parseDraft(draft), draft).toEqual({ kind: 'text' });
    for (const draft of ['/Contrast', '/contrasto', '/con letture']) expect(parseDraft(draft).kind, draft).toBe('unknown');
  });

  it('keeps the point to simplify on one line and cancels without sending it as a new command', () => {
    expect(parseDraft('/simplify')).toMatchObject({ kind: 'command', command: { choice: 'simplify' } });
    expect(parseDraft('/simplify   la replica ')).toMatchObject({ kind: 'command', topic: 'la replica' });
    for (const draft of ['/simplify\naltro', '/simplify a\u2028b', '/simplify\tqui', `/simplify ${'a'.repeat(201)}`]) {
      expect(parseDraft(draft).kind, draft).toBe('invalid_topic');
    }
    expect(parseDraft(cancelledDraft('/simplify /verify')).kind).toBe('text');
  });

  it('prepares /challenge with an optional point on one line, apart from «Riformula» and /contrast', () => {
    expect(REPHRASE_COMMANDS.map(({ choice }) => choice)).not.toContain('challenge');
    expect(tokens('/c')).toEqual(['code', 'contrast', 'challenge']);
    expect(tokens('/ch')).toEqual(['challenge']);
    const prepared = parseDraft('/ch');
    if (prepared.kind !== 'menu') throw new Error('/ch is not a menu');
    expect(parseDraft(commandDraft(prepared.commands[0]!))).toMatchObject({ kind: 'command', command: { choice: 'challenge' } });
    expect(parseDraft('/challenge')).not.toHaveProperty('topic');
    expect(parseDraft('/challenge   la media ')).toMatchObject({ kind: 'command', command: { choice: 'challenge' }, topic: 'la media' });
    expect(parseDraft(`/challenge ${'a'.repeat(201)}`)).toEqual({ kind: 'invalid_topic', length: 201 });
    for (const draft of ['/challenge\nla media', '/challenge a\nb', '/challenge\tqui', '/challenge a\u2028b', '/challenge \0'])
      expect(parseDraft(draft).kind, JSON.stringify(draft)).toBe('invalid_topic');
    expect(cancelledDraft('/challenge  la media ')).toBe('la media');
    expect(cancelledDraft('/challenge /verify')).toBe(' /verify');
    for (const draft of ['«/challenge»', '/challenge/nota', 'prima\n/challenge']) expect(parseDraft(draft), draft).toEqual({ kind: 'text' });
    for (const draft of ['/Challenge', '/challenges', '/chal la media']) expect(parseDraft(draft).kind, draft).toBe('unknown');
    expect(rephraseCommand('challenge')).toMatchObject({ token: 'challenge', choice: 'challenge' });
  });

  it('prepares the explicit decision as a draft without turning an ordinary quote into a command', () => {
    expect(parseDraft('/feynman')).toMatchObject({ kind: 'command', command: { token: 'feynman', choice: 'teachback' } });
    expect(parseDraft('/feynman   Scelgo il titolo «Spiega perché»  ')).toMatchObject({ kind: 'command', topic: 'Scelgo il titolo «Spiega perché»' });
    expect(parseDraft('«/feynman»')).toEqual({ kind: 'text' });
    for (const draft of ['/feynman più\nrighe', '/feynman\nScelgo il bus', '/feynman\tuna scelta', '/feynman x\u2028y']) {
      expect(parseDraft(draft).kind, draft).toBe('invalid_choice');
    }
    expect(cancelledDraft('/feynman\nScelgo il bus')).toBe('Scelgo il bus');
    expect(parseDraft('/feynman/appunti')).toEqual({ kind: 'text' });
    expect(parseDraft(`/feynman ${'x'.repeat(201)}`)).toEqual({ kind: 'invalid_choice', length: 201 });
    expect(cancelledDraft('/feynman /example')).toBe(' /example');
  });

  it('keeps the Teach Back topic optional, separate from a quoted command or a choice of role', () => {
    expect(parseDraft('/teachback')).toMatchObject({ kind: 'command', command: { choice: 'teachback' } });
    expect(parseDraft('/teachback')).not.toHaveProperty('topic');
    expect(parseDraft('/teachback  critico ')).toMatchObject({ kind: 'command', topic: 'critico' });
    expect(parseDraft(`/teachback ${'a'.repeat(201)}`).kind).toBe('invalid_topic');
    for (const draft of ['/teachback media\nSpiego così', '/teachback\nmedia', '/teachback\tmedia', '/teachback a\u2028b']) {
      expect(parseDraft(draft).kind, draft).toBe('invalid_topic');
    }
    expect(parseDraft('/teachback/appunti')).toEqual({ kind: 'text' });
    expect(parseDraft('«/teachback»')).toEqual({ kind: 'text' });
    expect(cancelledDraft('/teachback /example')).toBe(' /example');
  });

  it('prepares a private verification with an optional topic, completed from the menu', () => {
    const verify = parseDraft('/verify');
    expect(verify).toMatchObject({ kind: 'command', command: { token: 'verify', choice: 'verify' } });
    expect(verify).not.toHaveProperty('topic');
    if (verify.kind !== 'command') throw new Error('verify is not a command');
    expect(parseDraft(commandDraft(verify.command))).toMatchObject({ kind: 'command', command: { choice: 'verify' } });
    expect(parseDraft(commandDraft(verify.command))).not.toHaveProperty('topic');
    expect(parseDraft('/verify   il quorum  ')).toMatchObject({ kind: 'command', command: { choice: 'verify' }, topic: 'il quorum' });
    expect(parseDraft(`/verify ${'a'.repeat(200)}`)).toMatchObject({ kind: 'command', topic: 'a'.repeat(200) });
    expect(parseDraft(`/verify ${'a'.repeat(201)}`)).toEqual({ kind: 'invalid_topic', length: 201 });
  });

  it('refuses a verification topic with line separators, tabs or control characters anywhere, before trimming', () => {
    for (const draft of ['/verify\nil quorum', '/verify il\nquorum', '/verify il quorum\n', '/verify\n', '/verify\r\nil quorum', '/verify\til quorum', '/verify \til quorum', '/verify il quorum\t', '/verify il\u2028quorum', '/verify il quorum\u2029', '/verify\u2028il quorum', '/verify\u0007il quorum', '/verify il\u0085quorum', '/verify il quorum\u007f', '/verify\u00a0il\nquorum'])
      expect(parseDraft(draft).kind, JSON.stringify(draft)).toBe('invalid_topic');
    expect(parseDraft('/verify\u00a0il quorum').kind).toBe('invalid_topic');
    expect(parseDraft(`/verify ${'a'.repeat(201)}\n`)).toEqual({ kind: 'invalid_topic', length: 201 });
    expect(cancelledDraft('/verify\nil quorum')).toBe('il quorum');
    expect(cancelledDraft('/verify\u0007il quorum')).toBe('il quorum');
    expect(cancelledDraft('/verify\n/example')).toBe(' /example');
  });

  it('treats only the exact /verify as the command, leaving quotes, paths, prefixes, longer tokens and later lines alone', () => {
    for (const draft of ['«/verify\nil quorum»', '"/verify"', '/verify/appunti', '/verify/appunti\nil quorum', 'prima\n/verify il quorum', ' /verify\nil quorum', '/verification\nil quorum', '/Verify\til quorum'])
      expect(parseDraft(draft), JSON.stringify(draft)).toEqual({ kind: 'text' });
    for (const draft of ['/verification', '/verification il quorum', '/Verify', '/ver il quorum'])
      expect(parseDraft(draft).kind, draft).toBe('unknown');
    for (const draft of ['/example\nil quorum', '/example\naltro', '/example\tqui', '/example \u2028latenza'])
      expect(parseDraft(draft).kind, draft).toBe('invalid_topic');
    expect(parseDraft('/teachback\til quorum')).toEqual({ kind: 'invalid_topic', length: 9 });
  });

  it('prepares an exact command, with the trimmed topic when there is one', () => {
    expect(parseDraft('/detail')).toMatchObject({ kind: 'command', command: { choice: 'detailed' } });
    expect(parseDraft('/detail')).not.toHaveProperty('topic');
    expect(parseDraft('/example ')).not.toHaveProperty('topic');
    expect(parseDraft('/example   la ricorsione in coda  ')).toMatchObject({ kind: 'command', command: { choice: 'example' }, topic: 'la ricorsione in coda' });
  });

  it('marks an unknown token, a prefix with an argument and an alias as unknown, never as text to send', () => {
    for (const draft of ['/ignoto', '/exa ricorsione', '/detailed', '/Example']) {
      expect(parseDraft(draft).kind, draft).toBe('unknown');
    }
  });

  it('accepts a topic up to 200 UTF-16 units and refuses a longer one as a local diagnostic', () => {
    expect(parseDraft(`/shorter ${'a'.repeat(200)}`)).toMatchObject({ kind: 'command', topic: 'a'.repeat(200) });
    for (const topic of ['a'.repeat(201), '𝛼'.repeat(101), 'tra\u0007due', 'metà\uD800']) {
      expect(parseDraft(`/shorter ${topic}`).kind).toBe('invalid_topic');
    }
  });

  it('keeps paths, divisions, quotes, later lines and prose as text', () => {
    for (const draft of ['', 'ciao', '/usr/bin/env', '/2', '1/2', '/ ciao', '//commento', '/foo.txt', '/éx', ' /example', '"/example"', '`/ignoto`', '/example/note', '/detail due\u2029righe', 'vedi /example'])
      expect(parseDraft(draft), draft).toEqual({ kind: 'text' });
  });
});

describe('commandDraft and cancelledDraft', () => {
  it('completes a menu choice into a prepared command without a topic', () => {
    const example = REPHRASE_COMMANDS.find((command) => command.choice === 'example')!;
    expect(parseDraft(commandDraft(example))).toMatchObject({ kind: 'command', command: { choice: 'example' } });
    expect(parseDraft(commandDraft(example))).not.toHaveProperty('topic');
  });

  it('leaves the argument as the draft on cancel, and text unchanged', () => {
    expect(cancelledDraft('/example  la ricorsione ')).toBe('la ricorsione');
    expect(cancelledDraft('/ignoto qualcosa')).toBe('qualcosa');
    expect(cancelledDraft('/ex')).toBe('');
    expect(cancelledDraft('/')).toBe('');
    expect(cancelledDraft('/usr/bin')).toBe('/usr/bin');
    const literal = cancelledDraft('/example /shorter');
    expect(literal.trim()).toBe('/shorter');
    expect(parseDraft(literal).kind).toBe('text');
  });
});

describe('commandTarget', () => {
  const ready = { sectionStart: 0, study: true, responding: false, exerciseInFlight: false };

  it('targets the latest Tutor entry of the section that was not interrupted', () => {
    const entries = [entry(1, 'tutor'), entry(2, 'learner'), entry(3, 'tutor'), entry(4, 'tutor', { interrupted: true }), entry(5, 'learner')];
    expect(commandTarget({ ...ready, entries })).toEqual({ kind: 'ready', entry: entries[2] });
  });

  it('starts a new simplification from the source even if the request fell out of the page', () => {
    const source = entry(1, 'tutor');
    const entries = [source, entry(3, 'tutor', { simplified: true })];
    expect(commandTarget({ ...ready, entries, studyCommand: 'simplify' })).toEqual({ kind: 'ready', entry: source });
  });

  it('keeps the original message as the command target before and after the comparison is revealed', () => {
    const source = entry(1, 'tutor');
    const cases = { situation: 'Replica', claim: 'Dato nuovo', caseA: 'Scrittura applicata', caseB: 'In coda' };
    const entries = [source, entry(2, 'tutor', { example: { phase: 'contrast', ...cases } })];
    expect(commandTarget({ ...ready, entries })).toEqual({ kind: 'ready', entry: source });
    entries.push(entry(3, 'tutor', { example: { phase: 'compared', ...cases, counterexample: 'B', rule: 'Serve la scrittura.' } }));
    expect(commandTarget({ ...ready, entries })).toEqual({ kind: 'ready', entry: source });
    expect(commandTarget({ ...ready, entries, sectionStart: 1 })).toMatchObject({ kind: 'unavailable' });
  });

  it('keeps the original message as the target of every command while a challenge waits or after its solution, and after the request', () => {
    const source = entry(1, 'tutor', { action: 'ask' });
    const challenge = { situation: 'Assistenza in biblioteca', facts: 'Media di otto minuti.', decision: 'Puoi annunciare dieci minuti per tutti?' };
    const resolved = { ...challenge, solution: 'No.', connection: 'La media non è il massimo.', limit: 'Con il massimo a nove, sì.' };
    const entries = [source, entry(2, 'learner', { choice: 'challenge' }), entry(3, 'tutor', { action: 'explain', example: { phase: 'challenge', ...challenge } })];
    for (const studyCommand of [undefined, 'contrast', 'challenge', 'simplify'] as const) {
      expect(commandTarget({ ...ready, entries, studyCommand })).toEqual({ kind: 'ready', entry: source });
    }
    entries[2] = entry(3, 'tutor', { action: 'explain', example: { phase: 'resolved', ...resolved } });
    expect(commandTarget({ ...ready, entries, studyCommand: 'challenge' })).toEqual({ kind: 'ready', entry: source });
    expect(entries.map(isolatedOf)).toEqual([null, 'challenge', 'challenge']);
  });

  it('does not silently switch to a different question when the latest one is a recall from another node', () => {
    const entries = [entry(1, 'tutor', { nodeId: 'a' }), entry(2, 'tutor', { nodeId: 'a', questionNodeId: 'b' })];
    expect(commandTarget({ ...ready, entries, studyCommand: 'contrast' })).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('altro nodo') });
    expect(commandTarget({ ...ready, entries, studyCommand: 'challenge' })).toMatchObject({ kind: 'unavailable', reason: expect.stringMatching(/altro nodo.*sfida/) });
    expect(commandTarget({ ...ready, entries, studyCommand: 'simplify' })).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('altro nodo') });
    expect(commandTarget({ ...ready, entries })).toEqual({ kind: 'ready', entry: entries[1] });
  });

  it('explains why nothing can be rephrased: another node, a turn in progress, a session that is not study', () => {
    const entries = [entry(1, 'tutor'), entry(2, 'learner')];
    expect(commandTarget({ ...ready, entries, sectionStart: 1 })).toMatchObject({ kind: 'unavailable' });
    expect(commandTarget({ ...ready, entries: [entry(1, 'tutor', { interrupted: true })] })).toMatchObject({ kind: 'unavailable' });
    expect(commandTarget({ ...ready, entries, responding: true })).toMatchObject({ kind: 'unavailable' });
    expect(commandTarget({ ...ready, entries, exerciseInFlight: true })).toMatchObject({ kind: 'unavailable', reason: expect.stringContaining('esercizio') });
    expect(commandTarget({ ...ready, entries, study: false })).toMatchObject({ kind: 'unavailable' });
  });

  it.each<['contrast' | 'challenge', RegExp]>([['contrast', /confronto/], ['challenge', /sfida/]])('speaks of the study, not a rephrase, when /%s cannot start', (isolated, words) => {
    const entries = [entry(1, 'tutor'), entry(2, 'learner')];
    for (const blocked of [{ study: false }, { responding: true }, { exerciseInFlight: true }, { sectionStart: 1 }]) {
      const target = commandTarget({ ...ready, entries, ...blocked, studyCommand: isolated });
      expect(target, JSON.stringify(blocked)).toMatchObject({ kind: 'unavailable', reason: expect.stringMatching(words) });
    }
    expect(commandTarget({ ...ready, entries, studyCommand: isolated })).toEqual({ kind: 'ready', entry: entries[0] });
  });
});
