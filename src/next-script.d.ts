import type { ReactElement } from 'react';

export interface ScreenSquireScriptProps {
  /** Address of the hub. Default: the one `withScreenSquire` started. */
  hubUrl?: string;
  /** Nonce of your Content-Security-Policy. It covers the `<script>` tag only, not what the widget loads. */
  nonce?: string;
}

/** Loads the ScreenSquire widget in development. Renders nothing in production, or when no hub is running. */
export function ScreenSquire(props?: ScreenSquireScriptProps): ReactElement | null;
export default ScreenSquire;
