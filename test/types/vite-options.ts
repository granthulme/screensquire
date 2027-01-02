import screensquire, { type CheckOptions, type McpMode, type McpOptions, type McpToolName, type ScreenSquireOptions } from '../../src/vite.js';

const mode: McpMode = 'read-only';
const tool: McpToolName = 'get_page_context';

const validMcp: McpOptions = {
  mode,
  autoAttach: false,
  tools: {
    [tool]: true,
    interact_element: false,
    navigate_page: false,
    scroll_page: false,
    audit_page: true,
    report_problem: false,
    replay_flow: false,
  },
};

const validOptions: ScreenSquireOptions = {
  optIn: false,
  mcp: validMcp,
};

screensquire(validOptions);
screensquire({ mcp: { mode: 'off' } });
screensquire({ mcp: { mode: 'full', tools: { navigate_page: false } } });
screensquire({ mcp: { mode: 'custom', tools: { get_page_context: true, inspect_element: true } } });

// @ts-expect-error invalid MCP mode
const badMode: McpOptions = { mode: 'admin' };

// @ts-expect-error unknown MCP tool name
const badTool: McpOptions = { mode: 'custom', tools: { eval_js: true } };

// @ts-expect-error non-boolean tool value
const badToolVal: McpOptions = { mode: 'custom', tools: { get_page_context: 'yes' } };

// @ts-expect-error non-boolean autoAttach
const badAutoAttach: McpOptions = { autoAttach: 'always' };

const typeCheck: CheckOptions = { command: 'pnpm', args: ['tsc', '--noEmit'], label: 'Types', timeoutMs: 120_000, auto: true, env: { CI: '1' } };
screensquire({ checks: { types: typeCheck, test: { command: 'pnpm' } } });

// @ts-expect-error a check needs a command
const noCommand: CheckOptions = { args: ['test'] };

// @ts-expect-error environment variables are strings
const badEnv: CheckOptions = { command: 'x', env: { CI: 1 } };

void [badMode, badTool, badToolVal, badAutoAttach, noCommand, badEnv];
