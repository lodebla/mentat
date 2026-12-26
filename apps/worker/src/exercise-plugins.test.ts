import { describe, expect, it } from 'vitest';
import type { MentatPlugin } from '@mentat/contract';
import { validateExerciseItem } from '@mentat/engine';
import { compileExtensionDraft, exerciseExtensions, type ControlledDraft } from './exercise-plugins';
import { argumentsOf, draftMatchesRequest, draftTool } from './exercise-preparation';
import { checkExercisePlugins } from './generator-verification';

const AREA = `(input) => {
  const area = input.base * input.altezza;
  return {
    type: 'multiple_choice',
    prompt: 'Un rettangolo ha base ' + input.base + ' cm e altezza ' + input.altezza + ' cm. Quanto misura la sua area?',
    options: [
      { id: 'a', text: area + ' cm²', correct: true },
      { id: 'b', text: 2 * (input.base + input.altezza) + ' cm²', correct: false, distractorRationale: 'Confonde area e perimetro.' },
      { id: 'c', text: (input.base + input.altezza) + ' cm²', correct: false, distractorRationale: 'Somma i lati invece di moltiplicarli.' },
    ],
    estimatedDurationSeconds: 60,
  };
}`;
const fields = [{ id: 'base', description: 'Base in cm', type: 'number' as const }, { id: 'altezza', description: 'Altezza in cm', type: 'number' as const }];
const geom = (run: string, level: 1 | 2 | 3 = 1): MentatPlugin => ({ apiVersion: 1, id: 'geom', version: '1.0.0', name: 'Geometria', exercises: [{ id: 'area', description: 'Esercizio sull’area di un rettangolo.', fields, run, level, example: { base: 7, altezza: 4 } }] });
const request: ControlledDraft = { itemId: 'work-1', targetId: 'target-1', targetRevision: '2', level: 1, difficultyBand: 'easy', recallOnly: false };
const matches = (item: unknown) => {
  const checked = validateExerciseItem(item);
  return checked.valid && draftMatchesRequest(checked.item, { targetId: 'target-1', targetRevision: '2', level: 1, difficultyBand: 'easy' });
};
const call = (name: string, args: unknown) => ({ type: 'toolCall', id: name, name, arguments: args });

describe('exercise types of installed plugins', () => {
  it('compiles a call of the declared type into a draft that passes the checks of an ordinary draft, under the request’s identity', async () => {
    const [extension] = exerciseExtensions([geom(AREA)], 1);
    expect(extension?.tool.name).toBe('exercise_geom__area');
    const item = await compileExtensionDraft(extension!, { base: 3, altezza: 4 }, request);
    expect(matches(item)).toBe(true);
    expect(item).toMatchObject({ itemId: 'work-1', knowledgeTarget: 'target-1', targetRevision: '2', level: 1, difficultyBand: 'easy', memoryMeasurement: 'none', version: 1, status: 'draft', type: 'multiple_choice' });
  });

  it('offers nothing when no plugin is installed or none declares the requested level', () => {
    expect(exerciseExtensions([], 1)).toEqual([]);
    expect(exerciseExtensions([geom(AREA, 3)], 1)).toEqual([]);
  });

  it('refuses a type that writes another target, level or identity, or cites the repository', async () => {
    for (const extra of ['knowledgeTarget: "altro"', 'level: 2', 'itemId: "x"', 'status: "validated"', 'codeRefs: [{ path: "src/a.ts" }]', 'artifacts: [{ type: "text", goal: "g" }]']) {
      const run = `(input) => ({ ...(${AREA})(input), ${extra} })`;
      const [extension] = exerciseExtensions([geom(run)], 1);
      expect(await compileExtensionDraft(extension!, { base: 3, altezza: 4 }, request)).toBeNull();
    }
    const cited = `(input) => { const item = (${AREA})(input); item.options[0].codeRef = { path: 'src/a.ts' }; return item; }`;
    expect(await compileExtensionDraft(exerciseExtensions([geom(cited)], 1)[0]!, { base: 3, altezza: 4 }, request)).toBeNull();
  });

  it('refuses arguments outside the declared fields and a failing handler', async () => {
    const [extension] = exerciseExtensions([geom(AREA)], 1);
    expect(await compileExtensionDraft(extension!, { base: 3 }, request)).toBeNull();
    expect(await compileExtensionDraft(extension!, { base: 'tre', altezza: 4 }, request)).toBeNull();
    expect(await compileExtensionDraft(exerciseExtensions([geom('(input) => { throw new Error("no"); }')], 1)[0]!, { base: 3, altezza: 4 }, request)).toBeNull();
  });

  it('leaves to the ordinary checks a form that does not fit the requested level', async () => {
    const [extension] = exerciseExtensions([geom(AREA, 2)], 2);
    const item = await compileExtensionDraft(extension!, { base: 3, altezza: 4 }, { ...request, level: 2 });
    expect(validateExerciseItem(item).valid).toBe(false);
  });

  it('checks examples of L1, L2 and L3 even when the provider would only send a native L2 draft', async () => {
    expect(await checkExercisePlugins([geom(AREA)], false)).toBeNull();
    for (const level of [1, 2, 3] as const) {
      const issue = await checkExercisePlugins([geom('() => ({})', level)], false);
      expect(issue).toContain(`exercise_geom__area`);
      expect(issue).toContain(`livello ${level}`);
    }
  });

  it('counts source readers when checking the Anthropic tool limit for an exercise', async () => {
    const sample = geom(AREA);
    const plugins = [8, 8, 3].map((count, i) => ({
      ...sample, id: `geometry${i}`,
      exercises: Array.from({ length: count }, (_, n) => ({ ...sample.exercises![0]!, id: `area${n}` })),
    }));
    expect(await checkExercisePlugins(plugins, true)).toContain('23 strumenti');
  });

  it('prefers recall only if the exercise measures it, never degrading a recall-only review', async () => {
    const text = `() => ({type:'open_short',prompt:'Definisci area e perimetro',referenceAnswer:'Misura di superficie e misura di contorno.',
      estimatedDurationSeconds:60,evaluation:{criteria:[{id:'a',text:'Superficie',measurement:'recall'},{id:'b',text:'Contorno',measurement:'recall'}]}})`;
    const compile = (run: string, recallOnly: boolean) => compileExtensionDraft(exerciseExtensions([geom(run, 2)], 2)[0]!,
      { base: 7, altezza: 4 }, { ...request, level: 2, recallOnly, preferRecall: true });
    const hinted = `() => ({...(${text})(), hints:['Pensa al contorno.']})`;
    const initial = await compile(hinted, false);
    expect(initial).toMatchObject({ memoryMeasurement: 'none' });
    expect(validateExerciseItem(initial).valid).toBe(true);
    expect(validateExerciseItem(await compile(hinted, true)).valid).toBe(false);
    expect(await compile(text, false)).toMatchObject({ memoryMeasurement: 'recall' });
  });

  it('reads no draft from a response that calls a type and submit_exercise_draft together', () => {
    const both = { content: [call('exercise_geom__area', { base: 3, altezza: 4 }), call(draftTool.name, { item: {} })] };
    expect(argumentsOf(both, 'exercise_geom__area')).toBeNull();
    expect(argumentsOf(both, draftTool.name)).toBeNull();
    expect(argumentsOf({ content: [call('exercise_geom__area', '{"base":3,"altezza":4}')] }, 'exercise_geom__area')).toEqual({ base: 3, altezza: 4 });
  });
});
