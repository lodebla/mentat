/**
 * Rules on a Mermaid source written by the generator, applied before any parsing so the
 * generator gets a precise reason (Tutor spec, «Diagrammi»). Limits measured on the parsed
 * model (nodes, edges, messages, width) belong to the rendering check.
 */

export type DiagramType = 'flowchart' | 'sequence' | 'state' | 'class' | 'er';

export type DiagramSourceIssueCode =
  | 'too_long'
  | 'empty'
  | 'frontmatter'
  | 'directive'
  | 'type_not_allowed'
  | 'click'
  | 'style'
  | 'html'
  | 'image_or_icon'
  | 'formula'
  | 'link'
  | 'class_not_allowed'
  | 'label_too_long';

export interface DiagramSourceIssue {
  readonly code: DiagramSourceIssueCode;
  /** 1-based source line, when the issue belongs to one line. */
  readonly line?: number;
  readonly message: string;
}

export type DiagramSourceCheck =
  | { readonly ok: true; readonly type: DiagramType }
  | { readonly ok: false; readonly issues: readonly DiagramSourceIssue[] };

export interface DiagramSourceLimits {
  readonly maxCharacters: number;
  readonly maxLabelCharacters: number;
}

export const DEFAULT_DIAGRAM_SOURCE_LIMITS: DiagramSourceLimits = { maxCharacters: 5_000, maxLabelCharacters: 80 };

/** The only highlight classes: drawn by Mentat with theme colours. */
export const DIAGRAM_HIGHLIGHT_CLASSES: readonly string[] = ['highlight', 'muted', 'warning'];

const TYPE_KEYWORDS: ReadonlyArray<readonly [RegExp, DiagramType]> = [
  [/^(flowchart|graph)\b/, 'flowchart'],
  [/^sequenceDiagram\b/, 'sequence'],
  [/^stateDiagram(-v2)?\b/, 'state'],
  [/^classDiagram(-v2)?\b/, 'class'],
  [/^erDiagram\b/, 'er'],
];

const QUOTED_OR_BRACKETED_LABEL = /"([^"]*)"|\[([^\][]*)\]|\(([^()]*)\)|\{([^{}]*)\}|\|([^|]*)\|/g;

export function checkDiagramSource(source: string, limits: DiagramSourceLimits = DEFAULT_DIAGRAM_SOURCE_LIMITS): DiagramSourceCheck {
  const issues: DiagramSourceIssue[] = [];
  if (source.length > limits.maxCharacters) {
    issues.push({ code: 'too_long', message: `Il diagramma supera ${limits.maxCharacters} caratteri.` });
  }
  const lines = source.split(/\r?\n/);
  const firstContent = lines.findIndex((line) => line.trim() !== '');
  if (firstContent === -1) return { ok: false, issues: [{ code: 'empty', message: 'Il diagramma è vuoto.' }] };

  let type: DiagramType | undefined;
  if (lines[firstContent]?.trim() === '---') {
    issues.push({ code: 'frontmatter', line: firstContent + 1, message: 'Il frontmatter non è ammesso.' });
  } else {
    const header = (lines[firstContent] ?? '').trim();
    type = TYPE_KEYWORDS.find(([pattern]) => pattern.test(header))?.[1];
    if (!type && !header.startsWith('%%{')) {
      issues.push({ code: 'type_not_allowed', line: firstContent + 1, message: 'Sono ammessi solo flowchart, sequence, state, class ed ER.' });
    }
  }

  lines.forEach((raw, index) => {
    const line = raw.trim();
    const at = index + 1;
    const statements = line.replace(QUOTED_OR_BRACKETED_LABEL, '');
    const add = (code: DiagramSourceIssueCode, message: string) => issues.push({ code, line: at, message });
    if (/%%\s*\{/.test(line)) add('directive', 'Le direttive di configurazione non sono ammesse.');
    if (/(?:^|;)\s*(click|callback)\b/.test(statements) || /(?:^|;)\s*links?\s+\S+\s*:/.test(statements)) add('click', 'Le righe `click` e i link non sono ammessi.');
    if (/(?:^|;)\s*(style|classDef|linkStyle)\b/.test(statements)) add('style', 'Le righe `style`, `classDef` e `linkStyle` non sono ammesse: usa le classi highlight, muted e warning.');
    if (/<\/?[a-zA-Z][^>]*>/.test(line)) add('html', 'I tag HTML nelle etichette non sono ammessi.');
    if (/@\{[^}]*\b(img|icon)\s*:/.test(line) || /<img\b/i.test(line) || /\b(fa[bsrl]?|mdi|logos):[\w-]+/.test(line) || /\bfa-[\w-]+/.test(line)) {
      add('image_or_icon', 'Forme immagine e icone non sono ammesse.');
    }
    if (/\$\$/.test(line)) add('formula', 'Le formule non sono ammesse.');
    if (/\b(?:https?:|ftp:|data:|javascript:|file:)/i.test(line) || /(^|[\s"'(\[])\/\/[\w.-]+\.\w/.test(line)) add('link', 'Indirizzi e link non sono ammessi nel diagramma.');

    const classUses = [...line.matchAll(/:::\s*([\w-]+)/g)].map((match) => match[1] ?? '');
    const classStatement = /^(class|cssClass)\s+("[^"]*"|[\w,\s-]+?)\s+([\w-]+)\s*;?$/.exec(line);
    // In class diagrams `class Name` declares a class; only the styling form has a second word.
    if (classStatement && type !== 'class') classUses.push(classStatement[3] ?? '');
    else if (classStatement && type === 'class' && /^cssClass\b/.test(line)) classUses.push(classStatement[3] ?? '');
    for (const used of classUses) {
      if (!DIAGRAM_HIGHLIGHT_CLASSES.includes(used)) add('class_not_allowed', `La classe «${used}» non esiste: sono disponibili highlight, muted e warning.`);
    }

    for (const match of line.matchAll(QUOTED_OR_BRACKETED_LABEL)) {
      const label = match.slice(1).find((group) => group !== undefined) ?? '';
      if (label.length > limits.maxLabelCharacters) {
        add('label_too_long', `Un'etichetta supera ${limits.maxLabelCharacters} caratteri.`);
        break;
      }
    }
    if (type === 'sequence' || type === 'er' || type === 'state') {
      const text = /:\s*(.+)$/.exec(line)?.[1] ?? '';
      if (text.length > limits.maxLabelCharacters) add('label_too_long', `Un'etichetta supera ${limits.maxLabelCharacters} caratteri.`);
    }
  });

  return issues.length === 0 && type ? { ok: true, type } : { ok: false, issues };
}
