import { publicAuthConfiguration } from '../../../../src/lib/config';
import { jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function GET(): Promise<Response> {
  const runtimeState = await getRuntime();
  return jsonResponse(publicAuthConfiguration(runtimeState.auth));
}
