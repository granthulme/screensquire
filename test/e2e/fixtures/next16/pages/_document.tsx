import { Head, Html, Main, NextScript } from 'next/document';
import { ScreenSquire } from 'screensquire/next/script';

export default function Document() {
  return (
    <Html lang="en">
      <Head>
        <ScreenSquire />
        <link rel="icon" href="data:," />
      </Head>
      <body>
        <Main />
        <NextScript />
      </body>
    </Html>
  );
}
