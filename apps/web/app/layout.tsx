import type { Metadata } from 'next';
import './styles.css';
import { AccountNotices } from './account-notices';

// Per-request CSP nonces must also cover Next's inline hydration scripts.
export const dynamic = 'force-dynamic';

export const metadata: Metadata = {
  title: 'Mentat',
  description: 'Ambiente persistente di apprendimento.',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="it">
      <body><AccountNotices />{children}</body>
    </html>
  );
}
