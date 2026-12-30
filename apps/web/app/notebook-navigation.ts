import type { NotebookLink } from '@mentat/contract';

export function citationPath(link: NotebookLink, mode?: 'leggi' | 'attiva') {
  return mode ? `r/${link.linkId}/${mode}` : `r/${link.linkId}`;
}

/** Only the link id identifies both ends. «Leggi» and «Torna alla chat attiva» keep the source end alone. */
export function notebookAddress(path: string, links: readonly NotebookLink[] | undefined) {
  const [section, key, from, to] = path.split('/');
  const passage = section === 'r' && to === undefined && (from === undefined || from === 'leggi' || from === 'attiva')
    ? links?.find((link) => link.linkId === key) : undefined;
  return { section, key, from, to, passage, message: from === undefined ? passage : undefined, reading: !!passage && from === 'leggi' };
}
