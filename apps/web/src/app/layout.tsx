import type { Metadata } from 'next';
import { Outfit } from 'next/font/google';
import type { ReactNode } from 'react';
import { SessionProvider } from '@/lib/hooks';
import './globals.css';

// Downloaded once at build time and served from this site; no request to Google at run time.
const sans = Outfit({ subsets: ['latin'], weight: ['400', '500', '600', '700'], variable: '--font-sans', display: 'swap' });

export const metadata: Metadata = { title: 'Fixerity', description: 'Find, book, and manage trusted home pros' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en" className={sans.variable}>
      <body>
        <SessionProvider>{children}</SessionProvider>
      </body>
    </html>
  );
}
