import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMcpCore, type IMcpCoreOptions } from '../../src/mcp-core.js';
import { FakeSpotify, makeClient, McpTestSession, pagedRoute } from '../helpers/fake-spotify.js';

let session: McpTestSession | undefined;

afterEach(async () => {
  await session?.close();
  session = undefined;
});

async function startCore(fake: FakeSpotify, options: IMcpCoreOptions): Promise<McpTestSession> {
  const server = createMcpCore(makeClient(fake), options);
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return new McpTestSession(client, server);
}

describe('shared MCP core', () => {
  it('only exposes exact allowlisted shared tools, not host tools or other tools', async () => {
    const fake = new FakeSpotify().on('GET', '/search', { tracks: { items: [] } });
    const enabledTools = ['search_tracks', 'search_*', 'set_playlist_cover', 'get_history_status'] as const;
    session = await startCore(fake, { enabledTools });

    expect(await session.toolNames()).toEqual(['search_tracks']);
    expect(await session.call('get_playlist_items', { playlistId: 'pl1' })).toMatchObject({
      isError: true,
      text: expect.stringMatching(/not found/i),
    });
    expect(fake.requests).toHaveLength(0);
    expect(await session.call('search_tracks', { query: 'example' })).toMatchObject({ isError: false, json: [] });
  });

  it('exposes nothing for an empty allowlist', async () => {
    session = await startCore(new FakeSpotify(), { enabledTools: [] });
    expect(await session.toolNames()).toEqual([]);
  });

  it('guards validated and defaulted input before calling the tool handler', async () => {
    const fake = new FakeSpotify().on('GET', '/playlists/pl1/items', pagedRoute([]));
    const guardTool = vi.fn<NonNullable<IMcpCoreOptions['guardTool']>>((name, args) => {
      if (name === 'get_playlist_items' && (args as { all: boolean }).all) {
        return { isError: true, content: [{ type: 'text', text: 'Only single-page reads are allowed.' }] };
      }
    });
    session = await startCore(fake, { enabledTools: ['get_playlist_items'], guardTool });

    expect((await session.call('get_playlist_items', { playlistId: 'pl1', all: 'true' })).isError).toBe(true);
    expect(guardTool).not.toHaveBeenCalled();
    expect(await session.call('get_playlist_items', { playlistId: 'pl1', all: true })).toMatchObject({
      isError: true,
      text: 'Only single-page reads are allowed.',
    });
    expect(fake.requests).toHaveLength(0);

    expect((await session.call('get_playlist_items', { playlistId: 'pl1' })).isError).toBe(false);
    expect(guardTool).toHaveBeenLastCalledWith('get_playlist_items', { playlistId: 'pl1', all: false, limit: 100, offset: 0 });
    expect(fake.requests).toHaveLength(1);
  });
});
