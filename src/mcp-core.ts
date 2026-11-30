import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { APP_VERSION } from './version.js';
import type { SpotifyClient } from './spotify.js';
import { registerCurationTools } from './tools/curation.js';
import { registerDiscoveryTools } from './tools/discovery.js';
import { registerLegacyTools, type TPlaylistAddPreflight } from './tools/legacy.js';
import { registerLibraryTools } from './tools/library.js';
import { registerPlaybackTools } from './tools/playback.js';
import { registerPlaylistTools } from './tools/playlists.js';
import { registerPodcastTools } from './tools/podcasts.js';
import type { IToolContext } from './tools/shared.js';

export const SERVER_NAME = 'spotify-custom-mcp';
export const SERVER_VERSION = APP_VERSION;

export interface IMcpCoreOptions {
  /** Exact tool names to expose. Only the local wrapper opts into all tools with null. */
  enabledTools: readonly string[] | null;
  disabledTools?: readonly string[];
  /** Tool names explicitly known by the host to be non-mutating. */
  readOnlyTools?: readonly string[];
  registerHostTools?: (context: IToolContext) => void;
  /** Receives validated arguments with schema defaults. Return a refusal result, or undefined to proceed. */
  guardTool?: (name: string, args: unknown) => CallToolResult | undefined | Promise<CallToolResult | undefined>;
  playlistAddPreflight?: TPlaylistAddPreflight;
}

/** Builds the shared server without importing host tools or connecting a transport. */
export function createMcpCore(spotify: SpotifyClient, options: IMcpCoreOptions): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  const enabled = options.enabledTools === null ? null : new Set(options.enabledTools);
  const disabled = new Set(options.disabledTools);
  const readOnly = new Set(options.readOnlyTools);
  const guardTool = options.guardTool;

  const registerTool: McpServer['registerTool'] = (name, config, handler) => {
    const callback = guardTool
      ? (async (...args: unknown[]) =>
          await guardTool(name, config.inputSchema === undefined ? {} : args[0]) ??
          (handler as (...params: unknown[]) => ReturnType<typeof handler>)(...args)) as typeof handler
      : handler;
    const tool = server.registerTool(name, readOnly.has(name)
      ? { ...config, annotations: { ...config.annotations, readOnlyHint: true, destructiveHint: false } }
      : config, callback);
    /** Keep SDK tools/list support even if the filter removes every tool. */
    if ((enabled && !enabled.has(name)) || disabled.has(name)) {
      tool.remove();
    }
    return tool;
  };

  const context: IToolContext = { registerTool, spotify };
  registerLegacyTools(context, options.playlistAddPreflight);
  registerPlaylistTools(context);
  registerLibraryTools(context);
  registerPlaybackTools(context);
  registerDiscoveryTools(context);
  registerCurationTools(context);
  registerPodcastTools(context);
  options.registerHostTools?.(context);

  return server;
}
