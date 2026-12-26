import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpCore } from './mcp-core.js';
import type { SpotifyClient } from './spotify.js';
import { HistoryStore } from './history/store.js';
import { getDataDir } from './auth/app-paths.js';
import { registerHistoryTools } from './tools/history.js';
import { registerRecommendationTools } from './tools/recommendations.js';
import { registerCoverTools } from './tools/covers.js';
import { readCoverJpeg } from './services/playlist-cover.js';
import { EngineProfileStore } from './recommendation/v3/profile-store.js';

export { SERVER_NAME, SERVER_VERSION } from './mcp-core.js';

export interface IMcpServerOptions {
  /** Tool names to leave unregistered (e.g. features whose scopes were not granted). */
  disabledTools?: string[];
  history?: HistoryStore;
  engineProfile?: EngineProfileStore;
}

/** Builds the MCP server without connecting a transport, so tests can attach one. */
export function createMcpServer(spotify: SpotifyClient, options: IMcpServerOptions = {}): McpServer {
  return createMcpCore(spotify, {
    enabledTools: null,
    disabledTools: options.disabledTools,
    registerHostTools(context) {
      registerCoverTools(context, readCoverJpeg);
      registerHistoryTools(context, options.history ?? new HistoryStore(getDataDir()));
      registerRecommendationTools(context, options.engineProfile ?? new EngineProfileStore());
    },
  });
}
