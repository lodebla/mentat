import { readdirSync, readFileSync } from 'node:fs';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { createTutorToolRegistry, HISTORY_TUTOR_TOOLS, summarizeArtifactSpec, type ArtifactSpec } from './tutor-tools';

const registry = createTutorToolRegistry();
const presentation = { message: 'Vediamo.' };
const common = { conceptId: 'database-replication', intent: 'x', presentation };

// The five examples of product spec §12.
const examples: ReadonlyArray<{ tool: string; arguments: unknown }> = [
  {
    tool: 'explain',
    arguments: {
      conceptId: 'consistent-hashing',
      intent: 'explain_node_removal',
      presentation: {
        message: "Con consistent hashing, rimuovere un nodo richiede di riallocare soprattutto le chiavi appartenenti alla sua porzione dell'anello.",
        artifacts: [{ type: 'diagram', goal: 'Confrontare la redistribuzione delle chiavi prima e dopo la rimozione di un nodo' }],
      },
    },
  },
  {
    tool: 'ask',
    arguments: {
      conceptId: 'load-balancing',
      intent: 'elicit_reasoning',
      presentation: {
        message: 'Guarda questa architettura. Un server sta ricevendo quasi tutto il traffico. Cosa modificheresti?',
        artifacts: [{ type: 'diagram', goal: 'Mostrare tre application server con traffico fortemente sbilanciato' }],
      },
      response: { kind: 'free_text' },
    },
  },
  {
    tool: 'artifact',
    arguments: {
      conceptId: 'database-replication',
      intent: 'predict_stale_read',
      presentation: { message: 'Prima di guardare i numeri, prova a prevedere.' },
      artifact: {
        type: 'predict',
        question: 'Un utente modifica il profilo e lo rilegge da una replica 50 ms dopo. La replica è in ritardo di 200 ms. Cosa vede?',
        options: ['Il profilo nuovo', 'Il profilo vecchio', 'Dipende dal browser'],
        reveal: {
          text: 'Vede il profilo vecchio: la lettura arriva alla replica prima della modifica.',
          chart: { type: 'interactive_chart', goal: 'Mostrare quando la lettura restituisce il dato vecchio' },
        },
      },
    },
  },
  {
    tool: 'exercise',
    arguments: {
      conceptId: 'database-replication',
      intent: 'test_application',
      presentation: { message: 'Vediamo se ti torna con un caso concreto.' },
      knowledgeTarget: 'replication-lag',
    },
  },
  { tool: 'next', arguments: { reason: 'objective_met' } },
];

describe('Tutor tool registry', () => {
  it.each(examples)('accepts the §12 example for $tool', (example) => {
    const parsed = registry.parse(example.tool, example.arguments);
    expect(parsed.call).toMatchObject({ kind: 'pedagogical', action: example.tool });
    expect(parsed.call).not.toHaveProperty('argumentError');
    expect(parsed.args).toEqual(example.arguments);
  });

  it('lets the Tutor request a comparison but not claim a swap or a cause', () => {
    const pair = { criterionId: 'c', basis: '34', step: '43' };
    const request = { ...common, errorCheck: { kind: 'comparison', ...pair } };
    expect(registry.parse('explain', request).args).toEqual(request);
    for (const kind of ['digits', 'roles', 'completion', 'typo']) {
      expect(registry.parse('explain', { ...common, errorCheck: { kind, ...pair } }).call).toHaveProperty('argumentError');
    }
  });
  it('carries the reason of next to the turn rules', () => {
    expect(registry.parse('next', { reason: 'learner_request' }).call).toEqual({ kind: 'pedagogical', action: 'next', reason: 'learner_request' });
  });

  it('recognises internal tools and unknown names', () => {
    expect(registry.parse('read_node', { conceptId: 'c1' })).toEqual({ call: { kind: 'internal', name: 'read_node' }, args: { conceptId: 'c1' } });
    expect(registry.parse('list_artifacts', {}).call).toMatchObject({ kind: 'internal', name: 'list_artifacts', argumentError: expect.any(String) });
    expect(registry.parse('grant_learned', {})).toEqual({ call: { kind: 'unknown', name: 'grant_learned' } });
  });

  it.each<[string, string, unknown]>([
    ['a missing message', 'explain', { ...common, presentation: {} }],
    ['an empty message', 'explain', { ...common, presentation: { message: '' } }],
    ['an unknown property', 'explain', { ...common, grade: 'pass' }],
    ['a supposed mental cause', 'explain', { ...common, errorCheck: { kind: 'careless' } }],
    ['a check without a basis', 'explain', { ...common, errorCheck: { kind: 'principle', criterionId: 'c', step: 'uguali' } }],
    ['an unknown check with a quotation', 'explain', { ...common, errorCheck: { kind: 'unknown', step: 'testo' } }],
    ['a new verdict inside a check', 'explain', { ...common, errorCheck: { kind: 'unknown', grade: 'pass' } }],
    ['a check on a question', 'ask', { ...common, response: { kind: 'free_text' }, errorCheck: { kind: 'unknown' } }],
    ['a static artifact of another type', 'explain', { ...common, presentation: { message: 'm', artifacts: [{ type: 'image', goal: 'g' }] } }],
    ['a missing response', 'ask', common],
    ['a choice with one option', 'ask', { ...common, response: { kind: 'choice', options: ['solo'] } }],
    ['a level chosen by the Tutor', 'exercise', { ...common, knowledgeTarget: 't', level: 2 }],
    ['a missing target', 'exercise', common],
    ['an item chosen by the Tutor', 'exercise', { ...common, knowledgeTarget: 't', exerciseId: 'e1' }],
    ['a purpose of the exercise', 'exercise', { ...common, knowledgeTarget: 't', purpose: 'rendere più facile' }],
    ['a free reason next to the request', 'exercise', { ...common, knowledgeTarget: 't', learnerRequest: { kind: 'less_load', quote: 'più leggero', reason: 'è frustrato' } }],
    ['a request of an unknown kind', 'exercise', { ...common, knowledgeTarget: 't', learnerRequest: { kind: 'easier', quote: 'più leggero' } }],
    ['a request without the learner’s words', 'exercise', { ...common, knowledgeTarget: 't', learnerRequest: { kind: 'less_load', quote: '' } }],
    ['two requests', 'exercise', { ...common, knowledgeTarget: 't', learnerRequest: [{ kind: 'less_load', quote: 'più leggero' }, { kind: 'more_challenge', quote: 'più sfida' }] }],
    ['an invented reason', 'next', { reason: 'learned' }],
    ['a next tool that tries to assign progress', 'next', { reason: 'objective_met', learned: true }],
    ['a single step', 'artifact', { ...common, artifact: { type: 'steps', steps: [{ text: 'uno' }] } }],
    ['nine steps', 'artifact', { ...common, artifact: { type: 'steps', steps: Array.from({ length: 9 }, () => ({ text: 'p' })) } }],
    ['one alternative', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A'], criteria: ['c1', 'c2'], cells: [['x'], ['y']] } }],
    ['indistinguishable columns', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A B', 'A  B'], criteria: ['x', 'y'], cells: [['1', '2'], ['3', '4']] } }],
    ['indistinguishable rows', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A', 'B'], criteria: ['Caffè', 'Caffe\u0300'], cells: [['1', '2'], ['3', '4']] } }],
    ['blank header', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A', 'B'], criteria: ['x', '  '], cells: [['1', '2'], ['3', '4']] } }],
    ['seven criteria', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A', 'B'], criteria: ['1', '2', '3', '4', '5', '6', '7'], cells: [] } }],
    ['a missing cell', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A', 'B'], criteria: ['c1', 'c2'], cells: [['x', 'y'], ['z']] } }],
    ['a blank cell', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A', 'B'], criteria: ['c1', 'c2'], cells: [['x', 'y'], ['z', '  ']] } }],
    ['a missing row', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A', 'B'], criteria: ['c1', 'c2'], cells: [['x', 'y']] } }],
    ['one prediction option', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['a'], reveal: { text: 'r' } } }],
    ['six prediction options', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['a', 'b', 'c', 'd', 'e', 'f'], reveal: { text: 'r' } } }],
    ['a blank prediction question', 'artifact', { ...common, artifact: { type: 'predict', question: '  ', options: ['a', 'b'], reveal: { text: 'r' } } }],
    ['a blank prediction option', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['a', ' '], reveal: { text: 'r' } } }],
    ['repeated prediction options', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['Sì', ' sì'], reveal: { text: 'r' } } }],
    ['options that render alike', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['6 minuti', '6\tminuti'], reveal: { text: 'r' } } }],
    ['a blank prediction result', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['a', 'b'], reveal: { text: '  ' } } }],
    ['a prediction result with a chart that is not interactive', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['a', 'b'], reveal: { text: 'r', chart: { type: 'chart', goal: 'g' } } } }],
    ['a block outside the catalogue', 'artifact', { ...common, artifact: { type: 'html', source: '<script>' } }],
    ['a reversed line range', 'explain', { ...common, presentation: { message: 'm', codeRefs: [{ path: 'a.ts', startLine: 9, endLine: 3 }] } }],
    ['a reversed line range in a step', 'artifact', { ...common, artifact: { type: 'steps', steps: [{ text: 'a' }, { text: 'b', codeRefs: [{ path: 'a.ts', startLine: 9, endLine: 3 }] }] } }],
  ])('refuses %s with a reason for the Tutor', (_label, tool, args) => {
    const parsed = registry.parse(tool, args);
    expect(parsed.call).toMatchObject({ kind: 'pedagogical', action: tool, argumentError: expect.stringMatching(/\S/) });
    expect(parsed.args).toBeUndefined();
  });

  it('accepts an exercise with a single verifiable request of the learner', () => {
    const args = { ...common, knowledgeTarget: 't', learnerRequest: { kind: 'less_load', quote: 'qualcosa di più leggero' } };
    expect(registry.parse('exercise', args)).toMatchObject({ call: { kind: 'pedagogical', action: 'exercise' }, args });
  });

  it('accepts complete catalogue blocks at their bounds', () => {
    const steps = { type: 'steps', steps: Array.from({ length: 8 }, (_, index) => ({ text: `passo ${index}` })) };
    const compare = { type: 'compare', alternatives: ['A', 'B', 'C', 'D'], criteria: ['c1', 'c2'], cells: [['1', '2', '3', '4'], ['5', '6', '7', '8']] };
    const predict = { type: 'predict', question: 'q', options: ['a', 'b', 'c', 'd', 'e'], reveal: { text: 'r', artifacts: [{ type: 'diagram', goal: 'g' }], chart: { type: 'interactive_chart', goal: 'g' } } };
    for (const artifact of [steps, compare, predict, { type: 'interactive_chart', goal: 'g' }]) {
      expect(registry.parse('artifact', { ...common, artifact }).call).toEqual({ kind: 'pedagogical', action: 'artifact' });
    }
  });

  it('lets later specs add tools to the same registry without redefining existing ones', () => {
    const readFile = { name: 'read_file', kind: 'internal' as const, description: 'Leggi un file.', parameters: Type.Object({ path: Type.String({ minLength: 1 }) }) };
    const extended = registry.with([readFile]);
    expect(extended.parse('read_file', { path: 'src/a.ts' }).call).toEqual({ kind: 'internal', name: 'read_file' });
    expect(registry.parse('read_file', { path: 'src/a.ts' }).call).toEqual({ kind: 'unknown', name: 'read_file' });
    expect(() => extended.with([readFile])).toThrow(/twice/);
  });
});

describe('summarizeArtifactSpec', () => {
  it('describes a comparison cell by cell', () => {
    const compare: ArtifactSpec = { type: 'compare', alternatives: ['Leader', 'Quorum'], criteria: ['Latenza', 'Coerenza'], cells: [['bassa', 'media'], ['forte', 'regolabile']] };
    expect(summarizeArtifactSpec(compare)).toBe('Confronto fra Leader, Quorum. Latenza: Leader — bassa; Quorum — media. Coerenza: Leader — forte; Quorum — regolabile.');
  });

  it('describes steps in order', () => {
    expect(summarizeArtifactSpec({ type: 'steps', steps: [{ text: 'Scrivi.' }, { text: 'Replica.' }] })).toBe('Percorso in 2 passi. Passo 1: Scrivi. Passo 2: Replica.');
  });

  it('describes a prediction without revealing its result', () => {
    const summary = summarizeArtifactSpec({ type: 'predict', question: 'Cosa vede?', options: ['Nuovo', 'Vecchio'], reveal: { text: 'SEGRETO' } });
    expect(summary).toBe('Previsione: Cosa vede? Opzioni: Nuovo; Vecchio.');
    expect(summary).not.toContain('SEGRETO');
  });
});

describe('history tools (T17)', () => {
  const withHistory = createTutorToolRegistry().with(HISTORY_TUTOR_TOOLS);

  it('are internal read-only tools, absent from the ordinary registry', () => {
    expect(HISTORY_TUTOR_TOOLS.map((tool) => [tool.name, tool.kind])).toEqual([['list_sessions', 'internal'], ['search_history', 'internal'], ['read_history', 'internal'], ['read_pretest', 'internal']]);
    for (const tool of HISTORY_TUTOR_TOOLS) expect(registry.parse(tool.name, {}).call).toEqual({ kind: 'unknown', name: tool.name });
  });

  it('accept the documented arguments and refuse the rest', () => {
    expect(withHistory.parse('list_sessions', {}).call).toEqual({ kind: 'internal', name: 'list_sessions' });
    expect(withHistory.parse('list_sessions', { scope: 'all', limit: 3 }).call).toEqual({ kind: 'internal', name: 'list_sessions' });
    expect(withHistory.parse('search_history', { query: 'repliche', scope: 'all', from: '2026-03-01', to: '2026-03-31T10:00:00Z', limit: 5 }).call).toEqual({ kind: 'internal', name: 'search_history' });
    expect(withHistory.parse('read_history', { sessionId: 'x', before: 10, limit: 20 }).call).toEqual({ kind: 'internal', name: 'read_history' });
    expect(withHistory.parse('search_history', { query: '' }).call).toMatchObject({ argumentError: expect.any(String) });
    expect(withHistory.parse('search_history', { query: 'a', from: 'ieri' }).call).toMatchObject({ argumentError: expect.any(String) });
    expect(withHistory.parse('search_history', { query: 'a', from: '2026-04-02', to: '2026-04-01' }).call).toMatchObject({ argumentError: 'from non può essere successivo a to' });
    expect(withHistory.parse('read_history', { sessionId: 'x', before: 3, after: 1 }).call).toMatchObject({ argumentError: 'usa before oppure after, non entrambi' });
    expect(withHistory.parse('read_history', {}).call).toMatchObject({ argumentError: expect.any(String) });
    expect(withHistory.parse('list_sessions', { limit: 0 }).call).toMatchObject({ argumentError: expect.any(String) });
  });

  it('are never wired into a generator: only the Tutor names them, in the web app and in its model verification', () => {
    const worker = new URL('../../../apps/worker/src/', import.meta.url);
    // The worker module that gives a Tutor scenario of the model verification the tools of the web turn: the Tutor's, no generator's.
    const sources = readdirSync(worker).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && name !== 'tutor-scenario-tools.ts');
    for (const name of sources) expect(readFileSync(new URL(name, worker), 'utf8')).not.toMatch(/HISTORY_TUTOR_TOOLS|search_history|read_history|list_sessions/);
    expect(readFileSync(new URL('../../../apps/web/src/lib/tutor-conversation.ts', import.meta.url), 'utf8')).toContain('HISTORY_TUTOR_TOOLS');
    expect(readFileSync(new URL('tutor-scenario-tools.ts', worker), 'utf8')).toContain('HISTORY_TUTOR_TOOLS');
  });
});
