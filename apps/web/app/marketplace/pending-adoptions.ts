import { Value } from '@sinclair/typebox/value';
import { AdoptPathRequestSchema, type AdoptPathRequest } from '@mentat/contract';

/** A retry must reach the server with the very same command, even after the detail was closed.
 * Nothing from the source project is persisted. Keep the new topic only in the current account's tab. */
export function pendingAdoptions(accountId: string) {
  const memory = new Map<string, AdoptPathRequest>();
  const key = (releaseId: string) => `mentat.pending-adoption.${accountId}.${releaseId}`;
  return {
    read(releaseId: string): AdoptPathRequest | null {
      const current = memory.get(releaseId);
      if (current) return current;
      try {
        const stored = sessionStorage.getItem(key(releaseId));
        if (!stored) return null;
        const saved: unknown = JSON.parse(stored);
        return Value.Check(AdoptPathRequestSchema, saved) && saved.releaseId === releaseId ? saved : null;
      } catch { return null; }
    },
    start(request: AdoptPathRequest) {
      memory.set(request.releaseId, request);
      try { sessionStorage.setItem(key(request.releaseId), JSON.stringify(request)); }
      catch { /* Storage is optional: the board keeps the request in memory. */ }
    },
    forget(releaseId: string) {
      memory.delete(releaseId);
      try { sessionStorage.removeItem(key(releaseId)); }
      catch { /* A stale record can only replay the same receipt. */ }
    },
  };
}
