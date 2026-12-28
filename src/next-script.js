// For server and client bundles alike, so nothing of Node may be imported here. Next.js replaces the exact expressions
// `process.env.NODE_ENV` and `process.env.NEXT_PUBLIC_SCREENSQUIRE_URL` when it builds; do not write them any other way.
import { createElement } from 'react';

export function ScreenSquire({ hubUrl, nonce } = {}) {
  if (process.env.NODE_ENV === 'production') return null;
  const raw = hubUrl ?? process.env.NEXT_PUBLIC_SCREENSQUIRE_URL;
  if (!raw || typeof raw !== 'string') return null;
  const src = `${raw.replace(/\/+$/, '')}/widget.js`;
  return createElement('script', { type: 'module', src, ...(nonce ? { nonce } : {}) });
}

export default ScreenSquire;
