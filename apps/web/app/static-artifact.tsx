'use client';

import type { StaticArtifact } from '@mentat/contract';
import { InteractiveChartDisplay } from './interactive-chart';
import { LabDisplay } from './lab-display';
import { ArtifactReport, useArtifactDisplayOutcome } from './artifact-outcome';
import { ArtifactDataSource } from './artifact-data-source';
import { SaveTutorDrawing } from './notebook-context';

/**
 * A diagram or fixed chart is shown as the drawing the worker rendered and checked with the instance limits: the browser draws
 * nothing of its own, so it can neither reject what the server accepted nor accept what the server refused.
 * `projectId` lets an interactive chart save the learner's control values.
 */
export function StaticArtifactDisplay({ artifact, projectId }: { artifact: StaticArtifact; projectId?: string }) {
  const lab = artifact.type === 'interactive' || artifact.type === 'animation';
  const drawing = !lab && artifact.svg && !/<(?:a|image|script|foreignObject)\b|\bon\w+\s*=/i.test(artifact.svg) ? artifact.svg : null;
  useArtifactDisplayOutcome(projectId, artifact.artifactId, artifact.artifactVersion,
    !lab && artifact.type !== 'interactive_chart' && artifact.status === 'ready' ? (drawing ? 'displayed' : 'browser_failure') : undefined);
  if (lab && artifact.status === 'ready') return <LabDisplay artifact={artifact} projectId={projectId} />;
  if (artifact.type === 'interactive_chart' && artifact.status === 'ready' && projectId) {
    return <><InteractiveChartDisplay artifact={artifact} projectId={projectId} /><ArtifactDataSource artifact={artifact} projectId={projectId} /></>;
  }
  if (artifact.status === 'pending') return <p role="status">{artifact.note}</p>;
  if (artifact.status === 'fallback') return <p>{artifact.note}</p>;
  if (artifact.status === 'retired' && (lab || !artifact.svg)) return <p>{artifact.note}</p>;
  if (artifact.status === 'broken' || artifact.status === 'reported' || (artifact.status === 'ready' && !drawing)) {
    return <figure><p role="status">{artifact.status === 'reported' || lab ? artifact.note : 'Il grafico non si è potuto mostrare.'}</p>
      <figcaption>{artifact.semanticSummary}</figcaption></figure>;
  }
  return <figure className="static-artifact" style={{ marginInline: 0, maxWidth: '100%' }} aria-label={artifact.semanticSummary}>
    {drawing ? <div role="img" aria-label={artifact.semanticSummary} style={{ maxWidth: '100%', overflowX: 'auto' }} dangerouslySetInnerHTML={{ __html: drawing }} /> : <p>Il diagramma non può essere mostrato in questo browser.</p>}
    <figcaption><p>{artifact.semanticSummary}</p><small>{artifact.note}</small><ArtifactDataSource artifact={artifact} projectId={projectId} /></figcaption>
    {drawing && <SaveTutorDrawing />}
    {artifact.status === 'ready' && <ArtifactReport projectId={projectId} artifactId={artifact.artifactId} version={artifact.artifactVersion} />}
  </figure>;
}
