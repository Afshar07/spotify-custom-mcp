// Cloudflare Worker / Edge adapter for the portable V3 Adaptive Listening Engine.
// Zero Node-only dependencies: safe to import inside Cloudflare Workers and Durable Objects.

import {
  parseEngineProfileV3,
  rankMusicCandidates,
  rankPodcastCandidates,
  summarizeTasteProfile,
  type IEngineProfileV3,
  type IMusicCandidate,
  type IMusicRecommendationRequest,
  type IMusicRecommendationResult,
  type IPodcastCandidate,
  type IPodcastRecommendationRequest,
  type IPodcastRecommendationResult,
  type ITasteProfileSummary,
} from '../src/recommendation/v3/index.js';

export interface IWorkerV3MusicInput extends Omit<IMusicRecommendationRequest, 'candidates'> {
  candidates: IMusicCandidate[];
}

export interface IWorkerV3PodcastInput extends Omit<IPodcastRecommendationRequest, 'candidates'> {
  candidates: IPodcastCandidate[];
}

/**
 * Validates an untrusted JSON payload (e.g. from R2 or Durable Object storage)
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
