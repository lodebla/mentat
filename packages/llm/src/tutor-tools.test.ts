import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { createTutorToolRegistry, summarizeArtifactSpec, type ArtifactSpec } from './tutor-tools';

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
      level: 2,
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
    ['a static artifact of another type', 'explain', { ...common, presentation: { message: 'm', artifacts: [{ type: 'image', goal: 'g' }] } }],
    ['a missing response', 'ask', common],
    ['a choice with one option', 'ask', { ...common, response: { kind: 'choice', options: ['solo'] } }],
    ['level 4', 'exercise', { ...common, knowledgeTarget: 't', level: 4 }],
    ['a missing target', 'exercise', { ...common, level: 2 }],
    ['an item chosen by the Tutor', 'exercise', { ...common, knowledgeTarget: 't', level: 2, exerciseId: 'e1' }],
    ['an invented reason', 'next', { reason: 'learned' }],
    ['a single step', 'artifact', { ...common, artifact: { type: 'steps', steps: [{ text: 'uno' }] } }],
    ['nine steps', 'artifact', { ...common, artifact: { type: 'steps', steps: Array.from({ length: 9 }, () => ({ text: 'p' })) } }],
    ['one alternative', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A'], criteria: ['c1', 'c2'], cells: [['x'], ['y']] } }],
    ['seven criteria', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A', 'B'], criteria: ['1', '2', '3', '4', '5', '6', '7'], cells: [] } }],
    ['a missing cell', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A', 'B'], criteria: ['c1', 'c2'], cells: [['x', 'y'], ['z']] } }],
    ['a blank cell', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A', 'B'], criteria: ['c1', 'c2'], cells: [['x', 'y'], ['z', '  ']] } }],
    ['a missing row', 'artifact', { ...common, artifact: { type: 'compare', alternatives: ['A', 'B'], criteria: ['c1', 'c2'], cells: [['x', 'y']] } }],
    ['one prediction option', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['a'], reveal: { text: 'r' } } }],
    ['six prediction options', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['a', 'b', 'c', 'd', 'e', 'f'], reveal: { text: 'r' } } }],
    ['a blank prediction question', 'artifact', { ...common, artifact: { type: 'predict', question: '  ', options: ['a', 'b'], reveal: { text: 'r' } } }],
    ['a blank prediction option', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['a', ' '], reveal: { text: 'r' } } }],
    ['repeated prediction options', 'artifact', { ...common, artifact: { type: 'predict', question: 'q', options: ['Sì', ' sì'], reveal: { text: 'r' } } }],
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
