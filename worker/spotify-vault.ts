import { DurableObject } from 'cloudflare:workers';
import { createHash, randomBytes } from 'node:crypto';
import type { ITokenGrant } from '../src/models/auth.js';
import {
  SCOPE_CURRENTLY_PLAYING, SCOPE_IMAGE_UPLOAD, SCOPE_LIBRARY_MODIFY, SCOPE_LIBRARY_READ,
  SCOPE_MODIFY_PLAYBACK, SCOPE_PLAYBACK_POSITION, SCOPE_PLAYBACK_STATE, SCOPE_PLAYLIST_MODIFY_PRIVATE,
  SCOPE_PLAYLIST_MODIFY_PUBLIC, SCOPE_PLAYLIST_READ_COLLABORATIVE, SCOPE_PLAYLIST_READ_PRIVATE,
  SCOPE_RECENTLY_PLAYED, SCOPE_TOP_READ,
} from '../src/scopes.js';
import { isStrongKey, ownerGrant } from './owner-oauth.js';
import { playlistWriteMode, type IPlaylistWriteVars } from './playlist-write-mode.js';

const readScopes = [
  SCOPE_PLAYLIST_READ_PRIVATE, SCOPE_PLAYLIST_READ_COLLABORATIVE, SCOPE_RECENTLY_PLAYED,
  SCOPE_PLAYBACK_STATE, SCOPE_CURRENTLY_PLAYING,
];
export type TLibraryConsent = 'read' | 'write';

function enrollmentScopes(write: boolean, library?: TLibraryConsent, cover = false, control = false): string[] {
  return [
    ...readScopes,
    ...(write ? [SCOPE_PLAYLIST_MODIFY_PRIVATE] : []),
    ...(cover ? [SCOPE_IMAGE_UPLOAD] : []),
    ...(library ? [SCOPE_LIBRARY_READ, SCOPE_TOP_READ, SCOPE_PLAYBACK_POSITION] : []),
    ...(library === 'write' ? [SCOPE_LIBRARY_MODIFY] : []),
    ...(control ? [SCOPE_MODIFY_PLAYBACK] : []),
  ];
}

export interface ISpotifyVaultEnv extends IPlaylistWriteVars {
  MCP_ORIGIN: string;
  OWNER_KEY?: string;
  SPOTIFY_CLIENT_ID?: string;
  SPOTIFY_VAULT_KEY?: string;
}

interface IEnrollment {
  stateHash: string;
  verifier: string;
  ownerGrant: string;
  expires: number;
  write?: boolean;
  library?: TLibraryConsent;
  cover?: boolean;
  control?: boolean;
}

interface ISpotifyCredentials {
  refreshToken: string;
  scopes: string[];
  accountId: string;
  writeUserId?: string;
  library?: TLibraryConsent;
}

interface IEncryptedCredentials {
  iv: string;
  data: string;
}

interface ISpotifyTokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
}

interface IAccess {
  token: string;
  expiresAt: number;
  scopes: string[];
  writeUserId?: string;
  library?: TLibraryConsent;
}

interface IStartEnrollment {
  state: string;
  challenge: string;
  scopes: string[];
}

export interface ISpotifyWriteGrant extends ITokenGrant {
  userId: string;
}

export enum EEnrollmentResult {
  Connected = 'connected',
  WriteConnected = 'write-connected',
  LibraryConnected = 'library-connected',
  WriteUnavailable = 'write-unavailable',
  ReadEnrollmentRequired = 'read-enrollment-required',
  Expired = 'expired',
  Denied = 'denied',
  TokenExchange = 'token-exchange',
  TokenTransport = 'token-transport',
  TokenTimeout = 'token-timeout',
  TokenInvalidGrant = 'token-invalid-grant',
  TokenPkce = 'token-pkce',
  TokenRedirect = 'token-redirect',
  TokenClient = 'token-client',
  TokenForbidden = 'token-forbidden',
  TokenRateLimit = 'token-rate-limit',
  TokenUpstream = 'token-upstream',
  TokenResponse = 'token-response',
  MissingScopes = 'missing-scopes',
  PublicWriteScope = 'public-write-scope',
  Profile = 'profile',
  ProfileTransport = 'profile-transport',
  ProfileTimeout = 'profile-timeout',
  ProfileUnauthorized = 'profile-unauthorized',
  ProfileForbidden = 'profile-forbidden',
  ProfileRateLimit = 'profile-rate-limit',
  ProfileRedirect = 'profile-redirect',
  ProfileResponse = 'profile-response',
  AccountMismatch = 'account-mismatch',
  Storage = 'storage',
  Unexpected = 'unexpected',
}

export function isSpotifyConfigured(env: ISpotifyVaultEnv): boolean {
  return /^[a-f0-9]{32}$/.test(env.SPOTIFY_CLIENT_ID ?? '') && isStrongKey(env.SPOTIFY_VAULT_KEY);
}

const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const tokensUrl = 'https://accounts.spotify.com/api/token';
const callbackPath = '/spotify/callback';
export { callbackPath };
const enrollmentTtlMs = 10 * 60_000;
const requestTimeoutMs = 4000;

class SpotifyExchangeError extends Error {
  constructor(readonly reason: EEnrollmentResult) {
    super('Spotify authorization failed. Reconnect Spotify or try again later.');
  }
}

// The binding is private. Serialize refresh, invalidation, and enrollment per account.
// Do not hold blockConcurrencyWhile across a Spotify network request.
export class SpotifyVault extends DurableObject<ISpotifyVaultEnv> {
  private queue: Promise<void> = Promise.resolve();
  private cached?: IAccess;

  startEnrollment(write = false, library?: TLibraryConsent, cover = false, control = false): Promise<IStartEnrollment> {
    return this.serial(async () => {
      const key = this.env.OWNER_KEY;
      if (!isSpotifyConfigured(this.env) || !isStrongKey(key)) throw new Error('Spotify enrollment unavailable.');
      if (write && playlistWriteMode(this.env) === 'off') throw new Error('Spotify write enrollment is disabled.');
      if (library === 'write' && playlistWriteMode(this.env) !== 'owned') throw new Error('Spotify library write enrollment is disabled.');
      const verifier = randomBytes(32).toString('base64url');
      const state = randomBytes(32).toString('base64url');
      const pending: IEnrollment = {
        stateHash: hash(state), verifier, ownerGrant: ownerGrant(key), expires: Date.now() + enrollmentTtlMs,
        write, library, cover, control,
      };
      await this.ctx.storage.put('pending', pending);
      return { state, challenge: hash(verifier), scopes: enrollmentScopes(write, library, cover, control) };
    });
  }

  finishEnrollment(state: string, code: string): Promise<EEnrollmentResult> {
    return this.serial(async () => {
      const pending = await this.ctx.storage.get<IEnrollment>('pending');
      const key = this.env.OWNER_KEY;
      if (!pending || pending.expires < Date.now() || pending.stateHash !== hash(state) ||
          !isStrongKey(key) || pending.ownerGrant !== ownerGrant(key)) return EEnrollmentResult.Expired;
      await this.ctx.storage.delete('pending');
      const write = pending.write === true;
      const library = pending.library;
      if (write && playlistWriteMode(this.env) === 'off') return EEnrollmentResult.WriteUnavailable;
      if (library === 'write' && playlistWriteMode(this.env) !== 'owned') return EEnrollmentResult.WriteUnavailable;
      let existing: ISpotifyCredentials | undefined;
      try {
        existing = await this.loadCredentials();
      } catch {
        return EEnrollmentResult.Storage;
      }
      if ((write || library) && !existing) return EEnrollmentResult.ReadEnrollmentRequired;
      let data: ISpotifyTokenResponse;
      try {
        data = await this.exchange({
          grant_type: 'authorization_code', code, code_verifier: pending.verifier,
          redirect_uri: this.env.MCP_ORIGIN + callbackPath,
        });
      } catch (error) {
        return error instanceof SpotifyExchangeError ? error.reason : EEnrollmentResult.TokenExchange;
      }
      let access: IAccess;
      try {
        access = this.validateAccess(data);
      } catch {
        return EEnrollmentResult.TokenResponse;
      }
      if (typeof data.refresh_token !== 'string' || !data.refresh_token) return EEnrollmentResult.TokenResponse;
      if (!enrollmentScopes(write, library, pending.cover, pending.control).every(scope => access.scopes.includes(scope))) {
        return EEnrollmentResult.MissingScopes;
      }
      if (write && access.scopes.includes(SCOPE_PLAYLIST_MODIFY_PUBLIC)) return EEnrollmentResult.PublicWriteScope;

      const signal = AbortSignal.timeout(8000);
      let response: Response;
      try {
        response = await fetch('https://api.spotify.com/v1/me', {
          headers: { Authorization: `Bearer ${access.token}`, Accept: 'application/json' },
          redirect: 'manual',
          signal,
        });
      } catch {
        return signal.aborted ? EEnrollmentResult.ProfileTimeout : EEnrollmentResult.ProfileTransport;
      }
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 300 && response.status < 400) return EEnrollmentResult.ProfileRedirect;
        if (response.status === 401) return EEnrollmentResult.ProfileUnauthorized;
        if (response.status === 403) return EEnrollmentResult.ProfileForbidden;
        if (response.status === 429) return EEnrollmentResult.ProfileRateLimit;
        return EEnrollmentResult.Profile;
      }
      const profile = await response.json<{ account_id?: unknown; id?: unknown }>().catch(() => null);
      const userId = typeof profile?.id === 'string' ? profile.id : undefined;
      const stableAccountId = typeof profile?.account_id === 'string' ? profile.account_id : undefined;
      const accountId = stableAccountId || userId;
      if (!accountId || ((write || library) && !stableAccountId) || (write && !userId)) return EEnrollmentResult.ProfileResponse;
      if (existing && existing.accountId !== accountId) return EEnrollmentResult.AccountMismatch;
      const writeUserId = write ? userId : undefined;
      try {
        await this.saveCredentials({ accountId, refreshToken: data.refresh_token, scopes: access.scopes, writeUserId, library });
      } catch {
        return EEnrollmentResult.Storage;
      }
      this.cached = { ...access, writeUserId, library };
      return write ? EEnrollmentResult.WriteConnected : library ? EEnrollmentResult.LibraryConnected : EEnrollmentResult.Connected;
    });
  }

  access(): Promise<ITokenGrant> {
    return this.serial(async () => this.tokenGrant(await this.currentAccess()));
  }

  /** Hosted playback reads need both playback scopes granted during Spotify enrollment. */
  playbackAccess(): Promise<ITokenGrant> {
    return this.serial(async () => {
      const access = await this.currentAccess();
      if (!access.scopes.includes(SCOPE_PLAYBACK_STATE) || !access.scopes.includes(SCOPE_CURRENTLY_PLAYING)) {
        throw new Error('Spotify playback permission is missing. Reconnect Spotify with playback access.');
      }
      return this.tokenGrant(access);
    });
  }

  /** Hosted playback control needs the modify scope granted during Spotify enrollment. */
  playbackControlAccess(): Promise<ITokenGrant> {
    return this.serial(async () => {
      const access = await this.currentAccess();
      if (!access.scopes.includes(SCOPE_MODIFY_PLAYBACK)) {
        throw new Error('Spotify playback control permission is missing. Reconnect Spotify with playback control access.');
      }
      return this.tokenGrant(access);
    });
  }

  writeAccess(): Promise<ISpotifyWriteGrant> {
    return this.serial(async () => {
      if (playlistWriteMode(this.env) === 'off') throw new Error('Hosted playlist writes are disabled.');
      const access = await this.currentAccess();
      if (!access.writeUserId || !access.scopes.includes(SCOPE_PLAYLIST_MODIFY_PRIVATE)) {
        throw new Error('Spotify write permission is missing. Reconnect Spotify with playlist write access.');
      }
      if (access.scopes.includes(SCOPE_PLAYLIST_MODIFY_PUBLIC)) {
        throw new Error('The Spotify grant permits public playlist edits. Reconnect with private playlist write access.');
      }
      return { ...this.tokenGrant(access), userId: access.writeUserId };
    });
  }

  libraryAccess(write: boolean, requirePlaybackPosition = false): Promise<ITokenGrant> {
    return this.serial(async () => {
      if (write && playlistWriteMode(this.env) !== 'owned') throw new Error('Hosted library writes are disabled.');
      const access = await this.currentAccess();
      if (!access.library || !access.scopes.includes(SCOPE_LIBRARY_READ) ||
          (write && (access.library !== 'write' || !access.scopes.includes(SCOPE_LIBRARY_MODIFY)))) {
        throw new Error('Spotify library permission is missing. Reconnect Spotify with the corresponding library access.');
      }
      if (requirePlaybackPosition && !access.scopes.includes(SCOPE_PLAYBACK_POSITION)) {
        throw new Error('Spotify OAuth scope user-read-playback-position is missing. Re-enroll at /spotify/connect with library access to grant podcast listening progress.');
      }
      return this.tokenGrant(access);
    });
  }

  private async currentAccess(): Promise<IAccess> {
    if (!isSpotifyConfigured(this.env)) throw new Error('Spotify authorization is not configured.');
    if (this.cached && this.cached.expiresAt > Date.now() + 30_000) return this.cached;
    const existing = await this.loadCredentials();
    if (!existing) throw new Error('Spotify is not connected. Ask the owner to enroll Spotify in the Worker.');
    const data = await this.exchange({ grant_type: 'refresh_token', refresh_token: existing.refreshToken });
    const next = this.validateAccess(data, existing.scopes);
    const rotated = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : existing.refreshToken;
    if (rotated !== existing.refreshToken || next.scopes.join(' ') !== existing.scopes.join(' ')) {
      // Commit rotation before using the new access token.
      await this.saveCredentials({ ...existing, refreshToken: rotated, scopes: next.scopes });
    }
    this.cached = { ...next, writeUserId: existing.writeUserId, library: existing.library };
    return this.cached;
  }

  private tokenGrant(access: IAccess): ITokenGrant {
    return {
      accessToken: access.token,
      scopes: access.scopes,
      expiresInSeconds: Math.max(0, Math.floor((access.expiresAt - Date.now()) / 1000)),
    };
  }

  rejectAccess(token: string): Promise<void> {
    return this.serial(async () => {
      if (this.cached?.token === token) this.cached = undefined;
    });
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.queue.then(operation);
    this.queue = task.then(() => {}, () => {});
    return task;
  }

  private async exchange(params: Record<string, string>): Promise<ISpotifyTokenResponse> {
    const enrollment = params.grant_type === 'authorization_code';
    const signal = AbortSignal.timeout(enrollment ? 8000 : requestTimeoutMs);
    let response: Response;
    try {
      response = await fetch(tokensUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams({ ...params, client_id: this.env.SPOTIFY_CLIENT_ID! }).toString(),
        // Never forward the form or PKCE verifier to another origin. Keep an
        // upstream redirect visible as an HTTP response for diagnosis.
        redirect: 'manual',
        signal,
      });
    } catch (error) {
      if (enrollment && error instanceof Error) {
        const message = error.message;
        const details = [
          [/aborted|timeout/i, 'timeout'], [/certificate|tls|ssl/i, 'tls'],
          [/reset|closed|disconnected/i, 'connection-closed'], [/network|reach|connect/i, 'network'],
          [/dns|lookup|resolve/i, 'dns'], [/redirect/i, 'redirect'],
          [/header|invalid|cannot load/i, 'request'], [/subrequest|limit|exhaust/i, 'runtime-limit'],
          [/blocked|forbidden|denied|policy|restricted/i, 'policy'],
        ] as const;
        console.warn('Spotify token transport:', error.name, details.filter(([pattern]) => pattern.test(message)).map(([, kind]) => kind));
      }
      throw new SpotifyExchangeError(signal.aborted ? EEnrollmentResult.TokenTimeout : EEnrollmentResult.TokenTransport);
    }
    if (!response.ok) {
      if (enrollment && response.status === 400 && response.headers.get('Content-Type')?.includes('application/json')) {
        const details = await response.json<{ error?: unknown; error_description?: unknown }>().catch(() => null);
        // Match known categories only. Never return raw Spotify error text.
        const description = typeof details?.error_description === 'string' ? details.error_description : '';
        if (/code.verifier|code.challenge|pkce/i.test(description)) throw new SpotifyExchangeError(EEnrollmentResult.TokenPkce);
        if (/redirect.uri/i.test(description)) throw new SpotifyExchangeError(EEnrollmentResult.TokenRedirect);
        if (details?.error === 'invalid_client' || details?.error === 'unauthorized_client') {
          throw new SpotifyExchangeError(EEnrollmentResult.TokenClient);
        }
        if (details?.error === 'invalid_grant') throw new SpotifyExchangeError(EEnrollmentResult.TokenInvalidGrant);
        throw new SpotifyExchangeError(EEnrollmentResult.TokenExchange);
      }
      await response.body?.cancel();
      const reason = response.status === 401 ? EEnrollmentResult.TokenClient
        : response.status === 403 ? EEnrollmentResult.TokenForbidden
          : response.status === 429 ? EEnrollmentResult.TokenRateLimit
            : response.status >= 500 ? EEnrollmentResult.TokenUpstream : EEnrollmentResult.TokenExchange;
      throw new SpotifyExchangeError(reason);
    }
    return response.json<ISpotifyTokenResponse>().catch(() => {
      throw new SpotifyExchangeError(EEnrollmentResult.TokenResponse);
    });
  }

  private validateAccess(data: ISpotifyTokenResponse, fallback: string[] = []): IAccess {
    if (typeof data.access_token !== 'string' || !data.access_token ||
        typeof data.expires_in !== 'number' || !Number.isFinite(data.expires_in) || data.expires_in <= 0) {
      throw new Error('Spotify returned an invalid token response.');
    }
    const scopes = typeof data.scope === 'string' ? data.scope.split(/\s+/).filter(Boolean) : fallback;
    return { token: data.access_token, scopes, expiresAt: Date.now() + data.expires_in * 1000 };
  }

  private async encryptionKey(): Promise<CryptoKey> {
    const key = this.env.SPOTIFY_VAULT_KEY;
    if (!isStrongKey(key)) throw new Error('Spotify vault is not configured.');
    return crypto.subtle.importKey('raw', Buffer.from(key, 'hex'), 'AES-GCM', false, ['encrypt', 'decrypt']);
  }

  private async saveCredentials(value: ISpotifyCredentials): Promise<void> {
    const iv = randomBytes(12);
    const key = await this.encryptionKey();
    const data = await crypto.subtle.encrypt({
      name: 'AES-GCM', iv, additionalData: this.aad(),
    }, key, Buffer.from(JSON.stringify(value)));
    const encrypted: IEncryptedCredentials = { iv: iv.toString('base64url'), data: Buffer.from(data).toString('base64url') };
    await this.ctx.storage.put('credentials', encrypted);
  }

  private async loadCredentials(): Promise<ISpotifyCredentials | undefined> {
    const stored = await this.ctx.storage.get<IEncryptedCredentials>('credentials');
    if (!stored) return undefined;
    const key = await this.encryptionKey();
    const data = await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: Buffer.from(stored.iv, 'base64url'), additionalData: this.aad(),
    }, key, Buffer.from(stored.data, 'base64url'));
    return JSON.parse(Buffer.from(data).toString('utf8')) as ISpotifyCredentials;
  }

  private aad(): Buffer {
    return Buffer.from(`spotify-credentials/v1\0${this.env.SPOTIFY_CLIENT_ID}`);
  }
}
