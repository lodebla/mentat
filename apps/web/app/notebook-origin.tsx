import type { NotebookLink } from '@mentat/contract';

export function linkOrigin(link: NotebookLink) {
  if (link.clipped) return 'Ritaglio dal Tutor';
  if (link.author === 'learner') return 'Tua domanda';
  if (link.via === 'selection') return 'Immagine indicata da te';
  return link.via ? 'Consultata dal Tutor' : 'Collegamento precedente';
}

export function NoteExcerpt({ link }: { link: NotebookLink }) {
  if (link.via !== 'note') return null;
  if (!link.markId) return <span>Nota modificata o rimossa</span>;
  if (!link.note) return <span>Nota precedente: estratto non registrato</span>;
  return <div className="notebook-note">Nota personale: <q>{link.note}</q></div>;
}
