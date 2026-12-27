import { expect, it } from 'vitest';
import { simplifyTurn } from './simplify';

const source = 'La lettura restituisce il dato aggiornato solo se la replica ha ricevuto la modifica.';
const message = 'Vedi il dato nuovo solo se la replica ha ricevuto la modifica.';
const turn = (text: string) => simplifyTurn({ conceptId: 'a', source: text, request: '↻ più semplice' });

it('riformula senza rispondere alla domanda né dichiarare obiettivi coperti', () => {
  const tutor = turn(source);
  const args = { conceptId: 'a', message };
  expect(tutor.context.limits).toContain('solo se la replica ha ricevuto la modifica');
  const result = tutor.registry.parse('explain', args);
  expect(tutor.deliver(result.args)).toEqual({ conceptId: 'a', intent: 'simplify', presentation: { message } });
  for (const extra of [{ targetIds: ['a1'] }, { previousAnswer: 'correct' }, { question: 'Capito?' }]) {
    expect(tutor.registry.parse('explain', { ...args, ...extra }).args).toBeUndefined();
  }
});

it.each([
  [source, 'Leggi il dato aggiornato.'],
  ['Entri salvo festivi. Hai lo sconto solo se prenoti.', 'Puoi entrare salvo festivi. Hai uno sconto.'],
  ['Nessun farmaco va dato senza ricetta.', 'I farmaci si danno senza ricetta.'],
  ['Il campione si conserva senza luce.', 'Il campione si tiene alla luce.'],
  ['Alcuni metalli sono magnetici.', 'Tutti i metalli sono magnetici.'],
  ['Il test di solito è affidabile.', 'Il test è affidabile.'],
  ['La ventola parte quando la stanza è calda.', 'La ventola gira ogni giorno.'],
  ['Devi fermarti prima del bivio.', 'Puoi fermarti dopo il bivio.'],
  ['Il valore è sotto 5 bar.', 'Il valore è sopra 5 bar.'],
  ['La velocità è 5 m/s.', 'La distanza è 5 m.'],
  ['Il confronto è A != B.', 'Confronta A = B.'],
  ['La pista misura 5 km.', 'La pista è lunga 5 metri.'],
  [source, message.replace('modifica.', 'modifica e il server è acceso.')],
  [source, message.replace('Vedi', 'Non vedi')],
  [source, `\u202e${message}`],
  ['Prendi lo sconto solo se prenoti e paghi.', 'Paghi meno solo se prenoti. E paghi.'],
  ['Se superi 1.500 kg, il prezzo raddoppia.', 'Se superi 1,500 kg, paghi il doppio.'],
  ['Il prezzo può aumentare.', 'Il prezzo aumenta.'],
  ['La soglia è -20%.', 'Il limite è 20%.'],
  ['Il limite è 5 kg.', 'Il limite è 5 kg o 7 kg.'],
  ['La soglia è 50 mg.', 'Il limite è 50 g.'],
  ['Il prezzo è 50. Paghi 50.', 'Devi pagare 50.'],
  ['Il prezzo scende salvo festivi. Hai lo sconto solo se prenoti.', 'Paghi meno solo se prenoti. Entri gratis salvo festivi.'],
  [source, source.toUpperCase() + '!'],
  [source, message.replace('solo ', '')],
  [source, message.replace('la modifica', 'la modificata')],
  [source, message.replace('Vedi', 'Vedi sempre')],
  [source, 'Solo se la replica ha ricevuto la modifica.'],
  ['Il prezzo non comprende il viaggio.', 'Il prezzo comprende il viaggio.'],
  ['La riduzione è del 20%.', 'Risparmi 20 euro.'],
  ['Se superi 1,5 kg, il prezzo raddoppia.', 'Se superi 1,6 kg, paghi il doppio.'],
  ['Puoi accedere salvo festivi. Hai lo sconto solo se prenoti e paghi.', 'Entri salvo festivi. Paghi meno solo se prenoti.'],
  ['L’ingresso è libero.', 'Entri gratis solo se prenoti.'],
  [source, '\0' + message],
])('rifiuta la perdita di una precisazione o una copia di %s → %s', (original, changed) => {
  expect(turn(original).registry.parse('explain', { conceptId: 'a', message: changed }).args).toBeUndefined();
});

it.each([
  ['Se piove, salvo urgenze, la gara è rinviata.', 'Se piove, salvo urgenze, corriamo un altro giorno.'],
  ['La durata è 2 h.', 'Dura 2 ore.'],
  ['La pista misura 5 km.', 'La pista è lunga 5 chilometri.'],
  ['La soglia è 50 milligrammi.', 'Il limite è 50 mg.'],
  ['Il costo cala quando il bus è pieno.', 'Paghi meno quando il bus è pieno.'],
  ['E se piove, la gara è rinviata.', 'Se piove, la gara si terrà un altro giorno.'],
  ['Ti spetta il rimborso salvo l’ultimo giorno.', "Puoi riavere i soldi salvo l'ultimo giorno."],
  ['Se superi 1,5 kg, il prezzo raddoppia.', 'Se superi 1,5 kg, paghi il doppio.'],
  ['La mediana bipartisce la serie ordinata.', 'La mediana è il valore in mezzo ai dati messi in ordine.'],
  ['La tariffa non è ridotta salvo festivi.', 'Non paghi meno salvo festivi.'],
])('ammette una spiegazione diversa anche quando non è più breve: %s', (original, simpler) => {
  const args = { conceptId: 'a', message: simpler };
  expect(turn(original).registry.parse('explain', args).args).toEqual(args);
});

it('indica quale vincolo correggere senza ripetere una risposta scartata', () => {
  const tutor = turn('Il rimborso vale per 5 km salvo festivi.');
  function feedback(text: string) {
    const { call } = tutor.registry.parse('explain', { conceptId: 'a', message: text });
    if (call.kind !== 'pedagogical') throw new Error('Manca la chiamata explain');
    return tutor.correction(call.argumentError);
  }
  expect(feedback('Ti rimborsano per 5 km.')).toContain('passaggi in limits');
  expect(feedback('Ti rimborsano per 50 km salvo festivi.')).toContain('numeri');
  expect(tutor.correction('Testo non attendibile')).not.toContain('Testo non attendibile');
});
