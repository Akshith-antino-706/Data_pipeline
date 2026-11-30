import type { Metadata } from 'next';
import './globals.css';
import localFont from 'next/font/local';
import { Providers } from './providers';

// Fonts ship with the repo (app/fonts, latin subset, from Google Fonts — OFL licence) instead of
// next/font/google: that one downloads them during `next build`, and Google sometimes answers with
// extension-less font URLs (fonts.gstatic.com/l/font?kit=…) that crash Next 15.5's loader
// ("Cannot read properties of null (reading '1')") — which broke the EC2 Docker build.
const figtree = localFont({
  src: [
    { path: './fonts/Figtree-latin-400.woff2', weight: '400', style: 'normal' },
    { path: './fonts/Figtree-latin-500.woff2', weight: '500', style: 'normal' },
    { path: './fonts/Figtree-latin-600.woff2', weight: '600', style: 'normal' },
    { path: './fonts/Figtree-latin-700.woff2', weight: '700', style: 'normal' },
    { path: './fonts/Figtree-latin-800.woff2', weight: '800', style: 'normal' },
  ],
  variable: '--font-figtree',
  display: 'swap',
  fallback: ['Segoe UI', 'system-ui', '-apple-system', 'sans-serif'],
});

const plexMono = localFont({
  src: [
    { path: './fonts/IBMPlexMono-latin-400.woff2', weight: '400', style: 'normal' },
    { path: './fonts/IBMPlexMono-latin-500.woff2', weight: '500', style: 'normal' },
  ],
  variable: '--font-plex-mono',
  display: 'swap',
  fallback: ['ui-monospace', 'monospace'],
});

export const metadata: Metadata = {
  title: 'Rayna Tours — Omnichannel Platform',
  description: 'Rayna Tours Omnichannel Marketing Platform',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`light ${figtree.variable} ${plexMono.variable}`} suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html: `
              (function () {
                try {
                  var theme = localStorage.getItem('app-theme');
                  if (theme === 'dark') {
                    document.documentElement.classList.remove('light');
                    document.documentElement.classList.add('dark');
                  } else {
                    document.documentElement.classList.add('light');
                    document.documentElement.classList.remove('dark');
                  }
                } catch (e) {}
              })();
            `,
          }}
        />
      </head>
      <body>
        <Providers>
          {children}
        </Providers>
      </body>
    </html>
  );
}
