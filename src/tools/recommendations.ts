// Read-only MCP tools powered by the V3 Adaptive Listening Engine (Music + Podcasts).
// Never mutates Spotify playback, queue, library, or playlists.

import { z } from 'zod';
import type { ISpotifyEpisode, ISpotifyShow } from '../models/podcast.js';
import type { ISpotifyTrack } from '../models/spotify.js';
import { ingestListeningPaths } from '../recommendation/v3/ingest.js';
import { rankMusicCandidates } from '../recommendation/v3/music-ranker.js';
import { rankPodcastCandidates } from '../recommendation/v3/podcast-ranker.js';
import { buildEngineProfileV3, summarizeTasteProfile } from '../recommendation/v3/profile-io.js';
import { EngineProfileStore } from '../recommendation/v3/profile-store.js';
import type {
  IEngineProfileV3,
  IMusicCandidate,
  IMusicInteraction,
  IMusicSessionEvent,
  IPodcastCandidate,
  TPodcastReleaseRange,
} from '../recommendation/v3/types.js';
import type { SpotifyClient } from '../spotify.js';
import { errorResult, jsonResult, type IToolContext } from './shared.js';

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

const SPOTIFY_EPISODE_URI_RE = /^spotify:episode:([A-Za-z0-9]{22})$/;

function extractEpisodeId(uri: string): string | null {
  const m = SPOTIFY_EPISODE_URI_RE.exec(uri);
  return m ? m[1]! : null;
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

  try {
    const recent = await spotify.getRecentlyPlayed({ limit: 20 });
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
    const playing = await spotify.getCurrentlyPlaying();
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

  return { recentPlays, currentlyPlayingUri, warnings };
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
        const storedProfile = profileStore.load();
        const warnings: string[] = [];
        let recentPlays: IMusicSessionEvent[] = [];
        let currentlyPlayingUri: string | undefined;

        if (args.includeLiveContext) {
          const live = await gatherLiveMusicContext(spotify);
          recentPlays = live.recentPlays;
          currentlyPlayingUri = live.currentlyPlayingUri;
          warnings.push(...live.warnings);
        }

        const timeZone = args.timeZone ?? storedProfile?.timeZone ?? 'UTC';
        const profile = storedProfile ?? buildLiveFallbackProfile(recentPlays, timeZone);
        if (!storedProfile) {
          warnings.push(
            'No compiled V3 profile found on disk; running in live-session fallback mode. Run build_recommendation_profile for full multi-year graph & cluster personalization.',
          );
        }

        // Assemble candidate pool from selected sources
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
            const page = await spotify.getPlaylistItems(args.playlistId, { limit: 100 });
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
            // Pull up to 150 saved tracks (3 pages) for rich live candidate coverage
            for (let pageIdx = 0; pageIdx < 3; pageIdx += 1) {
              const saved = await spotify.getSavedTracks({ limit: 50, offset: pageIdx * 50 });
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
            const found = await spotify.searchTracks(args.vibeQuery, 10);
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
        'Generate deterministic, explainable V3 podcast episode recommendations combining your trained multi-session podcast profile (show loyalty, binge momentum, show co-listening graph, bilingual Persian+English topic affinity, circadian curves) with live Spotify saved shows, resume points, and optional topic search. Read-only.',
      inputSchema: {
        mode: z.enum(['auto', 'resume', 'fresh', 'discovery', 'commute']).default('auto'),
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
        const storedProfile = profileStore.load();
        const warnings: string[] = [];
        const timeZone = args.timeZone ?? storedProfile?.timeZone ?? 'UTC';
        const profile = storedProfile ?? buildEngineProfileV3([], [], { timeZone });

        if (!storedProfile) {
          warnings.push(
            'No compiled V3 profile found on disk; ranking live Spotify shows/episodes with baseline signals. Run build_recommendation_profile for full multi-session history & bilingual topic personalization.',
          );
        }

        const candidateMap = new Map<string, IPodcastCandidate>();
        const addEp = (ep: IPodcastCandidate): void => {
          if (ep.uri && !candidateMap.has(ep.uri)) {
            candidateMap.set(ep.uri, ep);
          }
        };

        // 1. Saved episodes (often user-queued / bookmarked)
        try {
          const savedEps = await spotify.getSavedEpisodes({ limit: 30 });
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

        // 2. Saved shows -> recent episodes (including live resume_point!)
        try {
          const savedShows = await spotify.getSavedShows({ limit: Math.min(50, args.maxShowsToScan * 2) });
          const shows = (savedShows.items ?? [])
            .map((item) => item.show)
            .filter((s): s is ISpotifyShow => Boolean(s && s.id))
            .slice(0, args.maxShowsToScan);

          for (const show of shows) {
            try {
              const eps = await spotify.getShowEpisodes(show.id, {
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

        // 3. Optional live Spotify episode search for topic queries or discovery mode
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
            const searched = await spotify.searchEpisodes(searchQuery, { limit: 10 });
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
                  resolved = await spotify.getEpisode(ep.id);
                } catch {
                  // Keep unverified search item; ranker preserves uncertainty via progressSource='unknown'
                }
              }
              addEp(episodeToCandidate(resolved, undefined, { source: 'search' }));
            }
          } catch (err) {
            warnings.push(`Episode search failed for "${searchQuery}": ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        // 4. Verify historical in-progress episodes against live Spotify `resume_point` before surfacing.
        // NEVER return an unverified historical in-progress episode as an active resume recommendation.
        let unverifiedHistoricalOmitted = 0;
        if (storedProfile && (args.mode === 'resume' || args.mode === 'auto')) {
          const inProg = Object.values(storedProfile.podcast.episodes)
            .filter((e) => e.status === 'in_progress')
            .sort((a, b) => b.lastPlayedMs - a.lastPlayedMs)
            .slice(0, 8);
          for (const ep of inProg) {
            if (candidateMap.has(ep.uri)) continue;
            const episodeId = extractEpisodeId(ep.uri);
            if (!episodeId) {
              unverifiedHistoricalOmitted += 1;
              continue;
            }
            try {
              const liveEp = await spotify.getEpisode(episodeId);
              if (typeof liveEp?.resume_point?.fully_played !== 'boolean') {
                unverifiedHistoricalOmitted += 1;
                continue;
              }
              if (liveEp.resume_point.fully_played === true) {
                // Spotify confirms finished since historical snapshot — do not surface.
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
        const profile = profileStore.load();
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
        const dataset = ingestListeningPaths(inputPaths);
        const profile = buildEngineProfileV3(dataset.music, dataset.podcast, { timeZone });
        const saved = profileStore.save(profile);
        return jsonResult({
          status: 'built',
          profilePath: saved.path,
          profileBytes: saved.bytes,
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
