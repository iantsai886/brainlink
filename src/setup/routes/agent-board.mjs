// Local Setup route for the Agent Status Board (read-only, counts-only for private vaults).
import { buildAgentStatusBoard } from '../../agent-status-board.mjs';

export function createAgentBoardRoutes({ file, env, normalize, loadConfig, localContext }) {
  return {
    'GET /api/agent-board': async () => {
      const cfg = normalize(await loadConfig(file));
      const ctx = localContext(cfg, { ...env, BRAINLINK_AI_PLATFORM: '' });
      return buildAgentStatusBoard({ cfg, env, ctx });
    },
  };
}
