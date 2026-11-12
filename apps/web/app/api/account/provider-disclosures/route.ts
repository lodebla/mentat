import { Value } from '@sinclair/typebox/value';
import {
  AcknowledgeProviderDisclosureRequestSchema,
  ProviderDisclosureListSchema,
} from '@mentat/contract';
import { acknowledgeProviderDisclosure, listProviderDisclosures } from '@mentat/db';
import { credentialRouteContext } from '../../../../src/lib/credentials';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'account');
  if (context instanceof Response) return context;
  const disclosures = await listProviderDisclosures(context.runtime.database.pool, context.session.accountId);
  return Value.Check(ProviderDisclosureListSchema, disclosures)
    ? jsonResponse(disclosures)
    : errorResponse('provider_disclosure_invalid', 'Provider information is temporarily unavailable.', 503);
}

export async function PUT(request: Request): Promise<Response> {
  const context = await credentialRouteContext(request, 'account');
  if (context instanceof Response) return context;
  const input: unknown = await readJson(request);
  if (!Value.Check(AcknowledgeProviderDisclosureRequestSchema, input)) {
    return errorResponse('invalid_request', 'Choose the current provider information to acknowledge.', 400);
  }
  const outcome = await acknowledgeProviderDisclosure(
    context.runtime.database.pool,
    context.session.accountId,
    input.role,
    input.disclosureId,
    context.runtime.clock.now(),
  );
  if (outcome === 'missing') return errorResponse('provider_disclosure_missing', 'No active provider configuration exists for that role.', 404);
  if (outcome === 'stale') return errorResponse('provider_disclosure_stale', 'Provider information changed. Review the latest information before acknowledging it.', 409);
  return jsonResponse({ message: 'Informativa del provider presa visione. Questa scelta non modifica il consenso alla telemetria.' });
}
