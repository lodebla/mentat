import { once } from 'node:events';
import { createReadStream, type ReadStream } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { findDataExportDownload } from '@mentat/db';
import { exportDirectory } from '../../../../../../../../packages/instance/src/export-directory';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

/**
 * F22: the archive, streamed from its file, to its owner only. Anyone else (another learner who knows the id, the administrator) gets
 * the same 404 as an id that does not exist; once the link has expired the owner gets 410.
 */
export async function GET(request: Request, context: { params: Promise<{ exportId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { exportId } = await context.params;
  if (!UUID.test(exportId)) return errorResponse('not_found', 'Export not found.', 404);
  const found = await findDataExportDownload(state.database.pool, { accountId: session.accountId, exportId, now: state.clock.now() });
  if (found.kind === 'not_found') return errorResponse('not_found', 'Export not found.', 404);
  if (found.kind === 'expired') return errorResponse('export_expired', 'This export has expired and its file was deleted. Request a new one.', 410);
  let file: ReadStream;
  try {
    file = createReadStream(join(exportDirectory(), found.fileName));
    await once(file, 'open');
  } catch {
    // The sweep erased it between the check and the read: the link has just expired.
    return errorResponse('export_expired', 'This export has expired and its file was deleted. Request a new one.', 410);
  }
  return new Response(Readable.toWeb(file) as ReadableStream<Uint8Array>, {
    headers: {
      'content-type': 'application/zip',
      'content-length': String(found.byteSize),
      'content-disposition': `attachment; filename="mentat-export-${exportId}.zip"`,
      'cache-control': 'no-store',
    },
  });
}
