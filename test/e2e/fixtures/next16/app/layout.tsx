import type { ReactNode } from 'react';
import { ScreenSquire } from 'screensquire/next/script';

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <ScreenSquire />
        <link rel="icon" href="data:," />
      </head>
      <body>{children}</body>
    </html>
  );
}
