// §16.6: plugins installed by the operator on disk reach the Tutor only through the public surface.
// A manifest in MENTAT_PLUGINS_DIR adds `tool_<plugin>__<member>` and `artifact_<plugin>__<member>`; the model sees the declared
// description and fields, never the handler body; the handler receives only the model's typed arguments and its output is untrusted.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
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
  }, {
    id: 'measure', description: 'Calcola una misura.',
    fields: [{ id: 'path', description: 'Dato di prova.', type: 'text' }],
    run: `({path}) => {
      if (path === 'lenta') { for (;;) {} }
      if (path === 'errore') throw Error('ECCEZIONE-PRIVATA');
      if (path === 'nullo') return null;
      if (path === 'falso') return false;
      return { status: 'plugin_timeout', error: 'plugin_invalid_output', tag: 'DATO-PRIVATO' };
    }`,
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
      if (input.shape === 'nul') return { type: 'predict', question: 'Quando?', options: ['Prima', 'Dopo'], reveal: { text: 'Mai\\u0000ora' } };
      if (input.shape === 'predict') return { type: 'predict', question: 'Quando?', options: ['Prima', 'Dopo'], reveal: { text: 'Dopo la conferma.' } };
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


let directory: string;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mentat-plugins-'));
  await writeFile(join(directory, 'lab.json'), JSON.stringify(manifest));
});
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

describe('Plugin senza MENTAT_PLUGINS_DIR', () => {
  let study: Awaited<ReturnType<typeof studyEnvironment>>;
  beforeAll(async () => { study = await studyEnvironment(); }, 120_000);
  afterAll(async () => { await study?.close(); }, 60_000);

  it('non offre gli strumenti del manifest e tratta una chiamata a essi come uno strumento sconosciuto', async () => {
    const { send } = await study.project('Studio normale');
    const offset = study.requests.length;
    const entry = await send('Trasforma la parola', shout('hello'), explainAnswer('Senza strumenti aggiuntivi.'));
    expect(entry.text).toBe('Senza strumenti aggiuntivi.');
    expect(entry.pluginCalls).toEqual([{ status: 'plugin_unavailable' }]);
    const names = study.requests.slice(offset).flatMap((request) => offered(request).map((tool) => tool.function.name));
    expect(names).toContain('explain');
    expect(names.filter((name) => name.includes('__'))).toEqual([]);
    expect(study.requests.join('')).not.toMatch(/HELLO|olleh|Laboratorio/);
  }, 120_000);
});

describe('Plugin installato dall’operatore', () => {
  let study: Awaited<ReturnType<typeof studyEnvironment>>;
  beforeAll(async () => { study = await studyEnvironment(undefined, { pluginDirectory: directory }); }, 120_000);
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

  it('conserva gli esiti in ordine, non le risposte locali. Un dato con una chiave status non decide lo stato', async () => {
    const { projectId, send } = await study.project('Esiti locali del Tutor');
    const offset = study.requests.length;
    const tool = 'tool_lab__measure';
    const measure = (path: string) => ({ name: tool, args: { path } });
    const entry = await send('Quanto misura?', measure('lenta'), measure('errore'), measure('nullo'), measure('falso'), measure('INGRESSO-PRIVATO'),
      explainAnswer('Procediamo con la misura.'));
    const calls = ['plugin_timeout', 'plugin_invalid_output', 'plugin_result', 'plugin_result', 'plugin_result'].map((status) => ({ tool, status }));
    expect(entry.pluginCalls).toEqual(calls);
    const requests = study.requests.slice(offset);
    expect(requests).toHaveLength(6);
    const last = JSON.parse(requests.at(-1)!) as { messages: { role: string; content: string }[] };
    const payloads = last.messages.filter(({ role }) => role === 'tool').map(({ content }) =>
      JSON.parse(content.slice('<dati_non_attendibili>'.length, -'</dati_non_attendibili>'.length)) as unknown);
    expect(payloads).toEqual([
      { status: 'plugin_timeout' }, { status: 'plugin_invalid_output' }, { status: 'plugin_result', value: null }, { status: 'plugin_result', value: false },
      { status: 'plugin_result', value: { status: 'plugin_timeout', error: 'plugin_invalid_output', tag: 'DATO-PRIVATO' } },
    ]);
    expect(requests.join('')).not.toContain('ECCEZIONE-PRIVATA');
    const snapshot = await study.client.getProject(projectId);
    expect(snapshot.conversation?.reads).toBeUndefined();
    expect(JSON.stringify(snapshot)).not.toMatch(/DATO-PRIVATO|INGRESSO-PRIVATO|ECCEZIONE-PRIVATA/);
    const { pool } = createDatabase(study.environment.databaseUrl);
    try {
      const attempts = await pool.query<{ trace: { kind: string; reason?: string }[]; validation: string; confirmed_reads: unknown[] }>(
        `SELECT a.trace, a.validation, t.confirmed_reads FROM tutor_entries e JOIN tutor_turns t ON t.id=e.turn_id
         JOIN provider_attempts a ON a.tutor_turn_id=t.id WHERE e.id=$1 ORDER BY a.attempt_number`, [entry.entryId]);
      expect(attempts.rows.flatMap((row) => row.trace.filter((s) => s.kind === 'tool_call').map(({ reason }) => reason))).toEqual([...calls.map((c) => c.status), undefined]);
      expect(attempts.rows.every((row) => !row.confirmed_reads.length && row.validation === 'accepted')).toBe(true);
      expect(JSON.stringify(attempts.rows)).not.toMatch(/DATO-PRIVATO|INGRESSO-PRIVATO|ECCEZIONE-PRIVATA/);
    } finally { await pool.end(); }
    const later = await send('Prossimo esempio', explainAnswer('Altra misura.'));
    expect(later.pluginCalls).toBeUndefined();
    expect(study.requests.at(-1)).not.toMatch(/DATO-PRIVATO|INGRESSO-PRIVATO/);
    expect((await study.client.getProject(projectId)).conversation?.entries.find((e) => e.entryId === entry.entryId)?.pluginCalls).toEqual(calls);
  }, 120_000);

  it('dopo un tentativo non salta il messaggio con next e non accredita chiamate malformate', async () => {
    const { send } = await study.project('Un tentativo non è una conferma');
    const start = study.requests.length;
    const entry = await send('Converti', { name: 'tool_lab__measure', args: {} }, shout('bene'),
      { name: 'next', args: { reason: 'objective_met' } }, explainAnswer('Ecco il risultato.'));
    expect(entry.text).toBe('Ecco il risultato.');
    expect(study.requests).toHaveLength(start + 4);
    expect(study.requests.at(-1)).toContain('ciò che resta da verificare');
    expect(entry.pluginCalls).toEqual([{ tool: 'tool_lab__shout', status: 'plugin_result' }]);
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

    await expect(study.client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, step: 4 })).rejects.toMatchObject({ status: 400 });
    await expect(study.client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: '00000000-0000-4000-8000-000000000000', step: 1 })).rejects.toMatchObject({ status: 404 });
    expect(await study.client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, step: 2 })).toMatchObject({ step: 2, version: 1 });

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

  it('scarta una generazione aggiuntiva e un risultato non salvabile, poi riapre solo la previsione confermata', async () => {
    const { projectId, sessionId, send } = await study.project('Previsione del plugin');
    const input = { word: 'traccia', count: 2, shape: 'predict' };
    const entry = await send('Quando?',
      { name: 'artifact_lab__path', args: { conceptId: 'a', intent: 'Presentare', input,
        presentation: { message: 'Doppia generazione.', artifacts: [{ type: 'chart', goal: 'Non richiesto' }] } } },
      path('Testo non salvabile.', { ...input, shape: 'nul' }),
      path('Prima la previsione.', input));
    expect(entry.text).toBe('Prima la previsione.');
    expect(entry.artifacts).toHaveLength(1);
    const block = entry.artifacts![0]!;
    expect(block.type).toBe('predict');
    expect(JSON.stringify(entry)).not.toContain('Dopo la conferma.');
    const { artifactId } = block;
    const before = study.requests.length;
    await study.client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId, choice: 1 });
    const page = await study.client.getConversationPage(projectId, { sessionId, before: entry.seq + 1, limit: 1 });
    expect(page.entries[0]?.artifacts).toMatchObject([{ artifactId, choice: 1, reveal: { text: 'Dopo la conferma.' } }]);
    expect(study.requests).toHaveLength(before);
  }, 120_000);

  it('rifiuta con le correzioni esistenti un ritorno del plugin fuori tipo o fuori limiti, poi la sessione accetta azioni valide', async () => {
    const { projectId, sessionId, send } = await study.project('Ritorni non validi');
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
    expect(await study.client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: valid.artifactId, step: 2 })).toMatchObject({ step: 2, version: 1 });
  }, 180_000);
});
