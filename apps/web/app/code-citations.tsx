import type { CodeCitation } from '@mentat/contract';

export function NumberedCode({ content, startLine = 1, lineAnchors = false }: { content: string; startLine?: number; lineAnchors?: boolean }) {
  return <div style={{ maxWidth: '100%', overflowX: 'auto' }}><ol start={startLine} style={{ fontFamily: 'monospace', whiteSpace: 'pre', paddingInlineStart: '4em' }}>
    {content.split('\n').map((line, index) => <li key={startLine + index} id={lineAnchors ? `L${startLine + index}` : undefined}><code>{line}</code></li>)}
  </ol></div>;
}

/** `scope` names what cites (a message, an artifact, a step), so the same file cited twice on a page keeps distinct test ids. */
export function CodeCitations({ citations, projectId, scope }: { citations: readonly CodeCitation[]; projectId: string; scope: string }) {
  if (!citations.length) return null;
  return <section aria-label="Citazioni dalla copia">
    {citations.map((citation, index) => <figure key={`${index}:${citation.path}`} style={{ marginInline: 0, minWidth: 0 }}>
      <figcaption><a href={`/projects/${projectId}/repository?path=${encodeURIComponent(citation.path)}${citation.startLine ? `#L${citation.startLine}` : ''}`} data-testid={`code-citation-${scope}-${index}`} title={citation.source ? 'Apri l’allegato del progetto' : 'Apri nella copia corrente del progetto'}>{citation.path}{citation.startLine !== undefined ? `:${citation.startLine}–${citation.endLine}` : ''}</a>{citation.targetPath && <> → {citation.targetPath}</>}</figcaption>
      {citation.content !== undefined && <NumberedCode content={citation.content} startLine={citation.startLine} />}
    </figure>)}
  </section>;
}
