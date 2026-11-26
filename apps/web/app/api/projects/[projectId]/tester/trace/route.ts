import { testerTraceResponse } from '../../../../../../src/lib/tester-trace';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** I21: the Tutor's turn trace of `?sessionId=`, for the owner with the tester view enabled and on. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return testerTraceResponse(request, context, 'view');
}
