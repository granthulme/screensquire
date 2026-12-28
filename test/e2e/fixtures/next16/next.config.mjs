import { withScreenSquire } from 'screensquire/next';

// Without these two, `next dev` writes an AGENTS.md here.
export default withScreenSquire({ agentRules: false, experimental: { agentUpgrade: false } });
