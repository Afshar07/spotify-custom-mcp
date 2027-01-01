import { buildCanonicalTrackKey } from '../src/recommendation/v3/normalize.js';
import {
  OAuthProvider, insufficientScope, type OAuthHelpers, type OAuthResourceContext,
} from '@cloudflare/workers-oauth-provider';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { DurableObject } from 'cloudflare:workers';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { createMcpCore } from '../src/mcp-core.js';
import type { ITokenGrant } from '../src/models/auth.js';
import { MAX_COVER_PAYLOAD } from '../src/services/playlist-cover-data.js';
import { SpotifyApiError, SpotifyScopeError, SpotifyClient } from '../src/spotify.js';
import { saveEpisodes } from '../src/services/podcast-library.js';
import { registerCoverTools } from '../src/tools/covers.js';
import { errorResult } from '../src/tools/shared.js';
import { spotifyIdSchema } from '../src/utils/uri.js';
import {
  authorizeOwner, html, isStrongKey, libraryReadScope, libraryWriteScope, owner, ownerForm,
  ownerGrant, ownerScope, playbackControlScope, playlistManageScope, playlistWriteScope, verifyOwnerKey,
} from './owner-oauth.js';
import {
  BASE_READ_TOOLS, hostedToolPolicy, isPlaybackControlRequest, isPlaybackTool, LIBRARY_READ_TOOLS,
  LIBRARY_WRITE_TOOLS, PLAYBACK_CONTROL_TOOLS, PLAYLIST_ADD,
  PLAYLIST_CREATE_TOOLS, PLAYLIST_EDIT_TOOLS, RECOMMENDATION_V3_TOOLS, type TToolPolicy,
} from './hosted-tools.js';
import { playlistWriteMode } from './playlist-write-mode.js';
import { CONNECT_PAGE_STYLE, renderConnectPage } from './connect-page.js';
import { callbackPath, EEnrollmentResult, isSpotifyConfigured, SpotifyVault, type ISpotifyVaultEnv, type ISpotifyWriteGrant } from './spotify-vault.js';

import { RecommendationExperiment, RECOMMENDATION_TOOLS, registerRecommendationTools } from './recommendation-experiment.js';
import { recommendHostedMusic, registerHostedRecommendationV3Tools } from './engine-v3.js';
import { androidMusic, androidMusicQueue, musicTrackUri, type MusicBatch, type MusicPickerInput, type MusicQueueInput, type MusicQueueResult } from './music-picker.js';
import {
  RecommendationStorage, recommendationMode, recommendationModeForClient,
  recommendationV3Mode, recommendationV3ModeForClient,
  type IRecommendationEnv, type TRecommendationMode,
} from './recommendation-storage.js';

import { handleTrialWeb, trialPath, trialSessionMs, type trialRequest, type feedbackRequest } from './trial-web.js';
import type { z } from 'zod';

import { androidDrive, androidSaveEpisode, registerDrive } from './drive-picker.js';
import { driveInput, driveSpotifyUri, initialDrive, selectDrive, type DriveState } from '../src/picker/drive.js';

import { DRIVE_DAY, driveArtwork, discoverDrive, driveShowId, driveTopic, spotifyEpisodeProgress, spotifyReleaseDate } from './drive-discovery.js';
import type { DriveCatalog, DriveProgress } from '../src/picker/drive.js';
import type { IEngineProfileV3 } from '../src/recommendation/v3/index.js';
import { v3DriveDiscovery, v3DriveRanker } from './drive-v3.js';

interface DriveSpotifyCheck {
  episodeId: string;
  checkedAt: number;
  finished: boolean;
  progress?: DriveProgress;
  artworkUrl?: string;
  showArtworkUrl?: string;
  spotifyShowId?: string;
  releaseDate?: string;
}

export { SpotifyVault };

interface IEnv extends ISpotifyVaultEnv, IRecommendationEnv, Pick<Cloudflare.Env,
  'OAUTH_KV' | 'SPOTIFY_VAULT' | 'PLAYLIST_MUTATION' | 'HOSTED_PLAYLIST_MUTATION'
> {
  OAUTH_PROVIDER: OAuthHelpers;
}

const enrollPath = '/spotify/connect';
const resultPath = '/spotify/result';
const enrollmentCookie = '__Host-spotify-enroll';
const maxSubrequests = 10;
const maxObjectSubrequests = 42;
const maxBodySize = 16 * 1024;
const maxCoverBodySize = MAX_COVER_PAYLOAD + maxBodySize;
const maxToolTimeMs = 10_000;
const tools = [
  'search_tracks', 'list_my_playlists', 'get_playlist_items', 'get_recently_played', 'get_track_details',
] as const;
const mutationTool = PLAYLIST_ADD;
const readOnlyTools = [...BASE_READ_TOOLS, ...LIBRARY_READ_TOOLS];
const fixturePlaylist = '/v1/playlists/cpu-poc-fixture';
const unknownWrite = 'The Spotify write outcome is unknown. Re-read Spotify before trying again.';
let recommendationIsolateId: string | undefined;

function liveMutationBinding(env: IEnv) {
  return playlistWriteMode(env) === 'off' ? undefined : env.HOSTED_PLAYLIST_MUTATION;
}

function toolEnabled(policy: TToolPolicy, mode: ReturnType<typeof playlistWriteMode>): boolean {
  if (policy === 'playlist-create' || policy === 'library-write') return mode === 'owned';
  if (policy === 'playlist-add' || policy === 'playlist-edit') return mode !== 'off';
  return true;
}

const requiredScopes: Record<TToolPolicy, string[]> = {
  read: [],
  'library-read': [libraryReadScope],
  recommendation: [libraryReadScope],
  'recommendation-v3': [libraryReadScope],
  'library-write': [libraryReadScope, libraryWriteScope],
  'playback-control': [playbackControlScope],
  'playlist-add': [playlistWriteScope],
  'playlist-edit': [playlistManageScope],
  'playlist-create': [playlistManageScope],
};

interface IMutationResponse {
  status: number;
  headers: [string, string][];
  body: string;
}

type TWriteOutcome = 'refused' | 'busy' | 'spotify_auth' | 'rate_limited' | 'spotify_rejected' | 'unknown' | 'written';

interface IHostedClient {
  access?: () => Promise<ITokenGrant>;
  allowWrite?: (url: URL, method: string, body: RequestInit['body']) => boolean;
  created?: (playlistId: string) => void;
  note?: (outcome: TWriteOutcome) => void;
}

export class HostedPlaylistMutation extends DurableObject<IEnv> {
  private busyUntil = 0;
  private recommendation?: {
    storage: RecommendationStorage;
    experiment: RecommendationExperiment;
    instanceId: string;
  };

  private driveRefreshes = new Map<string, Promise<DriveCatalog>>();

  private recommendationStorage?: RecommendationStorage;
  private driveV3ProfileInFlight?: Promise<IEngineProfileV3 | undefined>;
  private driveV3RetryAfter = 0;

  private getRecommendationStorage(): RecommendationStorage {
    return this.recommendationStorage ??= new RecommendationStorage(this.env);
  }

  private async driveV3Profile(): Promise<IEngineProfileV3 | undefined> {
    if (recommendationV3Mode(this.env) !== 'live' || Date.now() < this.driveV3RetryAfter) return;
    if (this.driveV3ProfileInFlight) return this.driveV3ProfileInFlight;
    const pending = this.getRecommendationStorage().loadV3Profile(Date.now()).catch(() => {
      this.driveV3RetryAfter = Date.now() + 60_000;
      console.warn({ event: 'drive_v3_profile_unavailable' });
      return undefined;
    });
    this.driveV3ProfileInFlight = pending;
    try { return await pending; }
    finally { if (this.driveV3ProfileInFlight === pending) this.driveV3ProfileInFlight = undefined; }
  }

  private async driveCatalog(topic: string, verify: string[], v3?: IEngineProfileV3) {
    const now = Date.now();
    const cache = await this.ctx.storage.get<Array<{ key: string; created: number; catalog: DriveCatalog }>>('drive-catalog-v2') ?? [];
    const key = createHash('sha256').update(v3 ? 'v3:' + v3.asOfMs + ':' + v3.builtAtMs + ':' + topic : topic).digest('hex');
    const fresh = cache.find(item => item.key === key && now - item.created < DRIVE_DAY);
    if (fresh) return fresh.catalog;
    const pending = this.driveRefreshes.get(key);
    if (pending) return pending;
    if (this.driveRefreshes.size >= 2) throw Error('Podcast refresh is busy.');
    const refresh = (async () => {
      // Only the daily base refresh reads the analytics database.
      let profile;
      if (!topic) {
        profile = await this.getRecommendationStorage().driveProfile().catch(() => undefined);
        if (v3) profile = v3DriveDiscovery(v3, profile);
      }
      const grant = await this.env.SPOTIFY_VAULT.getByName(owner).libraryAccess(false, true);
      const spotify = createSpotifyClient(this.env, { access: async () => grant });
      const snapshot = await discoverDrive(spotify, profile, topic, verify, String(now), Boolean(v3 && !topic));
      await this.ctx.storage.transaction(async txn => {
        const previous = await txn.get<typeof cache>('drive-catalog-v2') ?? [];
        await txn.put('drive-catalog-v2', [
          { key, created: now, catalog: snapshot },
          ...previous.filter(item => item.key !== key && now - item.created < DRIVE_DAY),
        ].slice(0, 8));
      });
      return snapshot;
    })();
    this.driveRefreshes.set(key, refresh);
    try { return await refresh; }
    finally { this.driveRefreshes.delete(key); }
  }

  private async checkDriveEpisode(
    id: string, fetchEpisode: () => Promise<DriveSpotifyCheck | undefined>,
  ): Promise<DriveSpotifyCheck | undefined> {
    const key = 'drive-spotify-progress-v2';
    const recent = await this.ctx.storage.get<DriveSpotifyCheck[]>(key) ?? [];
    const cached = recent.find(item => item.episodeId === id && Date.now() - item.checkedAt < 5 * 60_000);
    if (cached) return cached;
    const updated = await fetchEpisode().catch(() => undefined);
    if (!updated) return;
    await this.ctx.storage.transaction(async txn => {
      const current = await txn.get<DriveSpotifyCheck[]>(key) ?? [];
      await txn.put(key, [updated, ...current.filter(item => item.episodeId !== id)].slice(0, 32));
    });
    return updated;
  }

  async drivePicker(input: unknown) {
    const args = driveInput.parse(input);
    const current = await this.ctx.storage.get<DriveState>('drive-v1') ?? initialDrive();
    const topic = driveTopic(args.topic ?? current.topic);
    const verify = [current.active?.episode?.spotifyEpisodeId, current.current?.spotifyEpisodeId]
      .filter((id): id is string => !!id);
    // Only live V3 uses the private profile; never expose a canary to Android.
    // The existing owner-scoped picker authorization remains unchanged.
    const profile = await this.driveV3Profile();
    const ranker = profile ? v3DriveRanker(profile) : undefined;
    if (profile) {
      for (const episode of Object.values(profile.podcast.episodes)
        .filter(episode => episode.status === 'in_progress')
        .sort((a, b) => b.lastPlayedMs - a.lastPlayedMs).slice(0, 2)) {
        const id = episode.uri.match(/^spotify:episode:([a-zA-Z0-9]{22})$/)?.[1];
        if (id && !verify.includes(id)) verify.push(id);
      }
    }
    const [base, topical] = await Promise.all([
      this.driveCatalog('', verify, profile), topic ? this.driveCatalog(topic, [], profile) : undefined,
    ]);
    const finished = new Set([...base.finished, ...(topical?.finished ?? [])]);
    const episodes = new Map(base.episodes.map(episode => [episode.id, episode]));
    for (const episode of topical?.episodes ?? []) {
      const known = episodes.get(episode.id);
      episodes.set(episode.id, {
        ...episode,
        artworkUrl: episode.artworkUrl ?? known?.artworkUrl,
        showArtworkUrl: episode.showArtworkUrl ?? known?.showArtworkUrl,
        spotifyShowId: episode.spotifyShowId ?? known?.spotifyShowId,
        releaseDate: episode.releaseDate ?? known?.releaseDate,
      });
    }
    const catalog: DriveCatalog = {
      revision: base.revision + ':' + (topical?.revision ?? ''),
      finished: [...finished], episodes: [...episodes.values()].filter(episode => !finished.has(episode.id)),
    };
    // Recheck only the pick about to be displayed. A separate short Spotify
    // cache keeps the timeline fresh without rebuilding the daily catalog.
    let spotify: SpotifyClient | undefined;
    const pickTime = Date.now();
    for (let attempt = 0; attempt < 4; attempt++) {
      const preview = selectDrive(structuredClone(current), args, catalog, pickTime, ranker);
      const id = preview?.spotifyEpisodeId ?? (attempt === 0 && args.action === 'continue'
        ? catalog.episodes.find(episode => episode.id === current.id)?.spotifyEpisodeId : undefined);
      if (!id) break;
      const check = await this.checkDriveEpisode(id, async () => {
        if (!spotify) {
          const grant = await this.env.SPOTIFY_VAULT.getByName(owner).libraryAccess(false, true);
          spotify = createSpotifyClient(this.env, { access: async () => grant });
        }
        const episode = await spotify.getEpisode(id);
        const point = episode.resume_point?.fully_played;
        if (episode.id !== id || typeof point !== 'boolean') return;
        const checkedAt = Date.now();
        return { episodeId: id, checkedAt, finished: point, progress: spotifyEpisodeProgress(episode, checkedAt),
          artworkUrl: driveArtwork(episode.images), showArtworkUrl: driveArtwork(episode.show?.images),
          spotifyShowId: driveShowId(episode.show?.id), releaseDate: spotifyReleaseDate(episode) };
      });
      if (check?.finished) {
        catalog.finished.push(id);
        if (attempt === 3) catalog.episodes = [];
        continue;
      }
      if (check) {
        catalog.episodes = catalog.episodes.map(episode => episode.id === id ? {
          ...episode,
          spotifyProgress: check.progress ?? episode.spotifyProgress,
          artworkUrl: check.artworkUrl ?? episode.artworkUrl,
          showArtworkUrl: check.showArtworkUrl ?? episode.showArtworkUrl,
          spotifyShowId: check.spotifyShowId ?? episode.spotifyShowId,
          releaseDate: check.releaseDate ?? episode.releaseDate,
        } : episode);
        // Updated Spotify metadata can disqualify the preview under a date filter.
        // Recheck the replacement, not just the original preview.
        if (preview && selectDrive(structuredClone(current), args, catalog, pickTime, ranker)?.spotifyEpisodeId !== id) {
          if (attempt === 3) catalog.episodes = [];
          continue;
        }
      }
      break;
    }
    return this.ctx.storage.transaction(async txn => {
      const state = await txn.get<DriveState>('drive-v1') ?? initialDrive();
      // A topic-changed request may have completed while discovery was in flight.
      if (state.revision !== current.revision || state.topic !== current.topic) {
        const receipt = state.receipts.find(r => r.key === args.requestId && r.input === JSON.stringify(args));
        if (receipt) return receipt.result && catalog.finished.includes(receipt.result.spotifyEpisodeId ?? '') ? null : receipt.result;
        throw Error('Refresh the drive pick.');
      }
      const result = selectDrive(state, args, catalog, pickTime, ranker);
      await txn.put('drive-v1', state);
      return result;
    });
  }

  private musicQueueBusy = false;

  private musicPickerBusy = false;

  async musicPicker(args: MusicPickerInput): Promise<MusicBatch> {
    if (this.musicPickerBusy) throw Error('Music picker is busy.');
    this.musicPickerBusy = true;
    try {
      const now = Date.now();
      const cutoff = now - 24 * 60 * 60_000;
      const [previous, rawHistory] = await Promise.all([
        this.ctx.storage.get<MusicBatch>('music-batch-v1'),
        this.ctx.storage.get<Array<{ key: string; time: number }>>('music-seen-v1'),
      ]);
      const recheck = !!previous && args.checkBatchId === previous.id && previous.expiresAt > now;
      const history = (rawHistory ?? []).filter(entry => entry.time >= cutoff);
      const vault = this.env.SPOTIFY_VAULT.getByName(owner);
      const spotify = createSpotifyClient(this.env, { access: () => vault.libraryAccess(false) });
      let playbackUnavailable = false;
      const [state, queue, profile] = await Promise.all([
        spotify.getPlaybackState().catch(() => { playbackUnavailable = true; return undefined; }),
        spotify.getPlaybackQueue().catch(() => undefined),
        recheck ? Promise.resolve(undefined) : this.driveV3Profile(),
      ]);
      const inQueue = new Set([state?.item?.uri, queue?.currently_playing?.uri, ...(queue?.queue ?? []).map(t => t.uri)]);
      const device = state?.device;
      const activeDevice = device?.id && device.is_active && !device.is_restricted
        ? { id: device.id, name: device.name ?? 'Spotify device' } : null;
      const queueState = playbackUnavailable || (device?.is_active && (!activeDevice || !queue))
        ? 'unavailable' : activeDevice ? 'ready' : 'no_device';
      let tracks: MusicBatch['tracks'];
      let contextSource: MusicBatch['contextSource'] = recheck ? previous?.contextSource : undefined;
      const keyOf = (t: { title: string; artist: string }) => buildCanonicalTrackKey(t.title, t.artist);
      if (recheck) {
        // Returning from Spotify must not rotate the user's selected tracks.
        tracks = previous.tracks.filter(t => !inQueue.has(t.uri));
      } else {
        if (!profile) throw Error('V3 profile unavailable.');
        // Include the prior batch when upgrading from the earlier picker.
        const excluded = new Set(args.includeRecent ? [] : [
          ...history.map(entry => entry.key),
          ...(previous && previous.expiresAt - 10 * 60_000 > cutoff ? previous.tracks.map(keyOf) : []),
        ]);
        const result = await recommendHostedMusic(
          spotify,
          profile,
          { mode: args.mode, limit: 30, sourcePool: 'auto', includeLiveContext: true, maxPerArtist: 2 },
          { excludeKeys: excluded, includeRecent: args.includeRecent },
          playbackUnavailable ? undefined : (state ?? null),
          args.localSession,
        );
        contextSource = result.observerContext ?? (args.mode === 'session_flow' ? 'spotify' : undefined);
        const seen = new Set<string>();
        tracks = result.recommendations.filter(t => {
          if (!musicTrackUri.safeParse(t.uri).success || inQueue.has(t.uri)) return false;
          const key = keyOf(t);
          if (seen.has(key)) return false;
          seen.add(key); return true;
        }).slice(0, args.limit).map(t => ({ uri: t.uri, title: t.title, artist: t.artist, reason: t.primaryReason, album: t.album }));
      }
      const batch: MusicBatch = { id: recheck ? previous.id : crypto.randomUUID(),
        expiresAt: recheck ? previous.expiresAt : now + 10 * 60_000,
        queueState, device: queueState === 'ready' ? activeDevice : null, tracks, ...(contextSource ? { contextSource } : {}) };
      await this.ctx.storage.transaction(async txn => {
        if (!recheck) {
          const used = new Set(tracks.map(keyOf));
          await txn.put('music-seen-v1', [
            ...tracks.map(t => ({ key: keyOf(t), time: now })),
            ...history.filter(entry => !used.has(entry.key)),
          ].slice(0, 512));
        }
        await txn.put('music-batch-v1', batch);
      });
      return batch;
    } finally { this.musicPickerBusy = false; }
  }

  async queueMusic(input: MusicQueueInput): Promise<MusicQueueResult> {
    if (recommendationV3Mode(this.env) !== 'live') return { outcome: 'unavailable' };
    if (this.musicQueueBusy) return { outcome: 'busy' };
    this.musicQueueBusy = true;
    type Receipt = { id: string; fingerprint: string; result: MusicQueueResult; time: number };
    try {
      const receipts = await this.ctx.storage.get<Receipt[]>('music-queue-receipts-v1') ?? [];
      const fingerprint = JSON.stringify([input.batchId, input.uri, input.deviceId]);
      const existing = receipts.find(r => r.id === input.requestId);
      if (existing) return existing.fingerprint === fingerprint ? existing.result : { outcome: 'rejected' };
      const batch = await this.ctx.storage.get<MusicBatch>('music-batch-v1');
      if (!batch || batch.id !== input.batchId || batch.expiresAt <= Date.now() ||
          !batch.tracks.some(track => track.uri === input.uri)) return { outcome: 'expired' };
      if (!batch.device || batch.device.id !== input.deviceId) return { outcome: 'device_changed' };
      const vault = this.env.SPOTIFY_VAULT.getByName(owner);
      const grant = await vault.playbackControlAccess().catch(() => undefined);
      if (!grant) return { outcome: 'unavailable' };
      const spotify = createSpotifyClient(this.env, { access: async () => grant,
        allowWrite: (url, method) => method === 'POST' && url.pathname === '/v1/me/player/queue' &&
          url.searchParams.get('uri') === input.uri && url.searchParams.get('device_id') === input.deviceId });
      const state = await spotify.getPlaybackState();
      if (!state?.device?.is_active || state.device.is_restricted || state.device.id !== input.deviceId) return { outcome: 'device_changed' };
      const queue = await spotify.getPlaybackQueue();
      if (!queue) return { outcome: 'unavailable' };
      const alreadyQueued = [state.item?.uri, queue.currently_playing?.uri, ...(queue.queue ?? []).map(t => t.uri)].includes(input.uri);
      // Reserve the request durably BEFORE the non-idempotent Spotify call. A lost
      // response stays unknown and can never silently replay the same mutation.
      const receipt: Receipt = { id: input.requestId, fingerprint, result: { outcome: alreadyQueued ? 'already_queued' : 'unknown' }, time: Date.now() };
      const next = [receipt, ...receipts.filter(r => Date.now() - r.time < 60 * 60_000)].slice(0, 64);
      await this.ctx.storage.put('music-queue-receipts-v1', next);
      if (alreadyQueued) return receipt.result;
      try { await spotify.addToPlaybackQueue(input.uri, input.deviceId); receipt.result = { outcome: 'queued' }; }
      catch (error) {
        if (error instanceof SpotifyScopeError) receipt.result = { outcome: 'unavailable' };
        else if (error instanceof SpotifyApiError && error.status >= 400 && error.status < 500) {
          receipt.result = { outcome: error.status === 429 ? 'rate_limited' : error.status === 404 ? 'device_changed' : 'rejected' };
        }
      }
      try { await this.ctx.storage.put('music-queue-receipts-v1', next); }
      catch { return { outcome: 'unknown' }; }
      return receipt.result;
    } catch { return { outcome: 'unavailable' }; }
    finally { this.musicQueueBusy = false; }
  }

  async saveDriveEpisode(expectedPick: string): Promise<number> {
    if (playlistWriteMode(this.env) !== 'owned') return 403;
    const state = await this.ctx.storage.get<DriveState>('drive-v1');
    const uri = state && driveSpotifyUri(state, expectedPick);
    if (!uri) return 409;
    const vault = this.env.SPOTIFY_VAULT.getByName(owner);
    const grant = await vault.libraryAccess(true).catch(() => undefined);
    if (!grant) return 403;
    const spotify = createSpotifyClient(this.env, {
      access: async () => grant,
      allowWrite: (url, method) => method === 'PUT' && url.pathname === '/v1/me/library'
        && url.searchParams.get('uris') === uri,
    });
    const result = await saveEpisodes(spotify, [uri], false);
    return result.alreadySavedUris.includes(uri) || result.newlySavedUris.includes(uri) ? 200 : 502;
  }

  async listTools(
    names: string[], headers: [string, string][], message: unknown,
    advertisedRecMode?: TRecommendationMode, advertisedRecV3Mode?: TRecommendationMode,
  ): Promise<IMutationResponse> {
    const mode = playlistWriteMode(this.env);
    const recMode = advertisedRecMode === recommendationMode(this.env) ? advertisedRecMode : undefined;
    const recV3Mode = advertisedRecV3Mode === recommendationV3Mode(this.env) ? advertisedRecV3Mode : undefined;
    const enabledTools = names.filter(name => {
      const policy = hostedToolPolicy(name);
      return !!policy && toolEnabled(policy, mode) &&
        (policy !== 'recommendation' || !!recMode) &&
        (policy !== 'recommendation-v3' || !!recV3Mode);
    });
    const request = new Request(this.env.MCP_ORIGIN + '/mcp', { method: 'POST', headers });
    const response = await runMcp(request, message, createSpotifyClient(this.env), {
      enabledTools, readOnlyTools,
      guardTool: () => errorResult('Send a tools/call request to run a Spotify tool.'),
      registerHostTools: context => {
        if (enabledTools.includes('pick_drive_podcast')) registerDrive(context);
        if(enabledTools.includes('set_playlist_cover')) registerCoverTools(context);
        if (recMode && RECOMMENDATION_TOOLS.some(name => enabledTools.includes(name))) {
          registerRecommendationTools(context, recMode);
        }
        if (recV3Mode && RECOMMENDATION_V3_TOOLS.some(name => enabledTools.includes(name))) {
          registerHostedRecommendationV3Tools(context, recV3Mode);
        }
      },
    });
    return { status: response.status, headers: [...response.headers], body: await response.text() };
  }

  async addPlaylistItems(headers: [string, string][], message: unknown, probeId: string): Promise<IMutationResponse> {
    return this.runTool(mutationTool, headers, message, probeId);
  }

  private liveRecommendation(mode: TRecommendationMode, tool: string, probeId: string) {
    if (recommendationMode(this.env) !== mode) throw Error('Recommendation experiment unavailable');
    const firstCall = this.recommendation === undefined;
    if (!this.recommendation) {
      const storage = new RecommendationStorage(this.env);
      this.recommendation = {
        storage, experiment: new RecommendationExperiment(this.env, this.ctx.storage, storage, mode),
        instanceId: crypto.randomUUID(),
      };
    }
    const { storage, experiment, instanceId } = this.recommendation;
    console.log({ event: 'recommendation', stage: 'durable_object', probeId, tool, mode, instanceId, firstCall, ...storage.cacheState() });
    const spotify = createSpotifyClient(this.env, {
      access: () => this.env.SPOTIFY_VAULT.getByName(owner).libraryAccess(false, false),
    });
    return { experiment, spotify };
  }

  async allowTrialLogin(ip: string): Promise<boolean> {
    if (recommendationMode(this.env) !== 'live') return false;
    // Fixed-size hashed buckets keep auth abuse from growing private storage.
    const bucket = createHash('sha256').update(ip.slice(0, 64)).digest('hex').slice(0, 2);
    const key = 'trial-login-limit-' + bucket;
    const window = Math.floor(Date.now() / 60_000);
    return this.ctx.storage.transaction(async txn => {
      const current = await txn.get<{ window: number; count: number }>(key);
      const count = current?.window === window ? current.count : 0;
      if (count >= 8) return false;
      await txn.put(key, { window, count: count + 1 });
      return true;
    });
  }

  async openTrialSession(): Promise<string> {
    if (recommendationMode(this.env) !== 'live' || !isStrongKey(this.env.OWNER_KEY)) throw Error('Trial app unavailable');
    const token = randomBytes(32).toString('hex');
    await this.ctx.storage.put('trial-web-session', {
      digest: this.trialSessionDigest(token), expiresAt: Date.now() + trialSessionMs,
    });
    return token;
  }

  private trialSessionDigest(token: string) {
    return createHash('sha256').update('trial-web-v1:').update(this.env.OWNER_KEY ?? '')
      .update(':').update(token).digest('hex');
  }

  async verifyTrialSession(token: string): Promise<boolean> {
    if (recommendationMode(this.env) !== 'live' || !isStrongKey(this.env.OWNER_KEY) ||
        !/^[a-f0-9]{64}$/.test(token)) return false;
    const session = await this.ctx.storage.get<{ digest: string; expiresAt: number }>('trial-web-session');
    return !!session && session.expiresAt > Date.now() && /^[a-f0-9]{64}$/.test(session.digest) &&
      timingSafeEqual(Buffer.from(session.digest, 'hex'), Buffer.from(this.trialSessionDigest(token), 'hex'));
  }

  async closeTrialSession(token: string): Promise<void> {
    await this.ctx.storage.transaction(async txn => {
      const session = await txn.get<{ digest: string }>('trial-web-session');
      if (session?.digest === this.trialSessionDigest(token)) await txn.delete('trial-web-session');
    });
  }

  async startWebTrial(args: z.infer<typeof trialRequest>) {
    const { experiment, spotify } = this.liveRecommendation('live', 'web_trial', crypto.randomUUID());
    return experiment.recommend(spotify, 1, args.continuationId, args.refreshLibrary);
  }

  async saveWebVerdict(args: z.infer<typeof feedbackRequest>) {
    const { experiment } = this.liveRecommendation('live', 'web_feedback', crypto.randomUUID());
    return experiment.feedback(args.trialId, args.recommendationId, args.fit, args.replay);
  }

  async runRecommendation(
    name: string, headers: [string, string][], message: unknown, probeId: string, mode: TRecommendationMode,
  ): Promise<IMutationResponse> {
    if (hostedToolPolicy(name) !== 'recommendation' || !mode) throw Error('Recommendation experiment unavailable');
    const { experiment, spotify } = this.liveRecommendation(mode, name, probeId);
    const request = new Request(this.env.MCP_ORIGIN + '/mcp', { method: 'POST', headers });
    const response = await runMcp(request, message, spotify, {
      enabledTools: [name], registerHostTools: context => registerRecommendationTools(context, mode, experiment),
    });
    return { status: response.status, headers: [...response.headers], body: await response.text() };
  }

  async runRecommendationV3(
    name: string, headers: [string, string][], message: unknown, probeId: string, mode: TRecommendationMode,
  ): Promise<IMutationResponse> {
    if (hostedToolPolicy(name) !== 'recommendation-v3' || recommendationV3Mode(this.env) !== mode) {
      throw Error('Hosted V3 recommendation engine unavailable');
    }
    const storage = this.getRecommendationStorage();
    console.log({ event: 'recommendation_v3', stage: 'durable_object', probeId, tool: name, mode, ...storage.cacheState() });
    // Read-only Spotify client (no allowWrite callback — any mutation is rejected by createSpotifyClient).
    const spotify = createSpotifyClient(this.env, {
      access: () => this.env.SPOTIFY_VAULT.getByName(owner).libraryAccess(false, name === 'recommend_podcasts'),
    });
    const request = new Request(this.env.MCP_ORIGIN + '/mcp', { method: 'POST', headers });
    const response = await runMcp(request, message, spotify, {
      enabledTools: [name],
      registerHostTools: context =>
        registerHostedRecommendationV3Tools(context, mode, () => storage.loadV3Profile(Date.now())),
    });
    return { status: response.status, headers: [...response.headers], body: await response.text() };
  }

  async runTool(name: string, headers: [string, string][], message: unknown, probeId: string): Promise<IMutationResponse> {
    const policy = hostedToolPolicy(name);
    if (!policy || policy === 'recommendation' || policy === 'recommendation-v3' || name === 'pick_drive_podcast') {
      throw new Error('Unknown hosted Spotify tool.');
    }
    const mode = playlistWriteMode(this.env);
    const playlistWrite = policy === 'playlist-add' || policy === 'playlist-edit' || policy === 'playlist-create';
    const libraryWrite = policy === 'library-write';
    const playbackControl = policy === 'playback-control';
    const writes = playlistWrite || libraryWrite;
    const now = Date.now();
    const busy = writes && this.busyUntil > now;
    // The lease outlives the upstream request budget, including when an RPC is canceled.
    const limit = now + maxToolTimeMs + 1_000;
    if (writes && !busy) this.busyUntil = limit;
    let outcome: TWriteOutcome = busy ? 'busy' : 'refused';
    const event = playlistWrite ? 'playlist_write' : libraryWrite ? 'library_write'
      : playbackControl ? 'playback_control' : 'spotify_read';
    console.log({ event, stage: 'durable_object', probeId, tool: name });
    try {
      let grant: ISpotifyWriteGrant | undefined;
      let writablePlaylist: string | undefined;
      let allowCreate = false;
      const vault = this.env.SPOTIFY_VAULT.getByName(owner);
      const spotify = createSpotifyClient(this.env, {
        access: async () => {
          try {
            if (playlistWrite) {
              const current: ISpotifyWriteGrant = await vault.writeAccess();
              grant = current;
              return current;
            }
            if (isPlaybackTool(name)) return vault.playbackAccess();
            if (playbackControl) return vault.playbackControlAccess();
            if (libraryWrite || policy === 'library-read') {
              return vault.libraryAccess(libraryWrite, name === 'get_listened_episodes');
            }
            return vault.access();
          } catch (error) {
            outcome = 'spotify_auth';
            throw error;
          }
        },
        note: next => { outcome = next; },
        allowWrite: (url, method, body) => {
          if (playbackControl) return isPlaybackControlRequest(method, url.pathname);
          if (libraryWrite) return method === 'PUT' && url.pathname === '/v1/me/library';
          if (!playlistWrite) return false;
          if (method === 'POST' && url.pathname === '/v1/me/playlists') {
            return allowCreate && !writablePlaylist && typeof body === 'string' && JSON.parse(body).public === false;
          }
          if (!writablePlaylist) return false;
          const target = '/v1/playlists/' + writablePlaylist;
          if (policy === 'playlist-add') return method === 'POST' && url.pathname === target + '/items';
          if (url.pathname === target) return method === 'PUT' && typeof body === 'string' && JSON.parse(body).public !== true;
          if (url.pathname === target + '/images') return method === 'PUT';
          return url.pathname === target + '/items';
        },
        created: id => { writablePlaylist = id; },
      });
      const request = new Request(this.env.MCP_ORIGIN + '/mcp', { method: 'POST', headers });
      const checkPlaylist = async (id: unknown): Promise<string | undefined> => {
        const playlistId = spotifyIdSchema.safeParse(id);
        if (!playlistId.success || (mode === 'pilot' && id !== this.env.PLAYLIST_WRITE_PILOT_ID)) {
          throw new Error('This playlist is outside the hosted write policy.');
        }
        const playlist = await spotify.getPlaylist(playlistId.data);
        if (playlist?.id !== playlistId.data || playlist.public !== false || !grant || playlist.owner?.id !== grant.userId) {
          throw new Error('Hosted writes require a playlist you own that Spotify marks as unpublished.');
        }
        writablePlaylist = playlistId.data;
        return typeof playlist.snapshot_id === 'string' && playlist.snapshot_id ? playlist.snapshot_id : undefined;
      };
      const response = await runMcp(request, message, spotify, {
        enabledTools: [name],
        registerHostTools: name === 'set_playlist_cover' ? registerCoverTools : undefined,
        playlistAddPreflight: checkPlaylist,
        guardTool: async (_, args) => {
          if (busy) return errorResult('A hosted Spotify operation is in progress. Try again after it completes.');
          if (!toolEnabled(policy, mode)) return errorResult('This hosted Spotify write is disabled.');
          if (typeof args !== 'object' || args === null) return;
          if (playlistWrite && 'public' in args && args.public === true) {
            return errorResult('Hosted playlist edits and creation require unpublished playlists.');
          }
          if (policy === 'playlist-create') allowCreate = true;
          if (policy === 'playlist-edit') await checkPlaylist('playlistId' in args ? args.playlistId : undefined);
        },
      });
      return { status: response.status, headers: [...response.headers], body: await response.text() };
    } finally {
      if (writes && !busy && this.busyUntil === limit) this.busyUntil = 0;
      if (writes) console.log({ event, stage: 'durable_object_result', probeId, tool: name, outcome });
    }
  }
}

// The isolated PoC runs the real tool and SpotifyClient against synthetic responses.
// This client has no path to the vault, Spotify credentials, or global fetch.
export class PlaylistMutation extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS fixture (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL)');
  }

  async addPlaylistItems(request: Request, message: unknown, probeId: string): Promise<Response> {
    console.log({ event: 'playlist_cpu_poc', stage: 'durable_object', probeId });
    const spotify = new SpotifyClient({
      clientId: '', clientSecret: '', refreshToken: '', redirectUri: '',
    }, {
      tokenProvider: {
        getAccessToken: async () => ({ accessToken: 'synthetic', expiresInSeconds: 60, scopes: [] }),
      },
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (init?.method === 'GET' && url.pathname === fixturePlaylist) {
          const [row] = this.ctx.storage.sql.exec<{ revision: number }>('SELECT revision FROM fixture WHERE id = 1').toArray();
          return Response.json({ snapshot_id: `poc-${row?.revision ?? 0}` });
        }
        if (init?.method === 'POST' && url.pathname === fixturePlaylist + '/items') {
          const { revision } = this.ctx.storage.sql.exec<{ revision: number }>(
            'INSERT INTO fixture VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET revision = revision + 1 RETURNING revision',
          ).one();
          return Response.json({ snapshot_id: `poc-${revision}` }, { status: 201 });
        }
        return Response.json({ error: { message: 'Use the synthetic CPU proof-of-concept playlist.' } }, { status: 404 });
      },
      maxRateLimitRetries: 0,
      maxServerErrorRetries: 0,
    });
    return runMcp(request, message, spotify, { enabledTools: [mutationTool] });
  }
}

const cookie = (state: string, ttl: number) =>
  `${enrollmentCookie}=${state}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${ttl}`;

function redirect(location: string, setCookie: string): Response {
  return new Response(null, { status: 303, headers: { Location: location, 'Set-Cookie': setCookie } });
}

async function enroll(request: Request, env: IEnv): Promise<Response> {
  const key = env.OWNER_KEY;
  if (!isStrongKey(key) || !isSpotifyConfigured(env)) return new Response('Spotify enrollment is not configured.', { status: 503 });
  if (request.method === 'GET') {
    return html(
      renderConnectPage({
        write: !!liveMutationBinding(env),
        libraryRead: !!env.HOSTED_PLAYLIST_MUTATION,
        libraryWrite: !!env.HOSTED_PLAYLIST_MUTATION && playlistWriteMode(env) === 'owned',
        playbackControl: !!env.HOSTED_PLAYLIST_MUTATION,
      }),
      new Headers(),
      CONNECT_PAGE_STYLE,
      'Spotify Curator Setup',
    );
  }
  const form = await ownerForm(request, env.MCP_ORIGIN);
  if (form instanceof Response) return form;
  if (!verifyOwnerKey(form.get('key') ?? '', key)) return new Response('Owner key rejected.', { status: 403 });
  const cover = form.get('playlistCover') === 'yes';
  const write = cover || form.get('playlistWrite') === 'yes';
  const library = form.get('libraryWrite') === 'yes' ? 'write' : form.get('libraryRead') === 'yes' ? 'read' : undefined;
  const control = form.get('playbackControl') === 'yes';
  if (write && !liveMutationBinding(env)) return new Response('Spotify write enrollment is disabled.', { status: 403 });
  if (library && (!env.HOSTED_PLAYLIST_MUTATION || (library === 'write' && playlistWriteMode(env) !== 'owned'))) {
    return new Response('This Spotify library enrollment is disabled.', { status: 403 });
  }
  if (control && !env.HOSTED_PLAYLIST_MUTATION) {
    return new Response('This Spotify playback-control enrollment is disabled.', { status: 403 });
  }
  const { state, challenge, scopes } = await env.SPOTIFY_VAULT.getByName(owner).startEnrollment(write, library, cover, control);
  const query = new URLSearchParams({
    response_type: 'code', client_id: env.SPOTIFY_CLIENT_ID!,
    scope: scopes.join(' '), redirect_uri: env.MCP_ORIGIN + callbackPath,
    code_challenge_method: 'S256', code_challenge: challenge, state,
  });
  return redirect(`https://accounts.spotify.com/authorize?${query}`, cookie(state, 600));
}

async function finishEnrollment(request: Request, env: IEnv): Promise<Response> {
  if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } });
  const params = new URL(request.url).searchParams;
  const state = params.get('state') ?? '';
  const code = params.get('code') ?? '';
  const browserState = request.headers.get('Cookie')?.split(';').map(x => x.trim())
    .find(x => x.startsWith(`${enrollmentCookie}=`))?.slice(enrollmentCookie.length + 1);
  // Require browser continuity as well as the short-lived, one-use state in the vault.
  if (!/^[A-Za-z0-9_-]{43}$/.test(state) || browserState !== state) {
    return redirect(`${resultPath}?status=${EEnrollmentResult.Expired}`, cookie('', 0));
  }
  let result = EEnrollmentResult.Denied;
  try {
    if (code && code.length <= 2048) result = await env.SPOTIFY_VAULT.getByName(owner).finishEnrollment(state, code);
  } catch {
    result = EEnrollmentResult.Unexpected;
  }
  // Scrub the single-use code from the visible result URL.
  return redirect(`${resultPath}?status=${result}`, cookie('', 0));
}

const enrollmentMessages = new Map<string, string>([
  [EEnrollmentResult.Connected, 'Spotify is connected. You can now try a read from ChatGPT.'],
  [EEnrollmentResult.WriteConnected, 'Spotify playlist write access is connected. A separate write approval is required in your MCP client.'],
  [EEnrollmentResult.LibraryConnected, 'Spotify library access is connected. Approve library access separately in your MCP client.'],
  [EEnrollmentResult.WriteUnavailable, 'Spotify playlist write enrollment is disabled.'],
  [EEnrollmentResult.ReadEnrollmentRequired, 'Enroll Spotify for read access before enrolling for playlist writes.'],
  [EEnrollmentResult.Expired, 'Enrollment expired or opened in a different browser.'],
  [EEnrollmentResult.Denied, 'Spotify did not return an authorization code.'],
  [EEnrollmentResult.TokenExchange, 'The Worker could not exchange the authorization code with Spotify.'],
  [EEnrollmentResult.TokenTransport, 'The Worker could not reach Spotify’s token endpoint.'],
  [EEnrollmentResult.TokenTimeout, 'Spotify’s token endpoint timed out.'],
  [EEnrollmentResult.TokenInvalidGrant, 'Spotify rejected the authorization code as invalid or expired.'],
  [EEnrollmentResult.TokenPkce, 'Spotify rejected the PKCE verifier or challenge.'],
  [EEnrollmentResult.TokenRedirect, 'Spotify rejected the callback redirect URI during token exchange.'],
  [EEnrollmentResult.TokenClient, 'Spotify rejected the app’s client identification during token exchange.'],
  [EEnrollmentResult.TokenForbidden, 'Spotify denied the token request (HTTP 403).'],
  [EEnrollmentResult.TokenRateLimit, 'Spotify rate-limited the token request (HTTP 429).'],
  [EEnrollmentResult.TokenUpstream, 'Spotify’s token endpoint returned a server error.'],
  [EEnrollmentResult.TokenResponse, 'Spotify did not return a usable token response.'],
  [EEnrollmentResult.MissingScopes, 'Spotify did not grant all requested permissions.'],
  [EEnrollmentResult.PublicWriteScope, 'Spotify included permission to edit public playlists. Connect using a private-playlist-only grant.'],
  [EEnrollmentResult.Profile, 'The Worker could not verify the Spotify account through the profile endpoint.'],
  [EEnrollmentResult.ProfileTransport, 'The Worker could not reach Spotify’s profile endpoint.'],
  [EEnrollmentResult.ProfileTimeout, 'Spotify’s profile endpoint timed out.'],
  [EEnrollmentResult.ProfileUnauthorized, 'Spotify’s profile endpoint rejected the access token (HTTP 401).'],
  [EEnrollmentResult.ProfileForbidden, 'Spotify refused profile access (HTTP 403). Check Premium and Development Mode app access.'],
  [EEnrollmentResult.ProfileRateLimit, 'Spotify rate-limited the profile request (HTTP 429).'],
  [EEnrollmentResult.ProfileRedirect, 'Spotify unexpectedly redirected the profile request. No credential was forwarded.'],
  [EEnrollmentResult.ProfileResponse, 'Spotify’s profile response did not include an account identifier.'],
  [EEnrollmentResult.AccountMismatch, 'This is not the Spotify account already enrolled with the Worker.'],
  [EEnrollmentResult.Storage, 'The Worker could not save the Spotify grant securely.'],
  [EEnrollmentResult.Unexpected, 'The Worker encountered an unexpected enrollment error.'],
]);

function enrollmentResult(request: Request): Response {
  const status = new URL(request.url).searchParams.get('status') ?? '';
  const message = enrollmentMessages.get(status) ?? 'No enrollment result was provided.';
  return html(`<title>Spotify enrollment result</title><h1>${message}</h1>
    ${[EEnrollmentResult.Connected, EEnrollmentResult.WriteConnected, EEnrollmentResult.LibraryConnected].includes(status as EEnrollmentResult)
      ? '' : `<p><a href="${enrollPath}">Restart enrollment</a>.</p>`}`);
}

function createSpotifyClient(env: IEnv, hosted?: IHostedClient): SpotifyClient {
  let remaining = hosted ? maxObjectSubrequests : maxSubrequests;
  const end = Date.now() + maxToolTimeMs;
  const vault = () => env.SPOTIFY_VAULT.getByName(owner);
  const reserve = () => {
    if (remaining <= 0 || Date.now() >= end) throw new Error('Hosted Spotify request budget exceeded. Use a smaller request.');
    remaining--;
  };
  return new SpotifyClient({
    clientId: env.SPOTIFY_CLIENT_ID ?? '', clientSecret: '', refreshToken: '',
    redirectUri: env.MCP_ORIGIN + callbackPath,
  }, {
    tokenProvider: {
      getAccessToken: () => {
        // Reserve for a possible network refresh even if the vault serves a cached token.
        reserve();
        return hosted?.access ? hosted.access() : vault().access();
      },
      invalidateAccessToken: token => vault().rejectAccess(token),
    },
    fetch: async (input, init) => {
      reserve();
      const method = init?.method ?? 'GET';
      const url = new URL(String(input));
      const isWrite = method !== 'GET';
      if (url.origin !== 'https://api.spotify.com' ||
          (isWrite && (!['POST', 'PUT', 'DELETE'].includes(method) || !hosted?.allowWrite?.(url, method, init?.body)))) {
        throw new Error('This Spotify request is outside the hosted tool policy.');
      }
      const signal = AbortSignal.any([
        AbortSignal.timeout(Math.max(1, end - Date.now())),
        ...(init?.signal ? [init.signal] : []),
      ]);
      if (isWrite) hosted?.note?.('unknown');
      const response = await fetch(input, { ...init, redirect: 'manual', signal });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw new Error('Spotify unexpectedly redirected the request.');
      }
      if (hosted && !response.ok) {
        const { status } = response;
        if (status === 401 || status === 403) hosted.note?.('spotify_auth');
        else if (status === 429) hosted.note?.('rate_limited');
        else if (status < 500) hosted.note?.('spotify_rejected');
        const retryAfter = response.headers.get('Retry-After');
        await response.body?.cancel();
        return new Response(null, {
          status, statusText: 'Hosted Spotify request rejected',
          headers: retryAfter === null ? undefined : { 'Retry-After': retryAfter },
        });
      }
      if (isWrite && url.pathname.endsWith('/items')) {
        const result = await response.json<{ snapshot_id?: unknown }>();
        if (typeof result?.snapshot_id !== 'string' || !result.snapshot_id || result.snapshot_id.length > 256) {
          throw new Error(unknownWrite);
        }
        hosted?.note?.('written');
        return Response.json({ snapshot_id: result.snapshot_id }, { status: response.status });
      }
      if (isWrite && url.pathname === '/v1/me/playlists') {
        const result = await response.json<{ id?: unknown; public?: unknown }>();
        const id = spotifyIdSchema.safeParse(result?.id);
        if (!id.success || result.public !== false) throw new Error(unknownWrite);
        hosted?.created?.(id.data);
        hosted?.note?.('written');
        return Response.json(result, { status: response.status });
      }
      if (isWrite) {
        await response.body?.cancel();
        hosted?.note?.('written');
        return new Response(null, { status: response.status });
      }
      return response;
    },
    timeoutMs: 4_000,
    maxRateLimitRetries: 0,
    maxServerErrorRetries: 0,
    retryUnauthorizedWrites: false,
  });
}

async function handleMcp(request: Request, env: IEnv, ctx: ExecutionContext): Promise<Response> {
  if (new URL(request.url).pathname !== '/mcp') return new Response(null, { status: 404 });
  const auth = (ctx as OAuthResourceContext<unknown>).auth;
  const key = env.OWNER_KEY;
  if (!isStrongKey(key) || auth?.userId !== owner || ctx.props !== ownerGrant(key)) {
    return new Response(null, {
      status: 401,
      headers: { 'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${env.MCP_ORIGIN}/.well-known/oauth-protected-resource/mcp"` },
    });
  }
  if (!auth.scope.includes(ownerScope)) return insufficientScope(auth, [ownerScope]);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  const binding = env.HOSTED_PLAYLIST_MUTATION;
  const mode = playlistWriteMode(env);
  const bodyLimit = binding && mode !== 'off' && auth.scope.includes(playlistManageScope) ? maxCoverBodySize : maxBodySize;
  if (Number(request.headers.get('Content-Length')) > bodyLimit) return new Response(null, { status: 413 });
  const reader = request.body?.getReader();
  let size = 0;
  const decoder = new TextDecoder();
  let body = '';
  if (reader) {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > bodyLimit) {
        await reader.cancel();
        return new Response(null, { status: 413 });
      }
      body += decoder.decode(chunk.value, { stream: true });
    }
    body += decoder.decode();
  }
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON.' } }, { status: 400 });
  }
  if (Array.isArray(message)) {
    return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one MCP message per request.' } }, { status: 400 });
  }

  const method = typeof message === 'object' && message !== null && 'method' in message ? message.method : undefined;
  const params = typeof message === 'object' && message !== null && 'params' in message ? message.params : undefined;
  const call = method === 'tools/call' && typeof params === 'object' && params !== null ? params : undefined;
  const name = call && 'name' in call && typeof call.name === 'string' ? call.name : '';
  const args = call && 'arguments' in call && typeof call.arguments === 'object' && call.arguments !== null ? call.arguments : {};
  const fixture = env.PLAYLIST_MUTATION;
  if (size > maxBodySize && name !== 'set_playlist_cover') return new Response(null, { status: 413 });
  const policy = hostedToolPolicy(name);
  const recMode = recommendationModeForClient(env, auth.clientId);
  const recV3Mode = recommendationV3ModeForClient(env, auth.clientId);
  if (policy === 'recommendation') {
    // ChatGPT can supply a tool argument without custom transport headers. An old test
    // prompt must never become a live write after this same OAuth client is promoted.
    const validMode = recMode === 'canary' ? 'canary' in args && args.canary === true : !('canary' in args);
    if (!validMode) return new Response(null, { status: 412 });
  }
  if (policy === 'recommendation-v3') {
    if (!recV3Mode) return new Response(null, { status: 412 });
    const validV3Mode = recV3Mode === 'canary' ? 'canary' in args && args.canary === true : !('canary' in args);
    if (!validV3Mode) return new Response(null, { status: 412 });
  }
  const active = policy && binding && toolEnabled(policy, mode) &&
    (policy !== 'recommendation' || recMode) &&
    (policy !== 'recommendation-v3' || recV3Mode);
  if (active && requiredScopes[policy].some(scope => !auth.scope.includes(scope))) {
    return insufficientScope(auth, [ownerScope, ...requiredScopes[policy]]);
  }
  if (active && binding && name === 'pick_drive_podcast') {
    return runMcp(request, message, createSpotifyClient(env), {
      enabledTools: [name], registerHostTools: context => registerDrive(context,
        input => binding.getByName('owner-drive-picker').drivePicker(input)),
    });
  }
  const scans = name === 'get_playlist_items' && 'all' in args && args.all === true ||
    name === 'list_my_playlists' && ('ownedOnly' in args && args.ownedOnly === true || 'nameFilter' in args);
  const useFixture = name === mutationTool ? fixture : undefined;
  const legacyVisible = fixture || (binding && mode !== 'off' && auth.scope.includes(playlistWriteScope))
    ? [...tools, mutationTool] : tools;
  const listBinding = method === 'tools/list' ? binding : undefined;
  if (listBinding || useFixture || (active && (scans || !tools.some(tool => tool === name)))) {
    const probeId = crypto.randomUUID();
    const headers: [string, string][] = [];
    for (const name of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) {
      const value = request.headers.get(name);
      if (value !== null) headers.push([name, value]);
    }
    if (useFixture) {
      console.log({ event: 'playlist_cpu_poc', stage: 'worker', probeId });
      const rpcRequest = new Request(env.MCP_ORIGIN + '/mcp', { method: 'POST', headers });
      return useFixture.getByName(owner).addPlaylistItems(rpcRequest, message, probeId);
    }
    if (listBinding) {
      const visible = [
        ...(auth.scope.includes(libraryReadScope) ? ['pick_drive_podcast'] : []),
        ...BASE_READ_TOOLS,
        ...(auth.scope.includes(libraryReadScope) ? LIBRARY_READ_TOOLS : []),
        ...(auth.scope.includes(libraryReadScope) && recMode ? RECOMMENDATION_TOOLS : []),
        ...(auth.scope.includes(libraryReadScope) && recV3Mode ? RECOMMENDATION_V3_TOOLS : []),
        ...(mode === 'owned' && requiredScopes['library-write'].every(scope => auth.scope.includes(scope)) ? LIBRARY_WRITE_TOOLS : []),
        ...(auth.scope.includes(playbackControlScope) ? PLAYBACK_CONTROL_TOOLS : []),
        ...(mode !== 'off' && auth.scope.includes(playlistWriteScope) ? [mutationTool] : []),
        ...(mode !== 'off' && auth.scope.includes(playlistManageScope) ? PLAYLIST_EDIT_TOOLS : []),
        ...(mode === 'owned' && auth.scope.includes(playlistManageScope) ? PLAYLIST_CREATE_TOOLS : []),
      ];
      try {
        const result = await listBinding.getByName('read-tools').listTools(visible, headers, message, recMode, recV3Mode);
        return new Response(result.body || null, { status: result.status, headers: result.headers });
      } catch {
        // During rollout the object can still be running the previous version.
        return runMcp(request, message, createSpotifyClient(env), { enabledTools: legacyVisible, readOnlyTools });
      }
    }
    const playlist = spotifyIdSchema.safeParse('playlistId' in args ? args.playlistId : undefined);
    const rec = policy === 'recommendation' ? recMode : undefined;
    const recV3 = policy === 'recommendation-v3' ? recV3Mode : undefined;
    const bucket = rec ? (rec === 'canary' ? 'personal-recommendations-canary' : 'personal-recommendations') :
      recV3 ? (recV3 === 'canary' ? 'recommendation-v3-canary' : 'recommendation-v3') :
      policy === 'playlist-create' ? 'create-playlist' : policy === 'library-write' ? 'library' :
      policy === 'playlist-add' || policy === 'playlist-edit' ? playlist.success ? playlist.data : 'invalid-playlist' : 'read-' + name;
    const event = rec ? 'recommendation' : recV3 ? 'recommendation_v3' :
      policy?.startsWith('playlist-') ? 'playlist_write' :
      policy === 'library-write' ? 'library_write' : 'spotify_read';
    const firstCall = rec ? recommendationIsolateId === undefined : undefined;
    const isolateId = rec ? (recommendationIsolateId ??= crypto.randomUUID()) : undefined;
    console.log({ event, stage: 'worker', probeId, tool: name, ...(rec && { mode: rec, isolateId, firstCall }), ...(recV3 && { mode: recV3 }) });
    try {
      const stub = binding!.getByName(bucket);
      const result = name === mutationTool
        ? await stub.addPlaylistItems(headers, message, probeId)
        : rec ? await stub.runRecommendation(name, headers, message, probeId, rec)
          : recV3 ? await stub.runRecommendationV3(name, headers, message, probeId, recV3)
            : await stub.runTool(name, headers, message, probeId);
      return new Response(result.body || null, { status: result.status, headers: result.headers });
    } catch {
      const error = rec || recV3 ? 'The hosted recommendation call could not complete.' :
        event === 'spotify_read' ? 'The hosted Spotify read could not complete. Try again.' : unknownWrite;
      console.warn({ event, stage: 'worker_result', probeId, tool: name, outcome: 'rpc_unknown' });
      const id = typeof message === 'object' && message !== null && 'id' in message ? message.id : null;
      if (typeof id === 'number' || typeof id === 'string') {
        return Response.json({ jsonrpc: '2.0', id, result: errorResult(error) });
      }
      return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: error } }, { status: 500 });
    }
  }

  return runMcp(request, message, createSpotifyClient(env), {
    enabledTools: method === 'tools/list' ? legacyVisible : tools,
    readOnlyTools,
    guardTool: (name, args) => {
      const unbounded = typeof args === 'object' && args !== null && (
        name === 'get_playlist_items' && 'all' in args && args.all === true ||
        name === 'list_my_playlists' && (
          'ownedOnly' in args && args.ownedOnly === true ||
          'nameFilter' in args && typeof args.nameFilter === 'string'
        )
      );
      if (unbounded) return {
        isError: true,
        content: [{ type: 'text', text: 'The hosted Worker supports one page per request. Use limit/offset without a full scan or filter.' }],
      };
    },
  });
}

async function runMcp(
  request: Request, message: unknown, spotify: SpotifyClient, options: Parameters<typeof createMcpCore>[1],
): Promise<Response> {
  const server = createMcpCore(spotify, options);
  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request, { parsedBody: message });
  } finally {
    await server.close();
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.origin !== env.MCP_ORIGIN) return new Response(null, { status: 404 });
    if (url.pathname === '/observer/music' || url.pathname === '/observer/music/queue') {
      const picker = env.HOSTED_PLAYLIST_MUTATION?.getByName('owner-music-picker');
      return url.pathname.endsWith('/queue')
        ? androidMusicQueue(request, env.OWNER_KEY, picker && (args => picker.queueMusic(args)))
        : androidMusic(request, env.OWNER_KEY, picker && (args => picker.musicPicker(args)));
    }
    if (url.pathname === '/observer/drive/saved') {
      const picker = env.HOSTED_PLAYLIST_MUTATION?.getByName('owner-drive-picker');
      return androidSaveEpisode(request, env.OWNER_KEY, picker && (pick => picker.saveDriveEpisode(pick)));
    }
    if (url.pathname === '/observer/drive') {
      const picker = env.HOSTED_PLAYLIST_MUTATION?.getByName('owner-drive-picker');
      return androidDrive(request, env.OWNER_KEY, picker && (args => picker.drivePicker(args)), playlistWriteMode(env) === 'owned');
    }
    if (url.pathname === trialPath || url.pathname.startsWith(trialPath + '/')) {
      const backend = isStrongKey(env.OWNER_KEY)
        ? env.HOSTED_PLAYLIST_MUTATION?.getByName('personal-recommendations') : undefined;
      try { return await handleTrialWeb(request, env.MCP_ORIGIN, env, backend); }
      catch { return Response.json({ error: 'Trial app unavailable.' }, { status: 503, headers: { 'Cache-Control': 'no-store' } }); }
    }
    const origin = request.headers.get('Origin');
    if (url.pathname === '/mcp' && origin !== null && origin !== env.MCP_ORIGIN) return new Response(null, { status: 403 });
    const provider = new OAuthProvider<IEnv>({
      apiRoute: '/mcp',
      apiHandler: { fetch: handleMcp },
      defaultHandler: {
        fetch: (req, bindings) => {
          switch (new URL(req.url).pathname) {
            case '/authorize': return authorizeOwner(
              req, bindings.OAUTH_PROVIDER, bindings.MCP_ORIGIN, bindings.OWNER_KEY, !!liveMutationBinding(bindings),
              !!bindings.HOSTED_PLAYLIST_MUTATION, !!bindings.HOSTED_PLAYLIST_MUTATION && playlistWriteMode(bindings) === 'owned',
              !!bindings.HOSTED_PLAYLIST_MUTATION,
            );
            case enrollPath: return enroll(req, bindings);
            case callbackPath: return finishEnrollment(req, bindings);
            case resultPath: return enrollmentResult(req);
            default: return new Response(null, { status: 404 });
          }
        },
      },
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [ownerScope, 'offline_access', ...(env.HOSTED_PLAYLIST_MUTATION
        ? [playlistWriteScope, playlistManageScope, libraryReadScope, libraryWriteScope, playbackControlScope] : [])],
      requiredScopes: [ownerScope],
      resourceMetadata: {
        resource: `${env.MCP_ORIGIN}/mcp`,
        authorization_servers: [env.MCP_ORIGIN],
        resource_name: liveMutationBinding(env) ? 'Spotify Curator' : 'Spotify Curator (read only)',
      },
      accessTokenTTL: 3600,
      refreshTokenTTL: 30 * 24 * 3600,
    });
    const response = await provider.fetch(request, env, ctx);
    const uncached = new Response(response.body, response);
    uncached.headers.set('Cache-Control', 'no-store');
    const consentPage = (url.pathname === '/authorize' || url.pathname === enrollPath) && request.method === 'GET' &&
      response.headers.get('Content-Type')?.startsWith('text/html');
    // Preserve the browser's same-origin POST Origin without forwarding the query.
    uncached.headers.set('Referrer-Policy', consentPage ? 'strict-origin' : 'no-referrer');
    return uncached;
  },
} satisfies ExportedHandler<IEnv>;
