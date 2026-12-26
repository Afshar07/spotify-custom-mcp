// Cloudflare Worker / Edge adapter & hosted MCP tool registration for the
// portable V3 Adaptive Listening Engine.
// Zero Node-only dependencies: safe to import inside Cloudflare Workers and Durable Objects.

import { z } from 'zod';
import type { ISpotifyEpisode, ISpotifyShow } from '../src/models/podcast.js';
import type { ISpotifyTrack } from '../src/models/spotify.js';
import {
  parseEngineProfileV3,
  rankMusicCandidates,
  rankPodcastCandidates,
  summarizeTasteProfile,
  type IEngineProfileV3,
  type IMusicCandidate,
  type IMusicRecommendationRequest,
  type IMusicRecommendationResult,
  type IMusicSessionEvent,
  type IPodcastCandidate,
  type IPodcastRecommendationRequest,
  type IPodcastRecommendationResult,
  type ITasteProfileSummary,
  type TPodcastReleaseRange,
} from '../src/recommendation/v3/index.js';
import { errorResult, jsonResult, type IToolContext } from '../src/tools/shared.js';
import type { TRecommendationMode } from './recommendation-storage.js';

export interface IWorkerV3MusicInput extends Omit<IMusicRecommendationRequest, 'candidates'> {
  candidates: IMusicCandidate[];
}

export interface IWorkerV3PodcastInput extends Omit<IPodcastRecommendationRequest, 'candidates'> {
  candidates: IPodcastCandidate[];
}

/**
 * Validates an untrusted JSON payload (e.g. from R2, private storage, or Durable Object storage)
 * and prepares an in-memory V3 engine instance for fast sub-millisecond Edge scoring.
 */
export class WorkerEngineV3 {
  private readonly profile: IEngineProfileV3;

  public constructor(rawProfileJson: unknown) {
    this.profile = parseEngineProfileV3(rawProfileJson);
  }

  public getProfile(): IEngineProfileV3 {
    return this.profile;
  }

  public summarize(topN = 8): ITasteProfileSummary {
    return summarizeTasteProfile(this.profile, topN);
  }

  public recommendMusic(input: IWorkerV3MusicInput): IMusicRecommendationResult {
    return rankMusicCandidates(this.profile, input);
  }

  public recommendPodcasts(input: IWorkerV3PodcastInput): IPodcastRecommendationResult {
    return rankPodcastCandidates(this.profile, input);
  }
}

export function createWorkerEngineV3(rawProfileJson: unknown): WorkerEngineV3 {
  return new WorkerEngineV3(rawProfileJson);
}

const SPOTIFY_EPISODE_URI_RE = /^spotify:episode:([A-Za-z0-9]{22})$/;

function extractEpisodeId(uri: string): string | null {
  const m = SPOTIFY_EPISODE_URI_RE.exec(uri);
  return m ? m[1]! : null;
}

function trackToCandidate(track: ISpotifyTrack, source: string, queryHint?: number): IMusicCandidate {
  const artistNames = (track.artists ?? []).map((a) => a.name).filter(Boolean);
  return {
    uri: track.uri,
    title: track.name,
    artist: artistNames[0] ?? '',
    artists: artistNames,
    album: track.album?.name ?? '',
    durationMs: track.duration_ms,
    releaseDate: track.album?.release_date,
    explicit: track.explicit,
    url: track.external_urls?.spotify,
    source,
    ...(queryHint !== undefined ? { queryHint } : {}),
  };
}

function episodeToCandidate(
  episode: ISpotifyEpisode,
  fallbackShow: ISpotifyShow | undefined,
  opts: { isSavedShow?: boolean; isSavedEpisode?: boolean; source: string },
): IPodcastCandidate {
  const show = episode.show ?? fallbackShow;
  return {
    uri: episode.uri,
    title: episode.name,
    showName: show?.name ?? 'Unknown Show',
    showUri: show?.uri,
    description: episode.description ?? undefined,
    durationMs: episode.duration_ms,
    releaseDate: episode.release_date,
    releaseDatePrecision:
      episode.release_date_precision === 'day' ||
      episode.release_date_precision === 'month' ||
      episode.release_date_precision === 'year'
        ? episode.release_date_precision
        : undefined,
    explicit: episode.explicit,
    url: episode.external_urls?.spotify,
    fullyPlayed: episode.resume_point?.fully_played ?? null,
    resumePositionMs: episode.resume_point?.resume_position_ms ?? null,
    isSavedShow: opts.isSavedShow,
    isSavedEpisode: opts.isSavedEpisode,
    source: opts.source,
  };
}

/**
 * Registers the read-only hosted V3 recommendation tools (`recommend_music`,
 * `recommend_podcasts`, `inspect_taste_profile`) inside the Cloudflare Worker DO.
 *
 * Strictly fail-closed:
 * - Always verifies & loads the digest-pinned private V3 profile BEFORE calling Spotify.
 * - Never writes to Spotify playback, queue, library, or playlists.
 * - Verifies historical in-progress podcast episodes against live Spotify `resume_point`
 *   before surfacing them.
 */
export function registerHostedRecommendationV3Tools(
  ctx: IToolContext,
  mode: TRecommendationMode,
  loadProfile?: () => Promise<IEngineProfileV3>,
): void {
  const canaryInput: Record<string, z.ZodLiteral<true>> = {};
  const canaryPrefix = mode === 'canary' ? 'Verification only. Pass canary=true on every call. ' : '';
  if (mode === 'canary') {
    canaryInput.canary = z
      .literal(true)
      .describe('Required for this verification-only canary call.');
  }

  // ---- 1. recommend_music -------------------------------------------------
  ctx.registerTool(
    'recommend_music',
    {
      description:
        canaryPrefix +
        'Generate deterministic, explainable V3 music recommendations combining your private verified listening profile with live Spotify context. Read-only: never modifies playback or playlists.',
      inputSchema: {
        ...canaryInput,
        mode: z
          .enum(['adaptive', 'session_flow', 'rediscover', 'explore', 'deep_cuts'])
          .default('adaptive'),
        limit: z.number().int().min(1).max(30).default(15),
        vibeQuery: z.string().max(200).optional(),
        seedArtists: z.array(z.string().min(1).max(120)).max(10).optional(),
        playlistId: z.string().min(1).max(100).optional(),
        sourcePool: z
          .enum(['auto', 'library', 'history', 'playlist', 'search'])
          .default('auto'),
        maxPerArtist: z.number().int().min(1).max(5).optional(),
        diversityLambda: z.number().min(0.3).max(1.0).optional(),
        timeZone: z.string().max(64).optional(),
        includeLiveContext: z.boolean().default(true),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (args) => {
      if (!loadProfile) return errorResult('Hosted V3 recommendation engine is unavailable.');
      try {
        // Fail closed on private profile verification before calling Spotify.
        const profile = await loadProfile();
        const warnings: string[] = [];
        const recentPlays: IMusicSessionEvent[] = [];
        let currentlyPlayingUri: string | undefined;

        if (args.includeLiveContext) {
          try {
            const recent = await ctx.spotify.getRecentlyPlayed({ limit: 20 });
            for (const entry of recent.items ?? []) {
              const track = entry.track;
              if (!track || !track.uri) continue;
              const playedAtMs = Date.parse(entry.played_at);
              const artistNames = (track.artists ?? []).map((a) => a.name).filter(Boolean);
              recentPlays.push({
                uri: track.uri,
                title: track.name,
                artist: artistNames[0] ?? '',
                artists: artistNames,
                playedAtMs: Number.isFinite(playedAtMs) ? playedAtMs : Date.now(),
                signal: 0.85,
              });
            }
          } catch (err) {
            warnings.push(`Could not read recently played: ${err instanceof Error ? err.message : String(err)}`);
          }

          try {
            const playing = await ctx.spotify.getCurrentlyPlaying();
            const item = playing?.item;
            if (item && item.uri?.startsWith('spotify:track:')) {
              currentlyPlayingUri = item.uri;
              const trackItem = item as ISpotifyTrack;
              const artistNames = (trackItem.artists ?? []).map((a) => a.name).filter(Boolean);
              recentPlays.unshift({
                uri: trackItem.uri,
                title: trackItem.name,
                artist: artistNames[0] ?? '',
                artists: artistNames,
                playedAtMs: playing?.timestamp ?? Date.now(),
                signal: 0.92,
              });
            }
          } catch (err) {
            warnings.push(`Could not read currently playing: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        const candidateMap = new Map<string, IMusicCandidate>();
        const addCandidate = (c: IMusicCandidate): void => {
          if (c.uri && !candidateMap.has(c.uri)) {
            candidateMap.set(c.uri, c);
          }
        };

        const wantPlaylist = Boolean(args.playlistId) || args.sourcePool === 'playlist';
        const wantLibrary = args.sourcePool === 'auto' || args.sourcePool === 'library';
        const wantHistory = args.sourcePool === 'auto' || args.sourcePool === 'history';
        const wantSearch = Boolean(args.vibeQuery) || args.sourcePool === 'search';

        if (wantPlaylist && args.playlistId) {
          try {
            const page = await ctx.spotify.getPlaylistItems(args.playlistId, { limit: 100 });
            for (const row of page.items ?? []) {
              const t = row.item ?? row.track;
              if (t && t.uri?.startsWith('spotify:track:')) {
                addCandidate(trackToCandidate(t, 'playlist'));
              }
            }
          } catch (err) {
            warnings.push(`Could not read playlist ${args.playlistId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        if (wantLibrary) {
          try {
            for (let pageIdx = 0; pageIdx < 3; pageIdx += 1) {
              const saved = await ctx.spotify.getSavedTracks({ limit: 50, offset: pageIdx * 50 });
              for (const row of saved.items ?? []) {
                if (row.track && row.track.uri?.startsWith('spotify:track:')) {
                  addCandidate(trackToCandidate(row.track, 'library'));
                }
              }
              if (!saved.next || (saved.items?.length ?? 0) < 50) break;
            }
          } catch (err) {
            warnings.push(`Could not read saved tracks: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        if (wantSearch && args.vibeQuery) {
          try {
            const found = await ctx.spotify.searchTracks(args.vibeQuery, 10);
            for (let i = 0; i < found.length; i += 1) {
              const t = found[i]!;
              if (t.uri?.startsWith('spotify:track:')) {
                addCandidate(trackToCandidate(t, 'search', 1 - i * 0.06));
              }
            }
          } catch (err) {
            warnings.push(`Search failed for "${args.vibeQuery}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        if (wantHistory) {
          for (const uri of profile.music.forgottenFavoriteUris.slice(0, 200)) {
            const t = profile.music.tracks[uri];
            if (!t) continue;
            addCandidate({
              uri: t.uri,
              title: t.title,
              artist: t.artist,
              album: t.album,
              durationMs: t.durationMs,
              source: 'history_rediscover',
            });
          }
          const topHistTracks = Object.values(profile.music.tracks)
            .filter((t) => t.acceptedCount >= 2)
            .sort(
              (a, b) =>
                b.horizons.shortWeight * 3 +
                b.horizons.longWeight -
                (a.horizons.shortWeight * 3 + a.horizons.longWeight),
            )
            .slice(0, 600);
          for (const t of topHistTracks) {
            addCandidate({
              uri: t.uri,
              title: t.title,
              artist: t.artist,
              album: t.album,
              durationMs: t.durationMs,
              source: 'history',
            });
          }
        }

        const timeZone = args.timeZone ?? profile.timeZone ?? 'UTC';
        const result = rankMusicCandidates(profile, {
          candidates: [...candidateMap.values()],
          mode: args.mode,
          limit: args.limit,
          timeZone,
          recentPlays,
          currentlyPlayingUri,
          seedArtists: args.seedArtists,
          vibeQuery: args.vibeQuery,
          maxPerArtist: args.maxPerArtist,
          diversityLambda: args.diversityLambda,
        });

        return jsonResult({
          profileLoaded: true,
          profileAsOfIso: new Date(profile.asOfMs).toISOString(),
          ...result,
          recommendations: result.recommendations.map((r) => ({
            rank: r.rank,
            uri: r.candidate.uri,
            title: r.candidate.title,
            artist: r.candidate.artist,
            album: r.candidate.album,
            source: r.candidate.source,
            cluster: r.clusterLabel,
            banditArm: r.banditArm,
            score: r.score,
            primaryReason: r.primaryReason,
            reasons: r.reasons,
            breakdown: r.breakdown,
          })),
          ...(warnings.length > 0 ? { warnings } : {}),
          note: 'Read-only hosted V3 adaptive music recommendations. No playback or playlist was modified.',
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // ---- 2. recommend_podcasts ----------------------------------------------
  ctx.registerTool(
    'recommend_podcasts',
    {
      description:
        canaryPrefix +
        'Generate deterministic, explainable V3 podcast episode recommendations combining your private verified listening profile with live Spotify saved shows and authoritative Spotify resume_point status. Read-only.',
      inputSchema: {
        ...canaryInput,
        mode: z.enum(['auto', 'resume', 'fresh', 'discovery', 'commute']).default('auto'),
        limit: z.number().int().min(1).max(20).default(10),
        budgetMinutes: z.number().min(5).max(240).optional(),
        topicQuery: z.string().max(200).optional(),
        releaseRange: z.enum(['any', 'month', 'two_months']).default('any'),
        excludeCompleted: z.boolean().default(true),
        maxPerShow: z.number().int().min(1).max(5).optional(),
        maxShowsToScan: z.number().int().min(1).max(10).default(8),
        episodesPerShow: z.number().int().min(1).max(10).default(5),
        timeZone: z.string().max(64).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (args) => {
      if (!loadProfile) return errorResult('Hosted V3 recommendation engine is unavailable.');
      try {
        // Fail closed on private profile verification before calling Spotify.
        const profile = await loadProfile();
        const warnings: string[] = [];
        const timeZone = args.timeZone ?? profile.timeZone ?? 'UTC';
        const candidateMap = new Map<string, IPodcastCandidate>();
        const addEp = (ep: IPodcastCandidate): void => {
          if (ep.uri && !candidateMap.has(ep.uri)) {
            candidateMap.set(ep.uri, ep);
          }
        };

        // 1. Saved episodes
        try {
          const savedEps = await ctx.spotify.getSavedEpisodes({ limit: 30 });
          for (const row of savedEps.items ?? []) {
            if (row.episode && row.episode.uri) {
              addEp(
                episodeToCandidate(row.episode, undefined, {
                  isSavedEpisode: true,
                  source: 'saved_episodes',
                }),
              );
            }
          }
        } catch (err) {
          warnings.push(`Could not read saved episodes: ${err instanceof Error ? err.message : String(err)}`);
        }

        // 2. Saved shows -> recent episodes with live resume_point
        try {
          const savedShows = await ctx.spotify.getSavedShows({ limit: Math.min(50, args.maxShowsToScan * 2) });
          const shows = (savedShows.items ?? [])
            .map((item) => item.show)
            .filter((s): s is ISpotifyShow => Boolean(s && s.id))
            .slice(0, args.maxShowsToScan);

          for (const show of shows) {
            try {
              const eps = await ctx.spotify.getShowEpisodes(show.id, {
                limit: args.episodesPerShow,
                requirePlaybackPosition: false,
              });
              for (const ep of eps.items ?? []) {
                if (ep && ep.uri) {
                  addEp(
                    episodeToCandidate(ep, show, {
                      isSavedShow: true,
                      source: 'saved_show',
                    }),
                  );
                }
              }
            } catch (err) {
              warnings.push(`Skipped show "${show.name}": ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        } catch (err) {
          warnings.push(`Could not read saved shows: ${err instanceof Error ? err.message : String(err)}`);
        }

        // 3. Optional live Spotify episode search (verify up to 4 items lacking resume_point)
        const searchQuery =
          args.topicQuery?.trim() ||
          (args.mode === 'discovery'
            ? Object.values(profile.podcast.topicVocabulary)
                .sort((a, b) => b.weight - a.weight)
                .slice(0, 3)
                .map((t) => t.term)
                .join(' ')
            : '');

        if (searchQuery) {
          try {
            const searched = await ctx.spotify.searchEpisodes(searchQuery, { limit: 10 });
            let verifiedSearchCount = 0;
            for (const ep of searched.items ?? []) {
              if (!ep || !ep.uri) continue;
              let resolved = ep;
              if (
                typeof ep.resume_point?.fully_played !== 'boolean' &&
                ep.id &&
                verifiedSearchCount < 4
              ) {
                verifiedSearchCount += 1;
                try {
                  resolved = await ctx.spotify.getEpisode(ep.id);
                } catch {
                  // Preserve uncertainty via progressSource='unknown'
                }
              }
              addEp(episodeToCandidate(resolved, undefined, { source: 'search' }));
            }
          } catch (err) {
            warnings.push(`Episode search failed for "${searchQuery}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        // 4. Live-verify historical in-progress episodes against Spotify resume_point before surfacing
        let unverifiedHistoricalOmitted = 0;
        if (args.mode === 'resume' || args.mode === 'auto') {
          const inProg = Object.values(profile.podcast.episodes)
            .filter((e) => e.status === 'in_progress')
            .sort((a, b) => b.lastPlayedMs - a.lastPlayedMs)
            .slice(0, 6);
          for (const ep of inProg) {
            if (candidateMap.has(ep.uri)) continue;
            const episodeId = extractEpisodeId(ep.uri);
            if (!episodeId) {
              unverifiedHistoricalOmitted += 1;
              continue;
            }
            try {
              const liveEp = await ctx.spotify.getEpisode(episodeId);
              if (typeof liveEp?.resume_point?.fully_played !== 'boolean') {
                unverifiedHistoricalOmitted += 1;
                continue;
              }
              if (liveEp.resume_point.fully_played === true) {
                continue;
              }
              addEp(
                episodeToCandidate(liveEp, undefined, {
                  source: 'history_in_progress_verified',
                }),
              );
            } catch {
              unverifiedHistoricalOmitted += 1;
            }
          }
        }
        if (unverifiedHistoricalOmitted > 0) {
          warnings.push(
            `Omitted ${unverifiedHistoricalOmitted} historical in-progress episode(s) because live Spotify resume_point could not be verified.`,
          );
        }

        const result = rankPodcastCandidates(profile, {
          candidates: [...candidateMap.values()],
          mode: args.mode,
          limit: args.limit,
          budgetMinutes: args.budgetMinutes,
          topicQuery: args.topicQuery,
          releaseRange: args.releaseRange as TPodcastReleaseRange,
          excludeCompleted: args.excludeCompleted,
          maxPerShow: args.maxPerShow,
          timeZone,
        });

        return jsonResult({
          profileLoaded: true,
          profileAsOfIso: new Date(profile.asOfMs).toISOString(),
          ...result,
          recommendations: result.recommendations.map((r) => ({
            rank: r.rank,
            uri: r.candidate.uri,
            title: r.candidate.title,
            showName: r.candidate.showName,
            releaseDate: r.candidate.releaseDate,
            durationMinutes: r.candidate.durationMs ? Math.round(r.candidate.durationMs / 60_000) : null,
            remainingMinutes: r.remainingMinutes,
            episodeStatus: r.episodeStatus,
            progressSource: r.progressSource,
            verifiedWithSpotify: r.verifiedWithSpotify,
            ...(r.rewindDetected ? { rewindDetected: true } : {}),
            completionPercent: r.completionPercent,
            bucket: r.bucket,
            source: r.candidate.source,
            score: r.score,
            primaryReason: r.primaryReason,
            reasons: r.reasons,
            breakdown: r.breakdown,
          })),
          ...(warnings.length > 0 ? { warnings } : {}),
          note: 'Read-only hosted V3 adaptive podcast recommendations. Live Spotify resume_point is authoritative. No playback or library was modified.',
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // ---- 3. inspect_taste_profile -------------------------------------------
  ctx.registerTool(
    'inspect_taste_profile',
    {
      description:
        canaryPrefix +
        'Inspect the private verified V3 listening taste profile: latent music taste clusters, top & surging artists, forgotten favorites, circadian peak hours, loyal & surging podcast shows, and learned bilingual podcast topics. Read-only.',
      inputSchema: {
        ...canaryInput,
        topN: z.number().int().min(3).max(20).default(8),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ topN }) => {
      if (!loadProfile) return errorResult('Hosted V3 recommendation engine is unavailable.');
      try {
        const profile = await loadProfile();
        return jsonResult({
          loaded: true,
          ...summarizeTasteProfile(profile, topN),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
