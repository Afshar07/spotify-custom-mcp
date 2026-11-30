import { z } from 'zod';
import {
  NO_ACTIVE_DEVICE_NOTE,
  isNoActiveDeviceError,
  normalizeDevices,
  normalizePlayback,
  normalizeQueue,
} from '../services/playback.js';
import { executePlaybackCommand } from '../services/playback-control.js';
import { spotifyEpisodeUriSchema, spotifyTrackUriSchema } from '../utils/uri.js';
import { errorResult, jsonResult, type IToolContext } from './shared.js';

const CONTROL_ACTIONS = [
  'play', 'pause', 'next', 'previous', 'seek',
  'set_volume', 'set_repeat', 'set_shuffle', 'transfer', 'queue_add',
] as const;

const CONTROL_URI = /^spotify:(?:album|artist|playlist):[A-Za-z0-9]+$/;

export function registerPlaybackTools({ registerTool, spotify }: IToolContext): void {
  registerTool(
    'get_playback_state',
    {
      description:
        'Get current playback: item, progress, duration, active device, playback context, shuffle and repeat. Returns available:false when Spotify reports no active playback. Requires the user-read-playback-state scope.',
      inputSchema: {},
    },
    async () => {
      try {
        return jsonResult(normalizePlayback(await spotify.getPlaybackState()));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerTool(
    'get_currently_playing',
    {
      description:
        'Get the item currently playing with progress, duration, context, device, shuffle and repeat. Returns available:false when nothing is playing. Requires only the user-read-currently-playing scope, unlike get_playback_state.',
      inputSchema: {},
    },
    async () => {
      try {
        return jsonResult(normalizePlayback(await spotify.getCurrentlyPlaying()));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerTool(
    'get_playback_queue',
    {
      description:
        'Get the user\'s Spotify queue: the item playing now plus the upcoming items. Returns available:false with a reason when no device is active. Requires the user-read-currently-playing and user-read-playback-state scopes.',
      inputSchema: {},
    },
    async () => {
      try {
        return jsonResult(normalizeQueue(await spotify.getPlaybackQueue()));
      } catch (error) {
        if (isNoActiveDeviceError(error)) {
          return jsonResult({
            available: false,
            reason: 'no_active_device',
            detail: NO_ACTIVE_DEVICE_NOTE,
            queueCount: 0,
            queue: [],
          });
        }
        return errorResult(error);
      }
    },
  );

  registerTool(
    'get_available_devices',
    {
      description:
        'List Spotify Connect devices, including which one is active, its type and volume. Returns an empty list when Spotify reports no devices; some device models are not listed by Spotify. Requires the user-read-playback-state scope.',
      inputSchema: {},
    },
    async () => {
      try {
        return jsonResult(normalizeDevices(await spotify.getAvailableDevices()));
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  registerTool(
    'control_playback',
    {
      description:
        'Control Spotify playback immediately: play/resume, pause, next, previous, seek, volume, repeat, shuffle, transfer to a device, or add a track/episode to the queue. Requires Spotify Premium and the user-modify-playback-state scope. This changes playback; there is no dry run. Without deviceId the active device is targeted; Spotify returns 404 when no device is active and 403 when the device is restricted or the account is not Premium.',
      inputSchema: {
        action: z.enum(CONTROL_ACTIONS),
        deviceId: z.string().min(1).max(128).optional().describe('Spotify Connect device ID; defaults to the active device'),
        contextUri: z.string().regex(CONTROL_URI).optional().describe('Spotify album, artist or playlist URI for action "play"'),
        uris: z.array(spotifyTrackUriSchema).min(1).max(100).optional().describe('Track URIs for action "play" (not episodes)'),
        offsetPosition: z.number().int().min(0).optional().describe('Zero-based item position in an album or playlist context'),
        positionMs: z.number().int().min(0).optional().describe('Start or seek position in milliseconds'),
        volumePercent: z.number().int().min(0).max(100).optional().describe('Required for action "set_volume"'),
        repeatState: z.enum(['off', 'track', 'context']).optional().describe('Required for action "set_repeat"'),
        shuffleState: z.boolean().optional().describe('Required for action "set_shuffle"'),
        play: z.boolean().optional().describe('For action "transfer": start playback on the new device'),
        queueUri: z.union([spotifyTrackUriSchema, spotifyEpisodeUriSchema]).optional().describe('Required for action "queue_add"'),
      },
    },
    async (input) => {
      try {
        return jsonResult(await executePlaybackCommand(spotify, input));
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
