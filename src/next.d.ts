import type { ScreenSquireOptions } from './vite.js';

export interface NextScreenSquireOptions extends ScreenSquireOptions {
  /** Port of the hub. Default: 4747, or a free one if that is taken. A port set here is never replaced by another. */
  port?: number;
  /** Address the hub listens on. Default: 127.0.0.1. */
  host?: string;
}

/** Starts the ScreenSquire hub with `next dev`. `next build` and `next start` get your config unchanged. */
export function withScreenSquire<T extends Record<string, any> | ((phase: string, ctx: any) => any)>(
  nextConfig?: T,
  options?: NextScreenSquireOptions,
): (phase: string, ctx: any) => Promise<Record<string, any>>;

/** Stops the hub that `withScreenSquire` started in this process. */
export function closeNextHub(): Promise<void>;

export default withScreenSquire;
