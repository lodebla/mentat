import type { Pool, PoolClient } from 'pg';
import { listLibraryArtifacts } from '@mentat/db';

type Scope = Parameters<typeof listLibraryArtifacts>[1];
type Offers = Awaited<ReturnType<typeof listLibraryArtifacts>>;
const ids = (offers: Offers) => offers.map(({ grantId }) => grantId);
const summaries = (offers: Offers) => offers.map(({ artifact }) => artifact);

/** A fresh agent sees five suggestions. Only a read on this node exposes the rest of the selection. */
export async function turnLibrary(pool: Pool, scope: Scope) {
  let selection = await listLibraryArtifacts(pool, scope);
  let prompt = selection.slice(0, 5);
  let exposed = prompt;
  return {
    get prompt() { return summaries(prompt); },
    get grants() { return ids(exposed); },
    get inUse() { return exposed.length > 0; },
    read() {
      exposed = selection;
      return summaries(selection);
    },
    async restart() {
      // A transport retry discards the old messages. A later link must wait for a new turn.
      if (!selection.length) return;
      selection = await listLibraryArtifacts(pool, scope, ids(selection));
      prompt = selection.slice(0, 5);
      exposed = prompt;
    },
    async current() {
      const live = await listLibraryArtifacts(pool, scope, ids(exposed));
      return live.length === exposed.length && live.every(({ grantId, artifact }, i) =>
        grantId === exposed[i]!.grantId && artifact.objective === exposed[i]!.artifact.objective);
    },
  };
}

/** Lock the destination and all possible origins in the order used by erasure. Recheck after the wait. */
export async function lockTurnLibrary(client: PoolClient, scope: Scope, grants: readonly string[] | undefined) {
  if (!grants) return false;
  if (!grants.length) return true;
  await client.query(`SELECT id FROM projects WHERE account_id=$1 AND (id=$2 OR id IN (
    SELECT l.source_project_id FROM artifact_library_bindings b JOIN artifact_library l ON l.id=b.library_id
    WHERE b.project_id=$2 AND b.grant_id=ANY($3::uuid[]))) ORDER BY id FOR NO KEY UPDATE`, [scope.accountId, scope.projectId, grants]);
  return (await listLibraryArtifacts(client, scope, grants)).length === grants.length;
}
