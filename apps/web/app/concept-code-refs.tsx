/** The code the roadmap ties to a concept, each reference a link into the project's repository copy. */
export function ConceptCodeRefs({ codeRefs, projectId }: { codeRefs?: readonly { path: string; startLine?: number; endLine?: number }[]; projectId: string }) {
  if (!codeRefs?.length) return null;
  return <section aria-label="Riferimenti al codice">
    <h4>Riferimenti al codice</h4>
    <ul>{codeRefs.map((reference) => <li key={`${reference.path}:${reference.startLine ?? ''}-${reference.endLine ?? ''}`}>
      <a href={`/projects/${projectId}/repository?path=${encodeURIComponent(reference.path)}${reference.startLine ? `#L${reference.startLine}` : ''}`} data-testid={`concept-code-ref-${reference.path}:${reference.startLine ?? ''}-${reference.endLine ?? ''}`}>{reference.path}{reference.startLine !== undefined ? `:${reference.startLine}–${reference.endLine ?? reference.startLine}` : ''}</a>
    </li>)}</ul>
  </section>;
}
