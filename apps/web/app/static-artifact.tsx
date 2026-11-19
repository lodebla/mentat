'use client';

import { useEffect, useMemo, useState } from 'react';
import { render } from 'pele';
import type { StaticArtifact } from '@mentat/contract';
import { InteractiveChartDisplay } from './interactive-chart';

/** `projectId` lets an interactive chart save the learner's control values. */
export function StaticArtifactDisplay({ artifact, projectId }: { artifact: StaticArtifact; projectId?: string }) {
  const [chartSvg, setChartSvg] = useState<string | null>(null);
  useEffect(() => {
    if (artifact.type !== 'chart' || artifact.status !== 'ready' || !artifact.source) return;
    let active = true;
    void import('../../../packages/artifacts/src/chart-runtime').then(async ({ validateFixedChart }) => {
      const result = await validateFixedChart(JSON.parse(artifact.source!));
      if (active) setChartSvg(result.svg);
    }).catch(() => { if (active) setChartSvg(null); });
    return () => { active = false; };
  }, [artifact]);
  const drawing = useMemo(() => {
    if (artifact.status !== 'ready') return null;
    try {
      const svg = artifact.type === 'diagram' && artifact.source ? render(artifact.source, { links: false, images: false, maxWidth: 360, limit: 5000, maxEdges: 60 }).svg : chartSvg;
      if (!svg || /<(?:a|image|script|foreignObject)\b|\bon\w+\s*=/i.test(svg)) return null;
      return svg;
    } catch { return null; }
  }, [artifact, chartSvg]);
  if (artifact.type === 'interactive_chart' && artifact.status === 'ready' && projectId) return <InteractiveChartDisplay artifact={artifact} projectId={projectId} />;
  if (artifact.status === 'pending') return <p role="status">{artifact.note}</p>;
  if (artifact.status === 'fallback') return <p>{artifact.note}</p>;
  return <figure className="static-artifact" style={{ marginInline: 0, maxWidth: '100%' }} aria-label={artifact.semanticSummary}>
    {drawing ? <div role="img" aria-label={artifact.semanticSummary} style={{ maxWidth: '100%', overflowX: 'auto' }} dangerouslySetInnerHTML={{ __html: drawing }} /> : <p>Il diagramma non può essere mostrato in questo browser.</p>}
    <figcaption><p>{artifact.semanticSummary}</p><small>{artifact.note}</small></figcaption>
  </figure>;
}
