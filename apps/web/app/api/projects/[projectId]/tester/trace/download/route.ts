import { testerTraceResponse } from '../../../../../../../src/lib/tester-trace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** I21: the authorized trace of the session `?sessionId=` alone, as a JSON attachment. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return testerTraceResponse(request, context, 'download');
}
