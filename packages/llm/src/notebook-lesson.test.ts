import { describe, expect, it } from 'vitest';
import { acceptLesson } from './notebook-lesson';

const quotes = [
  'Una replica protegge dai guasti del disco. Propaga però anche le cancellazioni.',
  'Conserva una copia su un supporto scollegato. Verifica che il ripristino sia possibile.',
];
const file = {
  passage: 1, support: 'Propaga però anche le cancellazioni', explanation: 'Il secondo disco ripete anche gli errori. Non conserva la situazione precedente.',
  question: 'Un collega ha cancellato una cartella. Passare al disco gemello basterà? Perché?', check: 'Distingui un errore di chi scrive da un guasto fisico.',
};
const copy = {
  passage: 2, support: 'un supporto scollegato', explanation: 'Tenere una copia separata è solo il primo passo. Occorre anche provare a recuperare i dati.',
  question: 'Hai ritrovato un vecchio nastro in archivio. Cosa dovresti controllare prima di contare su quei dati?', check: 'Distingui la presenza dei file dalla possibilità di usarli.',
};
const call = (steps: unknown[]) => ({ name: 'submit_lesson', arguments: { steps } });

describe('lezione ancorata ai brani scelti', () => {
  it('accetta nuovi casi che riusano il lessico tecnico senza dettare la risposta', () => {
    const step = { ...file, question: 'La replica su disco conserva anche gli errori di battitura? Spiega perché.' };
    expect(acceptLesson([call([step, copy])], quotes)).toEqual({ steps: [step, copy] });
  });
  it.each([
    [copy, file], [file], [file, copy, copy], [file, { ...copy, passage: 1 }],
    [{ ...file, support: copy.support }, copy], [{ ...file, support: 'Una regola inventata' }, copy],
    [{ ...file, support: '             ' }, copy], [{ ...file, check: '               ' }, copy],
    [{ ...file, answer: 'Sì' }, copy], [file, { ...copy, question: file.question.toUpperCase() }],
    [{ ...file, question: 'Ripeti il testo.' }, copy], [{ ...file, explanation: '\ud800 spiegazione malformata' }, copy],
    [{ ...file, question: 'Elenca tutte le cose che hai imparato durante la giornata.' }, copy],
  ].map(steps => ({ steps })))('rifiuta l’intera lezione con riferimento, contenuto o ordine errato ($#)', ({ steps }) => {
    expect(acceptLesson([call(steps)], quotes)).toBeNull();
  });
  it('non pubblica mai la prima fra azioni multiple o una risposta di chat', () => {
    const valid = call([file, copy]);
    expect(acceptLesson([valid, valid], quotes)).toBeNull();
    expect(acceptLesson([{ ...valid, name: 'explain' }], quotes)).toBeNull();
    expect(acceptLesson([], quotes)).toBeNull();
  });
  it.each([
    `${quotes[0]} Perché?`, 'Una REPLICA, protegge dai guasti del disco?', 'Come mai propaga PERO’ anche le cancellazioni?',
    'Come verifichi: conserva una copia su un supporto SCOLLEGATO?', 'E se il secondo disco ripete anche gli errori?',
    'Perché una repli\u200bca protegge dai guasti del disco?',
    'Dai guasti del disco?', 'Quando una replica protegge dai guasti del server remoto?',
  ])('non ripropone parole della spiegazione, una frase o una lunga sequenza di qualunque fonte: %s', question => {
    expect(acceptLesson([call([{ ...file, question }, copy])], quotes)).toBeNull();
  });
  it('intercetta anche una frase breve inclusa in un caso e una citazione senza spazi', () => {
    const ask = (quote: string, question: string) => acceptLesson([call([{ ...file, question }])], [`${file.support}. ${quote}`]);
    expect(ask('Il disco cede.', 'Il disco cede: che cosa accade al cliente?')).toBeNull();
    expect(ask('数据保存在两个不同的硬盘驱动器上。备份被删除了。', 'Che cosa succede se 数据保存在两个不同的硬盘驱动器上?')).toBeNull();
  });
});
