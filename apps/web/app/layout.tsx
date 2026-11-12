import type { Metadata } from 'next';
import './styles.css';

export const metadata: Metadata = {
  title: 'Mentat',
  description: 'Ambiente persistente di apprendimento.',
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="it">
      <body>{children}</body>
    </html>
  );
}
