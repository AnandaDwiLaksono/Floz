import './globals.css';
import React from 'react';
import localFont from 'next/font/local';
import { AuthProvider } from '../lib/auth-context';
import { Shell } from '../components/shell';
import { ThemeProvider } from '../components/ui/theme-provider';

// Google Fonts v2.071 (OFL), vendored to keep builds independent of the CDN.
const plusJakartaSans = localFont({
  src: './fonts/plus-jakarta-sans.woff2',
  weight: '400 700',
  adjustFontFallback: 'Arial',
  variable: '--font-plus-jakarta-sans',
  display: 'swap',
});

export const metadata = {
  title: 'Floz — Work Management OS',
  description: 'Simple Business Operating System / Work Management Platform',
  icons: {
    icon: [{ url: '/brand/favicon.svg', type: 'image/svg+xml' }, { url: '/brand/favicon.ico' }],
  },
};

const themeBootstrap = `(() => { let stored; try { stored = localStorage.getItem('floz-theme'); } catch {} const theme = stored === 'dark' ? 'dark' : 'light'; document.documentElement.dataset.theme = theme; document.documentElement.style.colorScheme = theme; })()`;

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="id" suppressHydrationWarning>
      <head><script dangerouslySetInnerHTML={{ __html: themeBootstrap }} /></head>
      <body className={plusJakartaSans.variable}>
        <ThemeProvider>
          <AuthProvider>
            <Shell>{children}</Shell>
          </AuthProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
