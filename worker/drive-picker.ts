import { createHmac } from 'node:crypto';
import { z } from 'zod';
import { driveInput } from '../src/picker/drive.js';
import type { IToolContext } from '../src/tools/shared.js';
import { isStrongKey, verifyOwnerKey } from './owner-oauth.js';

export function registerDrive(context: IToolContext, execute?: (args: unknown) => Promise<unknown>) {
  context.registerTool('pick_drive_podcast', {
    description: 'Choose an unfinished Spotify podcast using the recent Observer listening summary and a cached Spotify catalog. Budget labels length only. Optional releaseRange limits picks to dated episodes in the last one or two calendar months (month, two_months, or any). Use drive to change release range or topic and continue for manually started episodes. Another rotates without feedback. For different, another, dislike or progress pass the last pickId as expectedPick and a unique requestId. Spotify alone reports completion; progress records only an explicitly confirmed position, in seconds.',
    inputSchema: driveInput.shape,
  }, async args => ({ content: [{ type: 'text', text: JSON.stringify(await execute?.(args)) ?? 'Unavailable' }] }));
}

export async function androidDrive(
  request: Request, ownerKey: string | undefined, execute?: (args: unknown) => Promise<unknown>, saveAvailable = false,
) {
  const respond = (value: unknown, status: number) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
  if (request.method !== 'POST') return respond({}, 405);
  if (!isStrongKey(ownerKey) || !execute) return respond({}, 503);
  const scoped = createHmac('sha256', ownerKey).update('observer-drive-picker-v1').digest('hex');
  if (!verifyOwnerKey(request.headers.get('Authorization') ?? '', 'Bearer ' + scoped)) return respond({}, 401);
  const length = Number(request.headers.get('Content-Length'));
  if (!length || length > 2048) return respond({}, 413);
  try { return respond({ pick: await execute(await request.json()), saveAvailable }, 200); }
  catch { return respond({ error: 'Refresh the current pick and check your input.' }, 409); }
}

const savePickerInput = z.object({ expectedPick: z.string().min(1).max(80) }).strict();

export async function androidSaveEpisode(
  request: Request, ownerKey: string | undefined, execute?: (expectedPick: string) => Promise<number>,
) {
  const respond = (status: number) => Response.json(
    { saved: status === 200 }, { status, headers: { 'Cache-Control': 'no-store' } },
  );
  if (request.method !== 'PUT') return respond(405);
  if (!isStrongKey(ownerKey) || !execute) return respond(503);
  const scoped = createHmac('sha256', ownerKey).update('observer-drive-save-v1').digest('hex');
  if (!verifyOwnerKey(request.headers.get('Authorization') ?? '', 'Bearer ' + scoped)) return respond(401);
  const length = Number(request.headers.get('Content-Length'));
  if (!length || length > 256) return respond(413);
  try {
    const input = savePickerInput.safeParse(await request.json());
    return respond(input.success ? await execute(input.data.expectedPick) : 400);
  } catch {
    return respond(502);
  }
}
