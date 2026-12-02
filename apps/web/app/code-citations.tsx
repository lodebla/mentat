import type { CodeCitation } from '@mentat/contract';
import { ScrollRegion } from './scroll-region';

/**
 * Numbered lines in a box that scrolls on its own, never the page. `region` (the file viewer) names the box and, while lines overflow
 * it, puts it in the tab order, so a keyboard user scrolls long lines with the arrows and a screen reader announces which file it is.
 */
export function NumberedCode({ content, startLine = 1, lineAnchors = false, region }: { content: string; startLine?: number; lineAnchors?: boolean; region?: { label: string; testId: string } }) {
  const lines = <ol className="numbered-code" start={startLine} style={{ fontFamily: 'monospace', whiteSpace: 'pre', paddingInlineStart: '4em' }}>
    {content.split('\n').map((line, index) => <li key={startLine + index} id={lineAnchors ? `L${startLine + index}` : undefined}><code>{line}</code></li>)}
  </ol>;
  return region ? <ScrollRegion label={region.label} testId={region.testId}>{lines}</ScrollRegion> : <div style={{ maxWidth: '100%', overflowX: 'auto' }}>{lines}</div>;
}

/** `scope` names what cites (a message, an artifact, a step), so the same file cited twice on a page keeps distinct test ids. */
export function CodeCitations({ citations, projectId, scope }: { citations: readonly CodeCitation[]; projectId: string; scope: string }) {
  if (!citations.length) return null;
  return <section className="code-citations" aria-label="Citazioni dalla copia">
    {citations.map((citation, index) => <figure key={`${index}:${citation.path}`} style={{ marginInline: 0, minWidth: 0 }}>
      <figcaption><a href={`/projects/${projectId}/repository?path=${encodeURIComponent(citation.path)}${citation.startLine ? `#L${citation.startLine}` : ''}`} data-testid={`code-citation-${scope}-${index}`} title={citation.source ? 'Apri l’allegato del progetto' : 'Apri nella copia corrente del progetto'}>{citation.path}{citation.startLine !== undefined ? `:${citation.startLine}–${citation.endLine}` : ''}</a>{citation.targetPath && <> → {citation.targetPath}</>}</figcaption>
      {citation.content !== undefined && <NumberedCode content={citation.content} startLine={citation.startLine} />}
    </figure>)}
  </section>;
}
