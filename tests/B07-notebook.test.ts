import { expect, it } from 'vitest';
import type { NotebookPassage } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { studyEnvironment } from './fixtures/study';

const quote = 'La sala è riservata ai soci del circolo.';
const question = 'Quando serve la tessera?';
const text = 'Per entrare mi iscrivo.';

it('lega la spiegazione alla seconda occorrenza senza passare il brano al modello o consumare la domanda', async () => {
  const { project, client, requests, environment, enqueue, close } = await studyEnvironment();
  const db = createDatabase(environment.databaseUrl).pool;
  try {
    const { projectId, sessionId, send } = await project('Accesso');
    const first = await send('Partiamo', { name: 'ask', args: { conceptId: 'a', question, intent: 'Ragionare', presentation: { message: question }, response: { kind: 'free_text' } } });
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const before = await chat();
    const image = '![Sala](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)';
    const markdown = `${image}\n\n${quote}\n\n𝞴 Sala B. ${quote}`;
    const { refs } = await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'save', expectedVersion: 0, markdown } });
    const doc = await client.getNotebookDocument(projectId, refs.sourceId!);
    const start = doc.text.lastIndexOf(quote);
    const reference = { sourceId: doc.sourceId, version: doc.version, start, end: start + quote.length };
    const anchor = { conceptId: 'a', afterTurnId: before.turnId! };
    const teachBack = { ...anchor, strategy: 'spiega' as const, reference };
    const command = { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text, teachBack };
    const other = await project('Altra sala');
    const foreign = await client.updateNotebook(other.projectId, { commandId: newCommandId(), change: { action: 'save', expectedVersion: 0, markdown } });
    const foreignDoc = await client.getNotebookDocument(other.projectId, foreign.refs.sourceId!);
    const count = requests.length;
    const invalid = (part: Partial<NotebookPassage>) => client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(),
      teachBack: { ...teachBack, reference: { ...reference, ...part } } });
    for (const part of [
      { sourceId: foreignDoc.sourceId, version: foreignDoc.version }, { version: doc.version + 1 }, { start: reference.end },
      { end: doc.text.length + 1 }, { start: doc.text.indexOf('𝞴') + 1 }, { start: 0, end: 1 }, { start: 1, end: 2 },
    ]) {
      await expect(invalid(part)).rejects.toMatchObject({ status: 409, details: { conflictType: 'notebook_passage_unavailable' } });
    }
    await expect(client.sendTutorMessage(projectId, { ...command, passage: reference })).rejects.toMatchObject({ status: 400 });
    const withCritic = { ...command, teachBack: { ...anchor, strategy: 'critico' as const, critic: 'choice' as const, reference } };
    await expect(client.sendTutorMessage(projectId, withCritic)).rejects.toBeInstanceOf(TypeError);
    const forged = { ...command, teachBack: { ...teachBack, reference: { ...reference, quote: 'Citazione alterata' } } };
    await expect(client.sendTutorMessage(projectId, forged)).rejects.toBeInstanceOf(TypeError);
    await expect(client.sendTutorMessage(projectId, { ...command, teachBack: undefined, passage: reference })).rejects.toMatchObject({ status: 400 });
    expect((await client.getNotebook(projectId)).links).toEqual([]);
    expect((await chat()).entries).toEqual(before.entries);
    expect(requests).toHaveLength(count);

    enqueue({ name: 'explain', args: { conceptId: 'a', intent: 'spiega', presentation: { kind: 'mancante', message: 'A quale condizione puoi entrare?' } } });
    const submit = () => client.sendTutorMessage(projectId, command);
    const [receipt, replay] = await Promise.all([submit(), submit()]);
    expect(replay).toEqual(receipt);
    await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
    expect(requests).toHaveLength(count + 1);
    expect(tutorRequestContext(requests[count]!)).toEqual({ conceptId: 'a', title: 'Alfa', text });
    expect(requests[count]).not.toContain('soci del circolo');
    expect(requests[count]).not.toContain(reference.sourceId);
    const after = await chat();
    expect(after.entries.slice(before.entries.length)).toMatchObject([
      { author: 'learner', text, teachBack: { strategy: 'spiega' } },
      { author: 'tutor', teachBack: { entryId: receipt.refs.entryId, role: 'spiega' } },
    ]);
    expect(after.entries.filter((entry) => entry.open).map((entry) => entry.entryId)).toEqual([first.entryId]);
    expect((await client.getNotebook(projectId)).links).toMatchObject([{ ...reference, quote, entryId: receipt.refs.entryId, message: text, explanation: true }]);
    expect((await db.query('SELECT from_notebook, reply_to_entry_id FROM tutor_entries WHERE id=$1', [receipt.refs.entryId])).rows)
      .toEqual([{ from_notebook: false, reply_to_entry_id: null }]);
    expect((await db.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    const firstStart = doc.text.indexOf(quote);
    await expect(client.sendTutorMessage(projectId, { ...command, teachBack: { ...teachBack,
      reference: { ...reference, start: firstStart, end: firstStart + quote.length } } })).rejects.toMatchObject({ code: 'command_id_reused' });

    await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'save', expectedVersion: doc.version, markdown: 'Solo su invito.' } });
    await expect(submit()).resolves.toEqual(receipt);
    await expect(client.sendTutorMessage(projectId, { ...command, commandId: newCommandId(), teachBack: { ...teachBack, afterTurnId: after.turnId! } }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'notebook_passage_unavailable' } });
    expect((await client.getNotebook(projectId)).links).toMatchObject([{ ...reference, quote, entryId: receipt.refs.entryId }]);
    const latest = await client.getNotebookDocument(projectId, doc.sourceId);
    await client.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'remove', sourceId: doc.sourceId, version: latest.version } });
    expect((await client.getNotebook(projectId)).links).toEqual([]);
    expect((await chat()).entries).toEqual(after.entries);
    expect(requests).toHaveLength(count + 1);
  } finally { await db.end(); await close(); }
}, 95_000);
