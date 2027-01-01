import type { Metadata, Viewport } from 'next';
import localFont from 'next/font/local';
import { cookies, headers } from 'next/headers';
import './styles.css';
import './styles/workspace.css';
import './styles/study.css';
import './styles/panels.css';
import './styles/settings.css';
import './styles/admin.css';
import './styles/notebook-map.css';
import './styles/notebook-reader.css';
import './styles/notebook.css';
import './styles/web-search.css';
import './styles/lab-display.css';
import './styles/code-editor.css';
import './styles/study-coach.css';
import './styles/artifact-library.css';
import { AccountBoundary } from './account-boundary';
import { AccountNotices } from './account-notices';
import { AppShell, type ShellAccount, type ShellProject } from './app-shell';
import type { ThemeChoice } from './theme-switch';
import { THEME_COOKIE } from './theme';
import { Icon } from './icons';
import { readAccountTimeZone } from '@mentat/db';
import { authenticatedSession } from '../src/lib/auth';
import { listProjectSummaries } from '../src/lib/projects';
import { getRuntime } from '../src/lib/runtime';

// Mona Sans (SIL OFL 1.1, fonts/OFL-mona-sans.txt), self-hosted: the LAN instance never reaches a font host.
const mona = localFont({
  src: [
    { path: './fonts/mona-sans-latin-wght-normal.woff2', style: 'normal', weight: '200 900' },
    { path: './fonts/mona-sans-latin-wght-italic.woff2', style: 'italic', weight: '200 900' },
  ],
  variable: '--font-mona',
  display: 'swap',
  fallback: ['Segoe UI', 'system-ui', 'sans-serif'],
});

// Per-request CSP nonces must also cover Next's inline hydration scripts.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Mentat',
  description: 'Ambiente persistente di apprendimento.',
};

// DOCK: on Android Chrome the keyboard shrinks the layout viewport instead of covering it, so what sticks to the bottom of the screen
// (the composer, the answer of an exercise) stays above the keyboard.
export const viewport: Viewport = { width: 'device-width', initialScale: 1, interactiveWidget: 'resizes-content' };

async function shellState(): Promise<{ account: ShellAccount; projects: ShellProject[] } | null> {
  try {
    const runtime = await getRuntime();
    const session = await authenticatedSession(runtime, new Request('http://mentat.local/', { headers: new Headers(await headers()) }));
    if (!session) return null;
    const projects = await listProjectSummaries(runtime.database, session.accountId);
    return {
      account: { email: session.email, isAdmin: session.isAdmin, isTestAccount: session.isTestAccount, timeZone: await readAccountTimeZone(runtime.database.pool, session.accountId) },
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
    <html lang="it" data-theme={theme === 'system' ? undefined : theme} className={mona.variable}>
      <body data-lab-origin={process.env.MENTAT_LAB_ORIGIN || undefined}>
        <AccountBoundary>
          <AccountNotices />
          {shell
            ? <AppShell account={shell.account} projects={shell.projects} theme={theme}>{children}</AppShell>
            : <div className="auth-shell"><p className="auth-wordmark"><Icon name="mark" size={20} />Mentat</p>{children}</div>}
        </AccountBoundary>
      </body>
    </html>
  );
}
