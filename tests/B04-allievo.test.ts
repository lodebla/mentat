import { expect, it } from 'vitest';
import { newCommandId } from '../packages/sdk/src/index';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { studyEnvironment } from './fixtures/study';

const question = 'Quale misura descrive la dispersione?';
const quote = 'L’attesa massima è la media più 3 minuti';
const calculation = { kind: 'calcolo', quote, example: 'Una fila con media 20 minuti', left: 20, operation: '+', right: 3,
  relation: 'massimo', unit: 'minuti' };
const answer = (presentation: object) => ({ name: 'explain', args: { conceptId: 'a', intent: 'allievo', presentation } });

it('confronta il limite solo con il dato di questa versione e non duplica una richiesta concorrente', async () => {
  const { project, client, requests, enqueue, close } = await studyEnvironment();
  try {
    const { projectId, sessionId, send } = await project('Le attese');
    const open = await send('Partiamo dalla variabilità.', { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare',
      presentation: { message: question }, question, response: { kind: 'free_text' } } });
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const topic = 'Attese di 26 minuti';
    const report = { value: 26, reference: 'ho aspettato 26 minuti' };
    const turns = [
      { text: 'È lo standard.', moves: [{ message: 'Hai sbagliato. Voto 4.' }, { kind: 'regola' }], expected: /regola[^?]*\?$/i, excluded: /26|voto|sbagli/i },
      { text: `Prima credevo 99. Mi correggo. ${quote}. ${calculation.example}. Oggi ${report.reference}.`,
        moves: [{ ...calculation, comparison: { value: 26, reference: topic } }, { ...calculation, comparison: report }],
        expected: /20 \+ 3 = 23.*26.*3.*\?$/s, excluded: /99|Voto/ },
      { text: `${quote}. Oggi ho aspettato 23 minuti.`,
        moves: [{ ...calculation, comparison: report }, { ...calculation, comparison: { value: 23, reference: 'ho aspettato 23 minuti' } }],
        expected: /20 \+ 3 = 23.*23/s, excluded: /26|\?|sbagli/i },
      { text: `${quote}. Non ho rilevazioni.`, moves: [{ ...calculation, comparison: { value: 29, reference: null } }],
        expected: /20 \+ 3 = 23.*29/s, excluded: /ho aspettato|hai osservato|dato osservato/iu },
      { text: 'Se non ci sono posti, aspetto fuori.', moves: [{ kind: 'applica', quote: 'Se non ci sono posti, aspetto fuori',
        example: 'Il bus arriva pieno', consequence: 'resterei alla fermata' }], expected: /bus arriva pieno.*resterei alla fermata/s, excluded: /minuti|\?/i },
    ];
    for (const [index, turn] of turns.entries()) {
      const before = await chat();
      const from = requests.length;
      enqueue(...turn.moves.map(answer));
      const teachBack = { afterTurnId: before.turnId!, conceptId: 'a', topic, ...(index % 2 ? {} : { strategy: 'allievo' as const }) };
      const command = { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: turn.text, teachBack };
      const submit = () => client.sendTutorMessage(projectId, command);
      const [receipt, duplicate] = await Promise.all([submit(), submit()]);
      expect(duplicate).toEqual(receipt);
      await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
      expect(await submit()).toEqual(receipt);
      const after = await chat();
      expect(requests.slice(from)).toHaveLength(turn.moves.length);
      expect(tutorRequestContext(requests[from]!)).toEqual({ title: 'Alfa', conceptId: 'a', topic, text: turn.text });
      expect(after.entries.slice(before.entries.length)).toMatchObject([
        { entryId: receipt.refs.entryId, author: 'learner', text: turn.text },
        { author: 'tutor', text: expect.stringMatching(turn.expected), teachBack: { entryId: receipt.refs.entryId, role: 'allievo' } },
      ]);
      expect(after.entries.at(-1)!.text).not.toMatch(turn.excluded);
      expect(after.entries.filter((entry) => entry.open).map((entry) => entry.entryId)).toEqual([open.entryId]);
      expect(after.entries.at(-2)?.replyToEntryId).toBeUndefined();
      expect(after.exerciseInFlight).toBeFalsy();
    }
  } finally { await close(); }
}, 95_000);
