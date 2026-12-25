import { expect, it } from 'vitest';
import { newCommandId } from '../packages/sdk/src/index';
import { tutorRequestContext } from '../packages/testing/src/tutor-requests';
import { studyEnvironment } from './fixtures/study';

const topic = 'Due sconti successivi del 20% e del 10% su 100 euro';
const formula = '100*0,8*0,9=72';
const question = 'Come scriveresti il prezzo come frazione del prezzo iniziale?';
const response = (presentation: object) => ({ name: 'explain', args: { conceptId: 'a', intent: 'spiega', presentation } });

it('separa il risultato dal nesso e accetta solo un riscontro sul testo completo di questo invio', async () => {
  const { project, client, requests, enqueue, close } = await studyEnvironment();
  try {
    const { projectId, sessionId, send } = await project('Controllo di una fattura');
    const first = await send('Ho un dubbio sulla frazione.', { name: 'ask', args: { conceptId: 'a', intent: 'Confrontare',
      presentation: { message: question }, question, response: { kind: 'free_text' } } });
    const chat = async () => (await client.getProject(projectId)).conversation!;
    const base = { sessionId, expectedActivationVersion: 1 };
    const lastLine = `Mi correggo. Credo che basti ${formula}`;
    const turns = [
      {
        text: 'Il prezzo è 𝑥 = 100*0,8*0,9=72.',
        attempts: [{ kind: 'solido', quote: '\ud835', message: 'Frammento incompleto.' },
          { kind: 'solido', quote: '𝑥', message: 'Prezzo\0non memorizzabile.' },
          { kind: 'solido', quote: '𝑥 = 100*0,8*0,9=72.', message: 'Entrambi gli sconti agiscono sul prezzo rimasto.' }],
        expected: 'Il passaggio torna: «𝑥 = 100*0,8*0,9=72.»\n\nEntrambi gli sconti agiscono sul prezzo rimasto.',
      },
      {
        text: 'Sono 72 euro. Il primo sconto vale 20 euro.',
        attempts: [{ message: 'Ripeti meglio.' }, { kind: 'mancante', message: 'Su quale importo applichi il 10%?' }],
        expected: 'Manca un passaggio.\n\nSu quale importo applichi il 10%?',
      },
      {
        text: 'Sono 72 euro. Per il secondo sconto considero il primo.',
        attempts: [{ kind: 'vago', quote: 'il primo', message: 'Come? Perché?' },
          { kind: 'vago', quote: 'considero il primo', message: 'Che importo usi come base del secondo sconto?' }],
        expected: 'Da chiarire: «considero il primo».\n\nChe importo usi come base del secondo sconto?',
      },
      {
        text: 'Sono 72 euro. Il 10% si calcola sul prezzo iniziale.',
        attempts: [{ kind: 'falso', quote: 'considero il primo', message: 'Questa era un’altra versione.' },
          { kind: 'falso', quote: 'sul prezzo iniziale', message: 'Il secondo sconto si calcola sugli 80 euro rimasti.' }],
        expected: 'Da correggere: «sul prezzo iniziale».\n\nIl secondo sconto si calcola sugli 80 euro rimasti.',
      },
      {
        text: 'Direi 70 euro.\n'.padEnd(10_000 - lastLine.length) + lastLine,
        attempts: [{ kind: 'solido', quote: formula, message: 'Puoi riscriverlo a parole?' },
          { kind: 'solido', quote: topic, message: 'Il titolo non è la spiegazione.' },
          { kind: 'solido', quote: formula, message: 'Il secondo fattore si applica al prezzo già scontato.' }],
        expected: `Il passaggio torna: «${formula}».\n\nIl secondo fattore si applica al prezzo già scontato.`,
      },
    ];
    for (const [index, turn] of turns.entries()) {
      const { turnId, entries } = await chat();
      const from = requests.length;
      enqueue(...turn.attempts.map(response));
      const teachBack = { afterTurnId: turnId!, conceptId: 'a', topic, ...(index % 2 ? { strategy: 'spiega' as const } : {}) };
      const receipt = await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text: turn.text, teachBack });
      await expect.poll(async () => (await chat()).status, { timeout: 20_000 }).toBe('idle');
      const after = await chat();
      expect(requests.slice(from)).toHaveLength(turn.attempts.length);
      expect(tutorRequestContext(requests[from]!)).toEqual({ title: 'Alfa', conceptId: 'a', topic, text: turn.text });
      expect(after.entries.slice(entries.length)).toMatchObject([
        { author: 'learner', text: turn.text },
        { author: 'tutor', text: turn.expected, teachBack: { entryId: receipt.refs.entryId, role: 'spiega' } },
      ]);
      expect(after.entries.filter((entry) => entry.open).map((entry) => entry.entryId)).toEqual([first.entryId]);
      expect(after.entries.at(-2)?.replyToEntryId).toBeUndefined();
      expect(after.exerciseInFlight).toBeFalsy();
    }
  } finally { await close(); }
}, 95_000);
