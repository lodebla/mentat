import type { ConfirmRoadmapPatch, ProjectSnapshot, RequestRoadmapPatch } from '@mentat/contract';

type Roadmap = Pick<NonNullable<ProjectSnapshot['roadmap']>, 'version' | 'status'>;
type Patch = NonNullable<ProjectSnapshot['roadmapPatch']>;

export function patchDecision(roadmap: Roadmap | undefined, patch: Patch | undefined, saved?: ConfirmRoadmapPatch | null) {
  if (!patch) return 'none';
  if (patch.status === 'applied') return 'applied';
  if (roadmap?.status !== 'approved' || patch.baseVersion !== roadmap.version) return 'stale';
  if (patch.status !== 'proposed') return patch.status;
  if (!patch.preview || patch.issues.some((issue) => issue.severity === 'blocking')) return 'blocked';
  if (saved?.workId === patch.workId && saved.expectedPatchVersion === patch.version && saved.expectedRoadmapVersion === patch.baseVersion) return 'retry';
  return 'confirm';
}

export function canRetryRequest(roadmap: Roadmap | undefined, patch: Patch | undefined, saved: RequestRoadmapPatch) {
  if (roadmap?.status !== 'approved' || saved.expectedRoadmapVersion !== roadmap.version) return false;
  if (saved.expectedPatchVersion === patch?.version) return true;
  // The request can be recorded before enqueueing fails. Retrying its commandId restarts that work, not a new proposal.
  return patch?.status === 'pending' && patch.version === (saved.expectedPatchVersion ?? 0) + 1
    && patch.baseVersion === roadmap.version && patch.request === saved.request;
}
