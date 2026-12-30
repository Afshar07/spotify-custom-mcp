// Read-only MCP tools powered by the V3 Adaptive Listening Engine (Music + Podcasts).
// Never mutates Spotify playback, queue, library, or playlists.

import { z } from 'zod';
import type { ISpotifyTrack } from '../models/spotify.js';
import { ingestListeningPaths } from '../recommendation/v3/ingest.js';
import { rankMusicCandidates } from '../recommendation/v3/music-ranker.js';
import { fetchPodcastCandidates } from '../recommendation/v3/podcast-fetcher.js';
import { rankPodcastCandidates } from '../recommendation/v3/podcast-ranker.js';
import { buildEngineProfileV3, summarizeTasteProfile } from '../recommendation/v3/profile-io.js';
import { EngineProfileStore } from '../recommendation/v3/profile-store.js';
import type {
  IEngineProfileV3,
  IMusicCandidate,
  IMusicInteraction,
  IMusicSessionEvent,
  TPodcastRankingStrategy,
  TPodcastReleaseRange,
} from '../recommendation/v3/types.js';
import type { SpotifyClient } from '../spotify.js';
import { errorResult, jsonResult, type IToolContext } from './shared.js';

function trackToCandidate(track: ISpotifyTrack, source: string, queryHint?: number): IMusicCandidate {
  const artistNames = (track.artists ?? []).map((a) => a.name).filter(Boolean);
  return {
    uri: track.uri,
    isrc: track.external_ids?.isrc,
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

/**
 * Builds a lightweight fallback profile from live Spotify recent plays when no local
 * historical V3 profile has been built yet, so recommendation tools work out of the box.
 */
function buildLiveFallbackProfile(recentPlays: IMusicSessionEvent[], timeZone: string): IEngineProfileV3 {
  const interactions: IMusicInteraction[] = recentPlays
    .filter((p) => Boolean(p.uri && p.artist))
    .map((p) => ({
      timestampMs: p.playedAtMs,
      uri: p.uri!,
      title: p.title,
      artist: p.artist,
      artists: p.artists,
      isrc: p.isrc,
      recordingDurationMs: p.durationMs,
      msPlayed: 180_000,
      reasonEnd: 'trackdone',
      source: 'live',
    }));
  return buildEngineProfileV3(interactions, [], { timeZone });
}

async function gatherLiveMusicContext(
  spotify: SpotifyClient,
): Promise<{
  recentPlays: IMusicSessionEvent[];
  currentlyPlayingUri?: string;
  warnings: string[];
}> {
  const warnings: string[] = [];
  const recentPlays: IMusicSessionEvent[] = [];
  let currentlyPlayingUri: string | undefined;

  const [recentResult, playingResult] = await Promise.allSettled([
    spotify.getRecentlyPlayed({ limit: 20 }),
    spotify.getCurrentlyPlaying(),
  ]);

  if (recentResult.status === 'fulfilled') {
    for (const entry of recentResult.value.items ?? []) {
      const track = entry.track;
      if (!track || !track.uri) continue;
      const playedAtMs = Date.parse(entry.played_at);
      const artistNames = (track.artists ?? []).map((a) => a.name).filter(Boolean);
      recentPlays.push({
        uri: track.uri,
        isrc: track.external_ids?.isrc,
        durationMs: track.duration_ms,
        title: track.name,
        artist: artistNames[0] ?? '',
        artists: artistNames,
        playedAtMs: Number.isFinite(playedAtMs) ? playedAtMs : Date.now(),
        signal: 0.85,
      });
    }
  } else {
    const err = recentResult.reason;
    warnings.push(`Could not read recently played: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (playingResult.status === 'fulfilled') {
    const playing = playingResult.value;
    const item = playing?.item;
    if (item && item.uri?.startsWith('spotify:track:')) {
      currentlyPlayingUri = item.uri;
      const trackItem = item as ISpotifyTrack;
      const artistNames = (trackItem.artists ?? []).map((a) => a.name).filter(Boolean);
      recentPlays.unshift({
        uri: trackItem.uri,
        isrc: trackItem.external_ids?.isrc,
        durationMs: trackItem.duration_ms,
        title: trackItem.name,
        artist: artistNames[0] ?? '',
        artists: artistNames,
        playedAtMs: playing?.timestamp ?? Date.now(),
        signal: 0.92,
      });
    }
  } else {
    const err = playingResult.reason;
    warnings.push(`Could not read currently playing: ${err instanceof Error ? err.message : String(err)}`);
  }

  return { recentPlays, currentlyPlayingUri, warnings };
}

async function fetchSavedTracks(
  spotify: SpotifyClient,
): Promise<{ tracks: ISpotifyTrack[]; warning?: string }> {
  const tracks: ISpotifyTrack[] = [];
  const collectPage = (items?: Array<{ track?: ISpotifyTrack | null }>): void => {
    for (const row of items ?? []) {
      if (row.track && row.track.uri?.startsWith('spotify:track:')) {
        tracks.push(row.track);
      }
    }
  };

  let page0;
  try {
    page0 = await spotify.getSavedTracks({ limit: 50, offset: 0 });
  } catch (err) {
    return {
      tracks,
      warning: `Could not read saved tracks: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  collectPage(page0.items);
  if (!page0.next || (page0.items?.length ?? 0) !== 50) {
    return { tracks };
  }

  const remainingOffsets = typeof page0.total === 'number' && page0.total <= 100 ? [50] : [50, 100];
  const remainingResults = await Promise.allSettled(
    remainingOffsets.map((offset) => spotify.getSavedTracks({ limit: 50, offset })),
  );

  for (const res of remainingResults) {
    if (res.status === 'rejected') {
      const err = res.reason;
      return {
        tracks,
        warning: `Could not read saved tracks: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    collectPage(res.value.items);
    if (!res.value.next || (res.value.items?.length ?? 0) < 50) break;
  }

  return { tracks };
}

export function registerRecommendationTools(
  { registerTool, spotify }: IToolContext,
  profileStore: EngineProfileStore,
): void {
  // ---- 1. recommend_music -------------------------------------------------
  registerTool(
    'recommend_music',
    {
      description:
        'Generate deterministic, explainable V3 music recommendations combining your trained listening profile (multi-horizon Bayesian taste, co-listening graph, Markov transitions, circadian curves, forgotten favorites) with live Spotify playback and session shift detection. Read-only: never modifies playback or playlists.',
      inputSchema: {
        mode: z
          .enum(['adaptive', 'session_flow', 'rediscover', 'explore', 'deep_cuts'])
          .default('adaptive'),
        limit: z.number().int().min(1).max(50).default(15),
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
    },
    async (args) => {
      try {
        const storedProfile = await profileStore.load();
        const warnings: string[] = [];

        const wantPlaylist = Boolean(args.playlistId) || args.sourcePool === 'playlist';
        const wantLibrary = args.sourcePool === 'auto' || args.sourcePool === 'library';
        const wantHistory = args.sourcePool === 'auto' || args.sourcePool === 'history';
        const wantSearch = Boolean(args.vibeQuery) || args.sourcePool === 'search';

        // Launch all independent Spotify reads concurrently in Wave 1
        // (saved tracks page 1 & 2 follow in Wave 2 only if page 0 confirms more items).
        const [liveResult, playlistResult, libraryResult, searchResult] = await Promise.all([
          args.includeLiveContext ? gatherLiveMusicContext(spotify) : Promise.resolve(null),
          wantPlaylist && args.playlistId
            ? spotify
                .getPlaylistItems(args.playlistId, { limit: 100 })
                .then((page) => ({ page, warning: undefined as string | undefined }))
                .catch((err) => ({
                  page: undefined,
                  warning: `Could not read playlist ${args.playlistId}: ${err instanceof Error ? err.message : String(err)}`,
                }))
            : Promise.resolve(null),
          wantLibrary ? fetchSavedTracks(spotify) : Promise.resolve(null),
          wantSearch && args.vibeQuery
            ? spotify
                .searchTracks(args.vibeQuery, 10)
                .then((found) => ({ found, warning: undefined as string | undefined }))
                .catch((err) => ({
                  found: undefined,
                  warning: `Search failed for "${args.vibeQuery}": ${err instanceof Error ? err.message : String(err)}`,
                }))
            : Promise.resolve(null),
        ]);

        let recentPlays: IMusicSessionEvent[] = [];
        let currentlyPlayingUri: string | undefined;
        if (liveResult) {
          recentPlays = liveResult.recentPlays;
          currentlyPlayingUri = liveResult.currentlyPlayingUri;
          warnings.push(...liveResult.warnings);
        }

        const timeZone = args.timeZone ?? storedProfile?.timeZone ?? 'UTC';
        const profile = storedProfile ?? buildLiveFallbackProfile(recentPlays, timeZone);
        if (!storedProfile) {
          warnings.push(
            'No compiled V3 profile found on disk; running in live-session fallback mode. Run build_recommendation_profile for full multi-year graph & cluster personalization.',
          );
        }

        // Assemble candidate pool in deterministic source order
        const candidateMap = new Map<string, IMusicCandidate>();
        const addCandidate = (c: IMusicCandidate): void => {
          if (c.uri && !candidateMap.has(c.uri)) {
            candidateMap.set(c.uri, c);
          }
        };

        if (playlistResult) {
          if (playlistResult.page) {
            for (const row of playlistResult.page.items ?? []) {
              const t = row.item ?? row.track;
              if (t && t.uri?.startsWith('spotify:track:')) {
                addCandidate(trackToCandidate(t, 'playlist'));
              }
            }
          }
          if (playlistResult.warning) warnings.push(playlistResult.warning);
        }

        if (libraryResult) {
          for (const track of libraryResult.tracks) {
            addCandidate(trackToCandidate(track, 'library'));
          }
          if (libraryResult.warning) warnings.push(libraryResult.warning);
        }

        if (searchResult) {
          if (searchResult.found) {
            for (let i = 0; i < searchResult.found.length; i += 1) {
              const t = searchResult.found[i]!;
              if (t.uri?.startsWith('spotify:track:')) {
                addCandidate(trackToCandidate(t, 'search', 1 - i * 0.06));
              }
            }
          }
          if (searchResult.warning) warnings.push(searchResult.warning);
        }

        // Seed additional candidates from profile (especially forgotten favorites & high-affinity tracks)
        if (wantHistory && storedProfile) {
          for (const uri of storedProfile.music.forgottenFavoriteUris.slice(0, 200)) {
            const t = storedProfile.music.tracks[uri];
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
          const topHistTracks = Object.values(storedProfile.music.tracks)
            .filter((t) => t.acceptedCount >= 2)
            .sort((a, b) => b.horizons.shortWeight * 3 + b.horizons.longWeight - (a.horizons.shortWeight * 3 + a.horizons.longWeight))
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
          profileLoaded: Boolean(storedProfile),
          profileAsOfIso: storedProfile ? new Date(storedProfile.asOfMs).toISOString() : null,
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
          note: 'Read-only V3 adaptive music recommendations. No playback or playlist was modified.',
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // ---- 2. recommend_podcasts ----------------------------------------------
  registerTool(
    'recommend_podcasts',
    {
      description:
        'Generate deterministic, explainable podcast episode recommendations combining your trained podcast profile (defaulting to the validated 90-day decayed show-hours baseline, with opt-in v3_adaptive multi-signal mode) with live Spotify saved shows and authoritative Spotify resume_point verification. Read-only.',
      inputSchema: {
        mode: z.enum(['auto', 'resume', 'fresh', 'discovery', 'commute']).default('auto'),
        rankingStrategy: z
          .enum(['decayed_show_hours_90d', 'v3_adaptive'])
          .default('decayed_show_hours_90d'),
        limit: z.number().int().min(1).max(30).default(10),
        budgetMinutes: z.number().min(5).max(240).optional(),
        topicQuery: z.string().max(200).optional(),
        releaseRange: z.enum(['any', 'month', 'two_months']).default('any'),
        excludeCompleted: z.boolean().default(true),
        maxPerShow: z.number().int().min(1).max(5).optional(),
        maxShowsToScan: z.number().int().min(1).max(25).default(12),
        episodesPerShow: z.number().int().min(1).max(15).default(5),
        timeZone: z.string().max(64).optional(),
      },
    },
    async (args) => {
      try {
        const storedProfile = await profileStore.load();
        const warnings: string[] = [];
        const timeZone = args.timeZone ?? storedProfile?.timeZone ?? 'UTC';
        const profile = storedProfile ?? buildEngineProfileV3([], [], { timeZone });

        if (!storedProfile) {
          warnings.push(
            'No compiled V3 profile found on disk; ranking live Spotify shows/episodes with baseline signals. Run build_recommendation_profile for full multi-session history & bilingual topic personalization.',
          );
        }

        const fetched = await fetchPodcastCandidates(profile, spotify, {
          mode: args.mode,
          topicQuery: args.topicQuery,
          maxShowsToScan: args.maxShowsToScan,
          episodesPerShow: args.episodesPerShow,
          maxVerifyCalls: 12,
          maxHistoricalToVerify: storedProfile ? 8 : 0,
        });
        warnings.push(...fetched.warnings);

        const result = rankPodcastCandidates(profile, {
          candidates: fetched.candidates,
          mode: args.mode,
          rankingStrategy: args.rankingStrategy as TPodcastRankingStrategy,
          limit: args.limit,
          budgetMinutes: args.budgetMinutes,
          topicQuery: args.topicQuery,
          releaseRange: args.releaseRange as TPodcastReleaseRange,
          excludeCompleted: args.excludeCompleted,
          maxPerShow: args.maxPerShow,
          timeZone,
        });

        return jsonResult({
          profileLoaded: Boolean(storedProfile),
          profileAsOfIso: storedProfile ? new Date(storedProfile.asOfMs).toISOString() : null,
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
          note: 'Read-only V3 adaptive podcast recommendations. Live Spotify resume_point is authoritative. No playback or library was modified.',
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // ---- 3. inspect_taste_profile -------------------------------------------
  registerTool(
    'inspect_taste_profile',
    {
      description:
        'Inspect the compiled local V3 listening taste profile: latent music taste clusters, top & surging artists, forgotten favorites, circadian peak hours, loyal & surging podcast shows, in-progress episodes, and learned bilingual podcast topics. Read-only.',
      inputSchema: {
        topN: z.number().int().min(3).max(20).default(8),
      },
    },
    async ({ topN }) => {
      try {
        const profile = await profileStore.load();
        if (!profile) {
          return jsonResult({
            loaded: false,
            profilePath: profileStore.getPath(),
            message:
              'No compiled V3 taste profile exists yet. Run build_recommendation_profile with your local listening history directory or `npm run engine:build`.',
          });
        }
        return jsonResult({
          loaded: true,
          profilePath: profileStore.getPath(),
          ...summarizeTasteProfile(profile, topN),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  // ---- 4. build_recommendation_profile ------------------------------------
  registerTool(
    'build_recommendation_profile',
    {
      description:
        'Compile and save a local V3 adaptive recommendation profile (music + podcasts) from one or more local listening history directories (Spotify Extended Streaming History JSONs and/or TSV snapshot exports). Writes only to the local profile file; never calls Spotify.',
      inputSchema: {
        inputPaths: z.array(z.string().min(1).max(500)).min(1).max(5),
        timeZone: z.string().min(1).max(64).default('UTC'),
      },
    },
    async ({ inputPaths, timeZone }) => {
      try {
        const dataset = await ingestListeningPaths(inputPaths);
        const profile = buildEngineProfileV3(dataset.music, dataset.podcast, { timeZone });
        const saved = await profileStore.save(profile, { enforceWorkerLimit: true });
        return jsonResult({
          status: 'built',
          profilePath: saved.path,
          profileBytes: saved.bytes,
          profileSize: saved.size,
          ingestion: {
            sourcesReadCount: dataset.summary.sourcesRead.length,
            archiveMusicCount: dataset.summary.archiveMusicCount,
            observerMusicCount: dataset.summary.observerMusicCount,
            archivePodcastCount: dataset.summary.archivePodcastCount,
            observerPodcastCount: dataset.summary.observerPodcastCount,
            skippedRows: dataset.summary.skippedRows,
            failureReasons: dataset.summary.failureReasons,
          },
          summary: summarizeTasteProfile(profile, 5),
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
