import type { ReactElement } from 'react';
import withDefault, { closeNextHub, withScreenSquire, type NextScreenSquireOptions } from '../../src/next.js';
import ScriptDefault, { ScreenSquire, type ScreenSquireScriptProps } from '../../src/next-script.js';

const options: NextScreenSquireOptions = { optIn: true, port: 4800, host: '127.0.0.1', mcp: { mode: 'read-only' } };

const fromObject: (phase: string, ctx: any) => Promise<Record<string, any>> = withScreenSquire({ reactStrictMode: true }, options);
withScreenSquire((phase: string) => ({ distDir: phase }), options);
withScreenSquire(async () => ({}), options);
withDefault();
const closed: Promise<void> = closeNextHub();

const el: ReactElement | null = ScreenSquire({ nonce: 'abc' });
const props: ScreenSquireScriptProps = { hubUrl: 'http://127.0.0.1:4747' };
ScriptDefault(props);

// @ts-expect-error the component does not return `any`
const badReturn: string = ScreenSquire();

// @ts-expect-error invalid port type
withScreenSquire({}, { port: '4747' });

// @ts-expect-error invalid MCP mode
withScreenSquire({}, { mcp: { mode: 'admin' } });

// @ts-expect-error invalid nonce type
ScreenSquire({ nonce: 1 });

void [fromObject, closed, el, badReturn];
