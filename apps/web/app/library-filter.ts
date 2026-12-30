import type { ArtifactLibraryView, LibraryItem, LibraryTarget } from '@mentat/contract';

const TYPES: Record<string, string> = {
  diagram: 'Diagramma', chart: 'Grafico', interactive_chart: 'Grafico interattivo', interactive: 'Interattivo',
  animation: 'Animazione', steps: 'Passaggi', compare: 'Confronto', predict: 'Previsione', coding: 'Codice',
};
export const typeLabel = (type: string) => TYPES[type] ?? 'Altro';
export function linkableHere(item: LibraryItem, target: LibraryTarget): boolean {
  return target.level === item.level && !item.bindings.some((binding) => binding.targetId === target.id && binding.targetRevision === target.revision);
}

export type LibraryFilters = {
  query: string;
  type: string;
  level: string;
  language: string;
  show: 'all' | 'available' | 'linked' | 'compatible';
};

export const allItems: LibraryFilters = { query: '', type: '', level: '', language: '', show: 'all' };
const fold = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Build once per snapshot. No search terms or project names leave the browser. */
export function libraryIndex(view: ArtifactLibraryView, projectId: string) {
  const types = new Set<string>();
  const languages = new Set<string>();
  const rows = view.entries.map((item) => {
    types.add(item.type);
    languages.add(item.language);
    const text = fold([item.title, item.summary, item.target, item.concept, item.ownerProjectTitle,
      typeLabel(item.type), item.language].join(' '));
    return { item, text };
  });
  function matching({ query, type, level, language, show }: LibraryFilters) {
    const words = fold(query).split(/\s+/).filter(Boolean);
    const matches: LibraryItem[] = [];
    for (const { item, text } of rows) {
      if (type && item.type !== type) continue;
      if (level && String(item.level) !== level) continue;
      if (language && item.language !== language) continue;
      if (show === 'available' && !item.available) continue;
      if (show === 'linked' && !item.bindings.length) continue;
      if (show === 'compatible' && (!item.available || item.ownerProjectId === projectId
        || !view.targets.some((target) => linkableHere(item, target)))) continue;
      if (words.every((word) => text.includes(word))) matches.push(item);
    }
    return matches;
  }
  return { types: [...types], languages: [...languages].sort(), matching };
}
