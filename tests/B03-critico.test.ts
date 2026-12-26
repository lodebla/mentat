import { expect, it } from 'vitest';
import type { SendTutorMessageRequest } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { studyEnvironment } from './fixtures/study';

const move = (kind: string, quote?: string) => ({ name: 'explain', args: {
  conceptId: 'decision', intent: 'critico', presentation: { kind, ...(quote ? { quote } : {}) },
} });

it('separa la scelta dalla storia, restringe una sola volta e non accetta risposte dopo la chiusura', async () => {
  const { project, client, requests, enqueue, close } = await studyEnvironment();
  const hold = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Le attese');
    const previous = 'Il cliente legge solo i minuti di attesa.';
    const question = 'Qual è il tempo medio?';
    const open = await send(previous, { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } });
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const request = (afterTurnId: string, critic: 'choice' | 'answer', text: string) => ({ ...base, commandId: newCommandId(), text,
      teachBack: { afterTurnId, conceptId: 'a', strategy: 'critico' as const, critic } });
    const post = (body: SendTutorMessageRequest) => client.sendTutorMessage(projectId, body);
    async function waitForTurn(turnId: string) {
      await expect.poll(async () => { const c = await chat(); return [c.turnId, c.status]; }, { timeout: 20_000 }).toEqual([turnId, 'idle']);
      return (await chat()).entries.at(-1)!;
    }
    const start = (await chat()).turnId!;
    const choice = 'Uso la deviazione standard.';
    const command = request(start, 'choice', choice);
    const count = requests.length;
    await expect(post(request(start, 'answer', 'Una ragione.'))).rejects.toMatchObject({ status: 409 });
    for (const text of ['Due\nrighe', ' La scelta', 'x'.repeat(201)]) {
      await expect(post(request(start, 'choice', text))).rejects.toMatchObject({ status: 400 });
    }
    for (const extra of [{ topic: previous }, { critic: undefined }, { critic: 'answer', choiceEntryId: open.entryId }, { focus: 'limite' }]) {
      const body = { ...command, commandId: newCommandId(), teachBack: { ...command.teachBack, ...extra } };
      await expect(post(body as SendTutorMessageRequest)).rejects.toBeInstanceOf(TypeError);
    }
    expect(requests).toHaveLength(count);
    const leading = 'Non è perché la deviazione è in minuti?';
    enqueue({ name: 'explain', args: { conceptId: 'decision', intent: 'critico', presentation: { message: leading } } }, move('criterio'));
    const first = await post(command);
    const asked = await waitForTurn(first.refs.turnId!);
    expect(asked.teachBack).toEqual({ role: 'critico', move: 'criterio', entryId: first.refs.entryId, turnId: first.refs.turnId });
    expect(asked.text).toMatch(/^[^?]+\?$/);
    expect(asked.text).not.toContain('minuti');
    expect(requests.slice(count).map(tutorRequestContext)).toEqual(Array(2).fill({ conceptId: 'decision', choice }));
    const vague = 'Lo ha detto Carlo.';
    const defense = request(first.refs.turnId!, 'answer', vague);
    enqueue({ ...move('dato'), hold: hold.promise });
    const [second, copy] = await Promise.all([post(defense), post(defense)]);
    expect(copy).toEqual(second);
    await expect(post({ ...defense, commandId: newCommandId(), text: 'Cambio idea.' })).rejects.toMatchObject({ status: 409 });
    hold.resolve();
    expect((await waitForTurn(second.refs.turnId!)).teachBack).toEqual({ role: 'critico', move: 'dato', entryId: second.refs.entryId, turnId: second.refs.turnId });
    expect(tutorRequestContext(requests.at(-1)!)).toEqual({ conceptId: 'decision', choice, focus: 'criterio', answer: vague });
    await expect(post({ ...defense, commandId: newCommandId() })).rejects.toMatchObject({ status: 409 });
    const fact = 'Leggo i valori in minuti';
    const last = request(second.refs.turnId!, 'answer', `${fact}, non in minuti al quadrato.`);
    const before = requests.length;
    enqueue(move('limite'), move('motivata', 'in metri'), move('motivata', fact));
    const third = await post(last);
    const done = await waitForTurn(third.refs.turnId!);
    expect(done.teachBack).toEqual({ role: 'critico', move: 'motivata', entryId: third.refs.entryId, turnId: third.refs.turnId });
    expect(done.text).toContain(`«${fact}»`);
    expect(done.text).not.toMatch(/[?？]/u);
    expect(requests.slice(before).map(tutorRequestContext)).toEqual(Array(3).fill({ conceptId: 'decision', choice, focus: 'dato', answer: last.text }));
    for (const raw of requests.slice(before)) expect(raw).not.toContain('Carlo');
    for (const raw of requests.slice(count)) {
      expect(raw).not.toContain(previous);
      expect(raw).not.toContain(question);
      expect(raw).not.toContain('Alfa');
    }
    await expect(post(request(third.refs.turnId!, 'answer', 'Non ancora.'))).rejects.toMatchObject({ status: 409 });
    expect(await post(defense)).toEqual(second);
    const { entries } = await chat();
    expect(entries.find((entry) => entry.entryId === open.entryId)?.open).toBe(true);
    expect(entries.filter((entry) => entry.author === 'learner' && entry.teachBack).map((entry) => [entry.text, entry.teachBack, entry.replyToEntryId])).toEqual([
      [choice, { strategy: 'critico' }, undefined],
      [vague, { strategy: 'critico', choiceEntryId: first.refs.entryId }, undefined],
      [last.text, { strategy: 'critico', choiceEntryId: first.refs.entryId }, undefined],
    ]);
    expect(entries.map((entry) => entry.text).join('\n')).not.toContain(leading);
  } finally { hold.resolve(); await close(); }
}, 95_000);

it('ritenta con la stessa domanda, ma un messaggio libero interrompe la difesa e Ferma non genera un altro invito', async () => {
  const { project, client, requests, enqueue, close } = await studyEnvironment();
  const hold = Promise.withResolvers<void>();
  try {
    const { projectId, sessionId, send } = await project('Spostamenti');
    const ordinary = { name: 'explain', args: { conceptId: 'a', intent: 'Viaggio', presentation: { message: 'Riprendiamo lo studio.' } } };
    await send('Partiamo.', ordinary);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const post = async (critic: 'choice' | 'answer', text: string) => client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text,
      teachBack: { afterTurnId: (await chat()).turnId!, conceptId: 'a', strategy: 'critico', critic } });
    const wait = (status: string) => expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe(status);
    const choice = 'Vado in treno invece che in auto.';
    enqueue(move('confronto'));
    await post('choice', choice);
    await wait('idle');
    const answer = 'In auto impiegherei più tempo.';
    enqueue(ordinary, ordinary, ordinary);
    const failed = await post('answer', answer);
    await wait('failed');
    enqueue(move('limite'));
    await client.retryTutor(projectId, { ...base, commandId: newCommandId(), failedTurnId: failed.refs.turnId! });
    await wait('idle');
    expect(tutorRequestContext(requests.at(-1)!)).toEqual({ conceptId: 'decision', choice, focus: 'confronto', answer });
    expect((await chat()).entries.filter((entry) => entry.text === answer)).toHaveLength(1);
    await send('Torniamo alle distanze.', ordinary);
    expect(tutorRequestContext(requests.at(-1)!)).not.toHaveProperty('choice');
    await expect(post('answer', 'Fuori turno.')).rejects.toMatchObject({ status: 409 });
    const n = requests.length;
    enqueue({ ...move('criterio'), hold: hold.promise });
    const stopped = await post('choice', 'Prendo il bus.');
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(n + 1);
    await client.stopTutor(projectId, { ...base, commandId: newCommandId(), turnId: stopped.refs.turnId! });
    hold.resolve();
    await expect(post('answer', 'Dopo lo stop.')).rejects.toMatchObject({ status: 409 });
    await expect(client.retryTutor(projectId, { ...base, commandId: newCommandId(), failedTurnId: stopped.refs.turnId! })).rejects.toMatchObject({ status: 409 });
  } finally { hold.resolve(); await close(); }
}, 95_000);

it.each(['locale', 'scollegato'])('Riprova su una vecchia spiegazione invita a scegliere senza inviarla di nuovo (Tutor %s)', async (provider) => {
  const { project, client, requests, enqueue, environment, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl);
  try {
    const { projectId, sessionId, send } = await project('Le attese');
    const ordinary = { name: 'explain', args: { conceptId: 'a', intent: 'Rispondere', presentation: { message: 'Partiamo dai tempi.' } } };
    await send('Partiamo.', ordinary);
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const text = 'Uso la deviazione standard perché il cliente capisce i minuti.';
    enqueue(ordinary, ordinary, ordinary);
    const { refs } = await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text,
      teachBack: { afterTurnId: (await chat()).turnId!, conceptId: 'a', strategy: 'critico', critic: 'choice' } });
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('failed');
    // B02 stored the entire explanation, with no evidence of an isolated choice.
    await db.pool.query('UPDATE tutor_entries SET critic_move=NULL WHERE id=$1', [refs.entryId]);
    if (provider === 'scollegato') {
      await client.configureModel({ role: 'tutor', provider: 'openai', api: 'openai-responses', accessMode: 'subscription',
        model: 'gpt-6.1-sol', endpointCredentialId: null, apiKeyCredentialId: null, parameters: {} });
      const { disclosureId } = (await client.getProviderDisclosures()).find((d) => d.role === 'tutor')!;
      await client.acknowledgeProviderDisclosure({ role: 'tutor', disclosureId });
    }
    const count = requests.length;
    const retry = { ...base, commandId: newCommandId(), failedTurnId: refs.turnId! };
    const receipt = await client.retryTutor(projectId, retry);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    expect(await client.retryTutor(projectId, retry)).toEqual(receipt);
    const entries = (await chat()).entries;
    expect(entries.filter((entry) => entry.text === text)).toHaveLength(1);
    expect(entries.at(-1)?.teachBack).toEqual({ role: 'critico', move: 'invito', entryId: refs.entryId, turnId: receipt.refs.turnId });
    await expect(client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text: 'Una ragione.',
      teachBack: { afterTurnId: receipt.refs.turnId!, conceptId: 'a', strategy: 'critico', critic: 'answer' } })).rejects.toMatchObject({ status: 409 });
    if (provider === 'scollegato') {
      await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text: 'Uso la deviazione standard.',
        teachBack: { afterTurnId: receipt.refs.turnId!, conceptId: 'a', strategy: 'critico', critic: 'choice' } });
      await expect.poll(chat, { timeout: 20_000 }).toMatchObject({ status: 'failed', unavailability: 'reconnect_required' });
    }
    expect(requests).toHaveLength(count);
  } finally { await db.pool.end(); await close(); }
}, 95_000);
