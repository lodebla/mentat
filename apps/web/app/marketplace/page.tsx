import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { authenticatedSession } from '../../src/lib/auth';
import { canProposePath } from '../../src/lib/path-registry';
import { getRuntime } from '../../src/lib/runtime';
import { readTelemetryPreferences } from '../../src/lib/telemetry';
import { MarketplaceClient } from './marketplace-client';

export const dynamic = 'force-dynamic';

export default async function MarketplacePage() {
  const runtime = await getRuntime();
  const request = new Request('http://mentat.local/marketplace', { headers: new Headers(await headers()) });
  const account = await authenticatedSession(runtime, request, { allowPasswordChangeRequired: true });
  if (!account) redirect('/login');
  if (account.passwordChangeRequired) redirect('/account');
  const preferences = await readTelemetryPreferences(runtime, account.accountId, account.isAdmin);
  if (!preferences || preferences.requiresChoice) redirect('/');
  const selfHosted = runtime.auth.deploymentMode === 'self-hosted';
  return <main><MarketplaceClient accountId={account.accountId} canPublish={canProposePath(account, selfHosted)} selfHosted={selfHosted} /></main>;
}
