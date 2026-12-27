import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { isStrongKey, verifyOwnerKey } from './owner-oauth.js';

export const musicTrackUri = z.string().regex(/^spotify:track:[A-Za-z0-9]{22}$/);
export const musicPickerInput = z.object({
  mode: z.enum(['adaptive', 'session_flow', 'rediscover', 'explore', 'deep_cuts']).default('adaptive'),
  limit: z.number().int().min(1).max(12).default(8),
  includeRecent: z.boolean().default(false),
  checkBatchId: z.string().uuid().optional(),
}).strict();
export const musicQueueInput = z.object({
  batchId: z.string().uuid(), requestId: z.string().uuid(), uri: musicTrackUri,
  deviceId: z.string().min(1).max(128),
}).strict();
export type MusicQueueInput = z.infer<typeof musicQueueInput>;
export type MusicPickerInput = z.infer<typeof musicPickerInput>;
export type MusicQueueResult = { outcome: 'queued' | 'already_queued' | 'device_changed' | 'expired' | 'busy' | 'unavailable' | 'unknown' | 'rejected' | 'rate_limited' };
export type MusicPick = { uri: string; title: string; artist: string; reason: string; album?: string };
export type MusicBatch = { id: string; expiresAt: number; device: { id: string; name: string } | null; queueState: 'ready' | 'no_device' | 'unavailable'; tracks: MusicPick[] };

// Read and write credentials are intentionally distinct. No access to any other
// playback action, arbitrary URI, account grant, or public endpoint is exposed.
export async function androidMusic(
  request: Request, ownerKey: string | undefined,
  execute: ((input: MusicPickerInput) => Promise<unknown>) | undefined,
): Promise<Response> {
  return await authorized(request, ownerKey, 'observer-drive-picker-v1', musicPickerInput, execute);
}
export async function androidMusicQueue(
  request: Request, ownerKey: string | undefined,
  execute: ((input: MusicQueueInput) => Promise<unknown>) | undefined,
): Promise<Response> {
  return await authorized(request, ownerKey, 'observer-music-queue-v1', musicQueueInput, execute);
}
async function authorized<T>(request: Request, ownerKey: string | undefined, scope: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>, execute: ((input: T) => Promise<unknown>) | undefined,
): Promise<Response> {
  const respond = (body: unknown, status: number) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
  if (request.method !== 'POST') return respond({}, 405);
  if (!isStrongKey(ownerKey) || !execute) return respond({}, 503);
  const scoped = createHmac('sha256', ownerKey).update(scope).digest('hex');
  if (!verifyOwnerKey(request.headers.get('Authorization') ?? '', 'Bearer ' + scoped)) return respond({}, 401);
  const length = Number(request.headers.get('Content-Length'));
  if (!Number.isInteger(length) || length < 1 || length > 1024) return respond({}, 413);
  try {
    const parsed = schema.safeParse(await request.json());
    if (!parsed.success) return respond({}, 400);
    return respond(await execute(parsed.data), 200);
  } catch { return respond({ error: 'Music picker is currently unavailable.' }, 503); }
}
