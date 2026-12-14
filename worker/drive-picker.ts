import { createHmac } from 'node:crypto';
import { driveInput } from '../src/picker/drive.js';
import type { IToolContext } from '../src/tools/shared.js';
import { isStrongKey, verifyOwnerKey } from './owner-oauth.js';

export function registerDrive(context: IToolContext, execute?: (args: unknown) => Promise<unknown>) {
  context.registerTool('pick_drive_podcast', {
    description: 'Choose one publisher podcast. Budget labels length only. Use drive for a new topic, continue for manually started episodes. Another rotates without feedback. For different, another, dislike, finish or progress pass the last pickId as expectedPick and a unique requestId. Record only explicitly confirmed progress, in seconds.',
    inputSchema: driveInput.shape,
  }, async args => ({ content: [{ type: 'text', text: JSON.stringify(await execute?.(args)) ?? 'Unavailable' }] }));
}

export async function androidDrive(request: Request, ownerKey: string | undefined, execute?: (args: unknown) => Promise<unknown>) {
  const respond = (value: unknown, status: number) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
  if (request.method !== 'POST') return respond({}, 405);
  if (!isStrongKey(ownerKey) || !execute) return respond({}, 503);
  const scoped = createHmac('sha256', ownerKey).update('observer-drive-picker-v1').digest('hex');
  if (!verifyOwnerKey(request.headers.get('Authorization') ?? '', 'Bearer ' + scoped)) return respond({}, 401);
  const length = Number(request.headers.get('Content-Length'));
  if (!length || length > 2048) return respond({}, 413);
  try { return respond({ pick: await execute(await request.json()) }, 200); }
  catch { return respond({ error: 'Refresh the current pick and check your input.' }, 409); }
}
