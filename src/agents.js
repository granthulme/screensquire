// How to start each agent as an ACP (Agent Client Protocol) server on stdio.
// Adapter versions are pinned: they run with your credentials, so upgrades should be deliberate.
export const AGENTS = {
  claude: { label: 'Claude Code', command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp@0.119.2'] },
  antigravity: { label: 'Antigravity', command: 'agy', args: ['acp'] },
  codex: { label: 'Codex', command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp@2.17.0'] },
  opencode: { label: 'OpenCode', command: 'opencode', args: ['acp'] },
};
