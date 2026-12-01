import type { Metadata } from 'next';
import { cookies, headers } from 'next/headers';
import './styles.css';
import { AccountNotices } from './account-notices';
import { AppShell, type ShellAccount, type ShellProject } from './app-shell';
import { THEME_COOKIE, type ThemeChoice } from './theme-switch';
import { Icon } from './icons';
import { authenticatedSession } from '../src/lib/auth';
import { listProjectSummaries } from '../src/lib/projects';
import { getRuntime } from '../src/lib/runtime';

// Per-request CSP nonces must also cover Next's inline hydration scripts.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Mentat',
  description: 'Ambiente persistente di apprendimento.',
};

async function shellState(): Promise<{ account: ShellAccount; projects: ShellProject[] } | null> {
  try {
    const runtime = await getRuntime();
    const session = await authenticatedSession(runtime, new Request('http://mentat.local/', { headers: new Headers(await headers()) }));
    if (!session) return null;
    const projects = await listProjectSummaries(runtime.database, session.accountId);
    return {
      account: { email: session.email, isAdmin: session.isAdmin, isTestAccount: session.isTestAccount },
      projects: projects.map(({ projectId, topic, status }) => ({ projectId, topic, status })),
    };
  } catch {
    // Without a reachable runtime the pages explain the problem themselves; the shell just stays out of the way.
    return null;
  }
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const stored = (await cookies()).get(THEME_COOKIE)?.value;
  const theme: ThemeChoice = stored === 'light' || stored === 'dark' ? stored : 'system';
  const shell = await shellState();
  return (
    <html lang="it" data-theme={theme === 'system' ? undefined : theme}>
      <body>
        <AccountNotices />
        {shell
          ? <AppShell account={shell.account} projects={shell.projects} theme={theme}>{children}</AppShell>
          : <div className="auth-shell"><p className="auth-wordmark"><Icon name="mark" />Mentat</p>{children}</div>}
      </body>
    </html>
  );
}
