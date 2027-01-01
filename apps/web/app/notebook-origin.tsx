import type { NotebookDocument, NotebookLink } from '@mentat/contract';

export function linkOrigin(link: NotebookLink, format: NotebookDocument['format']) {
  if (link.clipped) return format === 'link' ? 'Link salvato' : 'Ritaglio dal Tutor';
  if (link.explanation) return 'Tua spiegazione';
  if (link.author === 'learner') return 'Tua domanda';
  if (format === 'link') return 'Scheda del link';
  if (link.via === 'selection') return 'Immagine indicata da te';
  return link.via ? 'Consultata dal Tutor' : 'Collegamento precedente';
}

export function NoteExcerpt({ link }: { link: NotebookLink }) {
  if (link.via !== 'note') return null;
  if (!link.markId) return <span>Nota modificata o rimossa</span>;
  if (!link.note) return <span>Nota precedente: estratto non registrato</span>;
  return <div className="notebook-note">Nota personale: <q>{link.note}</q></div>;
}
