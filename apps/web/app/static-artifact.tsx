'use client';

import { useMemo } from 'react';
import { render } from 'pele';
import type { StaticArtifact } from '@mentat/contract';

export function StaticArtifactDisplay({ artifact }: { artifact: StaticArtifact }) {
  const drawing = useMemo(() => {
    if (artifact.status !== 'ready') return null;
    try {
      const svg = artifact.type === 'diagram' && artifact.source ? render(artifact.source, { links: false, images: false }).svg : artifact.svg;
      if (!svg || /<(?:a|image|script|foreignObject)\b|\bon\w+\s*=/i.test(svg)) return null;
      return svg;
    } catch { return null; }
  }, [artifact]);
  if (artifact.status === 'pending') return <p role="status">{artifact.note}</p>;
  if (artifact.status === 'fallback') return <p>{artifact.note}</p>;
  return <figure style={{ marginInline: 0, maxWidth: '100%' }} aria-label={artifact.semanticSummary}>
    {drawing ? <div role="img" aria-label={artifact.semanticSummary} style={{ maxWidth: '100%', overflowX: 'auto' }} dangerouslySetInnerHTML={{ __html: drawing }} /> : <p>Il diagramma non può essere mostrato in questo browser.</p>}
    <figcaption><p>{artifact.semanticSummary}</p><small>{artifact.note}</small></figcaption>
  </figure>;
}
