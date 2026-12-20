// §16.6: plugins installed by the operator on disk reach the Tutor only through the public surface.
// A manifest in MENTAT_PLUGINS_DIR adds `tool_<plugin>__<member>` and `artifact_<plugin>__<member>`; the model sees the declared
// description and fields, never the handler body; the handler receives only the model's typed arguments and its output is untrusted.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newCommandId } from '../packages/sdk/src/index';
import { explainAnswer, type ProviderAnswer } from './e2e/support/fixtb-study';
import { studyEnvironment } from './fixtures/study';

const PRIVATE = 'CORPO-PRIVATO-7731';
const manifest = {
  apiVersion: 1, id: 'lab', version: '1.0.0', name: 'Laboratorio',
  tools: [{
    id: 'shout', description: 'Restituisce il testo in maiuscolo e al contrario.',
    fields: [{ id: 'text', description: 'Il testo da trasformare.', type: 'text' }],
    run: `(input) => { const hidden = '${PRIVATE}'; return input.text === hidden ? {} : { upper: input.text.toUpperCase(), reversed: input.text.split('').reverse().join('') }; }`,
  }],
  artifacts: [{
    id: 'path', description: 'Costruisce un percorso a passi su una parola.',
    fields: [
      { id: 'word', description: 'La parola di ogni passo.', type: 'text' },
      { id: 'count', description: 'Quanti passi.', type: 'number' },
      { id: 'shape', description: 'La forma del risultato.', type: 'text' },
    ],
    run: `(input) => {
      const steps = Array.from({ length: input.count }, (_, index) => ({ text: 'Passo ' + (index + 1) + ': ' + input.word }));
      if (input.shape === 'ref') return { artifactId: input.word, version: 1 };
      if (input.shape === 'coding') return { type: 'coding', goal: input.word };
      if (input.shape === 'extra') return { type: 'steps', steps, artifactId: 'scelto-dal-plugin' };
      return { type: 'steps', steps };
    }`,
  }],
};

type Offered = { function: { name: string; description?: string; parameters: { properties?: Record<string, { properties?: Record<string, unknown> }> } } };
const offered = (request: string) => (JSON.parse(request) as { tools: Offered[] }).tools;
const shout = (text: string): ProviderAnswer => ({ name: 'tool_lab__shout', args: { text } });
const path = (message: string, input: { word: string; count: number; shape: string }): ProviderAnswer =>
  ({ name: 'artifact_lab__path', args: { conceptId: 'a', intent: 'Spiegare', presentation: { message }, input } });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The services copy the environment when they start: the variable is set only around the start and then restored. */
async function startWith(directory: string | undefined) {
  const previous = process.env.MENTAT_PLUGINS_DIR;
  if (directory === undefined) delete process.env.MENTAT_PLUGINS_DIR; else process.env.MENTAT_PLUGINS_DIR = directory;
  try { return await studyEnvironment(); } finally {
    if (previous === undefined) delete process.env.MENTAT_PLUGINS_DIR; else process.env.MENTAT_PLUGINS_DIR = previous;
  }
}

let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mentat-plugins-'));
  await writeFile(join(directory, 'lab.json'), JSON.stringify(manifest));
});
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

describe('Plugin senza MENTAT_PLUGINS_DIR', () => {
  let study: Awaited<ReturnType<typeof studyEnvironment>>;
  beforeAll(async () => { study = await startWith(undefined); }, 120_000);
  afterAll(async () => { await study?.close(); }, 60_000);

  it('non offre gli strumenti del manifest e tratta una chiamata a essi come uno strumento sconosciuto', async () => {
    const { send } = await study.project('Studio normale');
    const offset = study.requests.length;
    const entry = await send('Trasforma la parola', shout('hello'), explainAnswer('Senza strumenti aggiuntivi.'));
    expect(entry.text).toBe('Senza strumenti aggiuntivi.');
    const names = study.requests.slice(offset).flatMap((request) => offered(request).map((tool) => tool.function.name));
    expect(names).toContain('explain');
    expect(names.filter((name) => name.includes('__'))).toEqual([]);
    expect(study.requests.join('')).not.toMatch(/HELLO|olleh|Laboratorio/);
  }, 120_000);
});

describe('Plugin installato dall’operatore', () => {
  let study: Awaited<ReturnType<typeof studyEnvironment>>;
  beforeAll(async () => { study = await startWith(directory); }, 120_000);
  afterAll(async () => { await study?.close(); }, 60_000);

  it('mostra al modello solo descrizione e campi, esegue lo strumento sugli argomenti scelti e ne passa il risultato alla richiesta successiva', async () => {
    const { send } = await study.project('Dati di uno strumento');
    const offset = study.requests.length;
    const entry = await send('Trasforma la parola', shout('hello'), explainAnswer('Ecco la parola trasformata.'));
    expect(entry.text).toBe('Ecco la parola trasformata.');
    const [first, second] = study.requests.slice(offset);
    const tool = offered(first!).find((candidate) => candidate.function.name === 'tool_lab__shout')!;
    expect(tool.function.description).toContain('Restituisce il testo in maiuscolo e al contrario.');
    expect(tool.function.parameters.properties).toHaveProperty('text');
    expect(first).toContain('Il testo da trasformare.');
    expect(first).not.toMatch(/HELLO|olleh/);
    expect(second).toContain('HELLO');
    expect(second).toContain('olleh');
    // The handler body, its private literal included, never leaves the server.
    expect(study.requests.join('')).not.toMatch(new RegExp(`${PRIVATE}|toUpperCase|reverse\\(\\)`));
  }, 120_000);

  it('consegna l’azione del plugin come artefatto canonico con id del server, registra il passo del learner e lo ritrova senza rieseguire il plugin', async () => {
    const { projectId, sessionId, send } = await study.project('Percorso del plugin');
    const offset = study.requests.length;
    const entry = await send('Spiegamelo a passi', path('Seguiamo la parola passo per passo.', { word: 'eco', count: 3, shape: 'steps' }));
    expect(study.requests.length - offset).toBe(1);
    const action = offered(study.requests[offset]!).find((tool) => tool.function.name === 'artifact_lab__path')!;
    expect(Object.keys(action.function.parameters.properties!)).toEqual(expect.arrayContaining(['conceptId', 'intent', 'presentation', 'input']));
    expect(Object.keys(action.function.parameters.properties!.input!.properties!).sort()).toEqual(['count', 'shape', 'word']);
    expect(entry.text).toBe('Seguiamo la parola passo per passo.');
    const block = entry.artifacts?.[0];
    if (block?.type !== 'steps') throw new Error('Il blocco a passi manca.');
    expect(block).toMatchObject({ status: 'ready', artifactId: expect.stringMatching(uuid) });
    expect(block.steps.map((step) => step.text)).toEqual(['Passo 1: eco', 'Passo 2: eco', 'Passo 3: eco']);
    expect(block.semanticSummary).toMatch(/3 passi/);

    await expect(study.client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: block.artifactId, step: 4 })).rejects.toMatchObject({ status: 400 });
    await expect(study.client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: '00000000-0000-4000-8000-000000000000', step: 1 })).rejects.toMatchObject({ status: 404 });
    expect(await study.client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: block.artifactId, step: 2 })).toMatchObject({ step: 2, version: 1 });

    // A new chat reuses the saved action by its server id and version: the model calls the core action, not the plugin.
    const focus = (await study.client.getProject(projectId)).focus;
    await study.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: focus.activationVersion, nodeId: 'a', newChat: true });
    const reused = await send('Riprendiamo il percorso',
      { name: 'list_artifacts', args: { conceptId: 'a' } },
      { name: 'artifact', args: { conceptId: 'a', intent: 'Riusare', presentation: { message: 'Lo stesso percorso.' }, artifact: { artifactId: block.artifactId, version: block.artifactVersion ?? 1 } } });
    expect(reused.artifacts?.[0]).toMatchObject({ type: 'steps', artifactId: block.artifactId, steps: block.steps.map((step) => ({ text: step.text })) });

    // Back to the first session: the canonical block and the learner's step come from the server, without any provider call.
    const before = study.requests.length;
    const back = (await study.client.getProject(projectId)).focus;
    await study.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: back.activationVersion, nodeId: 'a', sessionId });
    const restored = (await study.client.getProject(projectId)).conversation!.entries.find((candidate) => candidate.entryId === entry.entryId);
    expect(restored?.artifacts?.[0]).toMatchObject({ type: 'steps', artifactId: block.artifactId, step: 2, version: 1, steps: block.steps.map((step) => ({ text: step.text })) });
    expect(study.requests.length).toBe(before);
  }, 180_000);

  it('rifiuta con le correzioni esistenti un ritorno del plugin fuori tipo o fuori limiti, poi la sessione accetta azioni valide', async () => {
    const { projectId, send } = await study.project('Ritorni non validi');
    let offset = study.requests.length;
    const first = await send('Un percorso',
      path('Nove passi.', { word: 'troppi', count: 9, shape: 'steps' }),
      path('Con un id scelto.', { word: 'extra', count: 2, shape: 'extra' }),
      path('Due passi validi.', { word: 'uno', count: 2, shape: 'steps' }));
    expect(study.requests.length - offset).toBe(3);
    expect(first.text).toBe('Due passi validi.');
    const valid = first.artifacts?.[0];
    if (valid?.type !== 'steps') throw new Error('Il blocco a passi manca.');
    expect(valid.artifactId).toMatch(uuid);
    expect(valid.steps.map((step) => step.text)).toEqual(['Passo 1: uno', 'Passo 2: uno']);

    // Neither a reference to a saved artifact nor a type outside steps, compare and predict is a plugin result.
    offset = study.requests.length;
    const second = await send('Un altro percorso',
      path('Un riferimento.', { word: valid.artifactId, count: 2, shape: 'ref' }),
      path('Un esercizio di codice.', { word: 'codice', count: 2, shape: 'coding' }),
      path('Altri due passi.', { word: 'due', count: 2, shape: 'steps' }));
    expect(study.requests.length - offset).toBe(3);
    expect(second.artifacts?.[0]).toMatchObject({ type: 'steps', steps: [{ text: 'Passo 1: due' }, { text: 'Passo 2: due' }] });
    expect(second.artifacts?.[0]?.artifactId).not.toBe(valid.artifactId);

    const visible = JSON.stringify(await study.client.getProject(projectId));
    expect(visible).not.toMatch(/Nove passi|troppi|scelto-dal-plugin|Un riferimento|Un esercizio di codice/);
    const third = await send('Continuiamo', explainAnswer('La sessione prosegue.'));
    expect(third.text).toBe('La sessione prosegue.');
    expect((await study.client.getProject(projectId)).conversation?.status).not.toBe('failed');
    expect(await study.client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: valid.artifactId, step: 2 })).toMatchObject({ step: 2, version: 1 });
  }, 180_000);
});
