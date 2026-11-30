import type {
  IPlaybackControlInput,
  IPlaybackControlResult,
  TPlaybackCommand,
} from '../models/player.js';
import type { SpotifyClient } from '../spotify.js';
import { isEpisodeUri, isTrackUri } from '../utils/uri.js';

const CONTEXT_URI = /^spotify:(?:album|artist|playlist):[A-Za-z0-9]+$/;
const OFFSET_CONTEXT_URI = /^spotify:(?:album|playlist):[A-Za-z0-9]+$/;

type TInputKey = keyof Omit<IPlaybackControlInput, 'action'>;

function rejectUnsupportedFields(
  action: string,
  input: IPlaybackControlInput,
  allowed: readonly TInputKey[],
): void {
  const extras = (Object.keys(input) as Array<keyof IPlaybackControlInput>)
    .filter((key) => key !== 'action' && input[key] !== undefined && !allowed.includes(key as TInputKey));
  if (extras.length > 0) {
    throw new Error(`Action "${action}" does not accept: ${extras.join(', ')}.`);
  }
}

function requireString(value: string | undefined, field: string): string {
  if (!value) {
    throw new Error(`Action requires "${field}".`);
  }
  return value;
}

function requireInteger(value: number | undefined, field: string, min = 0): number {
  if (value === undefined || !Number.isInteger(value) || value < min) {
    throw new Error(`"${field}" must be an integer greater than or equal to ${min}.`);
  }
  return value;
}

/** Validates the flat MCP input into a narrow, strongly typed command. */
export function parsePlaybackCommand(input: IPlaybackControlInput): TPlaybackCommand {
  switch (input.action) {
    case 'play': {
      rejectUnsupportedFields(input.action, input, [
        'deviceId', 'contextUri', 'uris', 'offsetPosition', 'positionMs',
      ]);
      if (input.contextUri && input.uris) {
        throw new Error('Action "play" accepts either contextUri or uris, not both.');
      }
      if (input.contextUri && !CONTEXT_URI.test(input.contextUri)) {
        throw new Error('"contextUri" must be a Spotify album, artist or playlist URI.');
      }
      if (input.uris) {
        if (input.uris.length < 1 || input.uris.length > 100) {
          throw new Error('"uris" must contain 1 to 100 track URIs.');
        }
        const invalid = input.uris.find((uri) => !isTrackUri(uri));
        if (invalid) {
          throw new Error(`"uris" contains a non-track URI: ${invalid}. Use queue_add for episodes.`);
        }
      }
      if (input.offsetPosition !== undefined) {
        const offset = requireInteger(input.offsetPosition, 'offsetPosition');
        if (!input.contextUri) {
          throw new Error('"offsetPosition" requires "contextUri".');
        }
        if (!OFFSET_CONTEXT_URI.test(input.contextUri)) {
          throw new Error('"offsetPosition" is only valid for a playlist or album context.');
        }
        if (offset < 0) {
          throw new Error('"offsetPosition" cannot be negative.');
        }
      }
      if (input.positionMs !== undefined) {
        requireInteger(input.positionMs, 'positionMs');
        if (!input.contextUri && !input.uris) {
          throw new Error('"positionMs" requires "contextUri" or "uris".');
        }
      }
      return {
        action: 'play',
        ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        ...(input.contextUri ? { contextUri: input.contextUri } : {}),
        ...(input.uris ? { uris: input.uris } : {}),
        ...(input.offsetPosition !== undefined ? { offsetPosition: input.offsetPosition } : {}),
        ...(input.positionMs !== undefined ? { positionMs: input.positionMs } : {}),
      };
    }
    case 'pause':
    case 'next':
    case 'previous':
      rejectUnsupportedFields(input.action, input, ['deviceId']);
      return {
        action: input.action,
        ...(input.deviceId ? { deviceId: input.deviceId } : {}),
      };
    case 'seek':
      rejectUnsupportedFields(input.action, input, ['deviceId', 'positionMs']);
      return {
        action: 'seek',
        ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        positionMs: requireInteger(input.positionMs, 'positionMs'),
      };
    case 'set_volume':
      rejectUnsupportedFields(input.action, input, ['deviceId', 'volumePercent']);
      {
        const volumePercent = requireInteger(input.volumePercent, 'volumePercent');
        if (volumePercent > 100) {
          throw new Error('"volumePercent" must be an integer from 0 to 100.');
        }
        return {
          action: 'set_volume',
          ...(input.deviceId ? { deviceId: input.deviceId } : {}),
          volumePercent,
        };
      }
    case 'set_repeat':
      rejectUnsupportedFields(input.action, input, ['deviceId', 'repeatState']);
      if (!input.repeatState) {
        throw new Error('Action "set_repeat" requires "repeatState".');
      }
      return {
        action: 'set_repeat',
        ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        repeatState: input.repeatState,
      };
    case 'set_shuffle':
      rejectUnsupportedFields(input.action, input, ['deviceId', 'shuffleState']);
      if (typeof input.shuffleState !== 'boolean') {
        throw new Error('Action "set_shuffle" requires boolean "shuffleState".');
      }
      return {
        action: 'set_shuffle',
        ...(input.deviceId ? { deviceId: input.deviceId } : {}),
        shuffleState: input.shuffleState,
      };
    case 'transfer':
      rejectUnsupportedFields(input.action, input, ['deviceId', 'play']);
      return {
        action: 'transfer',
        deviceId: requireString(input.deviceId, 'deviceId'),
        ...(typeof input.play === 'boolean' ? { play: input.play } : {}),
      };
    case 'queue_add':
      rejectUnsupportedFields(input.action, input, ['deviceId', 'queueUri']);
      {
        const uri = requireString(input.queueUri, 'queueUri');
        if (!isTrackUri(uri) && !isEpisodeUri(uri)) {
          throw new Error('"queueUri" must be a Spotify track or episode URI.');
        }
        return {
          action: 'queue_add',
          ...(input.deviceId ? { deviceId: input.deviceId } : {}),
          queueUri: uri,
        };
      }
    default: {
      const exhaustive: never = input.action;
      throw new Error(`Unsupported playback action: ${String(exhaustive)}.`);
    }
  }
}

export async function executePlaybackCommand(
  spotify: SpotifyClient,
  input: IPlaybackControlInput,
): Promise<IPlaybackControlResult> {
  const command = parsePlaybackCommand(input);
  switch (command.action) {
    case 'play':
      await spotify.playPlayback({
        ...(command.deviceId ? { deviceId: command.deviceId } : {}),
        ...(command.contextUri ? { contextUri: command.contextUri } : {}),
        ...(command.uris ? { uris: command.uris } : {}),
        ...(command.offsetPosition !== undefined ? { offsetPosition: command.offsetPosition } : {}),
        ...(command.positionMs !== undefined ? { positionMs: command.positionMs } : {}),
      });
      break;
    case 'pause':
      await spotify.pausePlayback(command.deviceId);
      break;
    case 'next':
      await spotify.skipToNext(command.deviceId);
      break;
    case 'previous':
      await spotify.skipToPrevious(command.deviceId);
      break;
    case 'seek':
      await spotify.seekPlayback(command.positionMs, command.deviceId);
      break;
    case 'set_volume':
      await spotify.setPlaybackVolume(command.volumePercent, command.deviceId);
      break;
    case 'set_repeat':
      await spotify.setPlaybackRepeat(command.repeatState, command.deviceId);
      break;
    case 'set_shuffle':
      await spotify.setPlaybackShuffle(command.shuffleState, command.deviceId);
      break;
    case 'transfer':
      await spotify.transferPlayback(command.deviceId, command.play);
      break;
    case 'queue_add':
      await spotify.addToPlaybackQueue(command.queueUri, command.deviceId);
      break;
  }

  return {
    action: command.action,
    status: 'ok',
    ...('deviceId' in command && command.deviceId ? { deviceId: command.deviceId } : {}),
    ...(command.action === 'queue_add' ? { uri: command.queueUri } : {}),
  };
}
