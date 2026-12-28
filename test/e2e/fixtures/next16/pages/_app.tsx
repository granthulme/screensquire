import type { AppProps } from 'next/app';
import ScreenSquire from 'screensquire/next/script';

// An app needs it here or in _document, not in both. This one tests both places.
export default function App({ Component, pageProps }: AppProps) {
  return (
    <>
      <ScreenSquire />
      <Component {...pageProps} />
    </>
  );
}
