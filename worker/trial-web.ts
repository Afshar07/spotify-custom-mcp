import { z } from 'zod';
import { verifyOwnerKey } from './owner-oauth.js';
import { RecommendationStorage, recommendationMode, type IRecommendationEnv } from './recommendation-storage.js';
import { TRIAL_HTML, TRIAL_CSS, TRIAL_JS } from './trial-page.js';

export const trialPath = '/trial';
export const trialSessionMs = 60 * 60 * 1000;
const cookieName = '__Host-spotify-trial';
const cookie = (token: string, seconds: number) =>
  `${cookieName}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${seconds}`;
const tokenPattern = /^[a-f0-9]{64}$/;
const uuid = z.string().uuid();
const verdict = z.enum(['yes', 'somewhat', 'no', 'unsure']);
const credentials = z.object({ email: z.string().min(1).max(254), password: z.string().min(1).max(1024) }).strict();
export const trialRequest = z.object({
  continuationId: uuid.optional(), refreshLibrary: z.boolean().optional(),
}).strict().refine(value => !value.continuationId || !value.refreshLibrary);
export const feedbackRequest = z.object({
  trialId: uuid, recommendationId: z.string().regex(/^[a-f0-9-]{36}-[1-9][0-9]?$/i), fit: verdict, replay: verdict,
}).strict();

interface IWebTrialBackend {
  allowTrialLogin(ip: string): Promise<boolean>;
  openTrialSession(): Promise<string>;
  verifyTrialSession(token: string): Promise<boolean>;
  closeTrialSession(token: string): Promise<void>;
  startWebTrial(args: z.infer<typeof trialRequest>): Promise<unknown>;
  saveWebVerdict(args: z.infer<typeof feedbackRequest>): Promise<unknown>;
}

const headers = {
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'strict-origin',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};
function json(value: unknown, status = 200, setCookie?: string) {
  return Response.json(value, { status, headers: { ...headers, ...(setCookie && { 'Set-Cookie': setCookie }) } });
}
async function smallJson(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw Error('Missing body');
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let size = 0, body = '';
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 4096) throw Error('Body too large');
      body += decoder.decode(part.value, { stream: true });
    }
    return JSON.parse(body + decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    throw error;
  }
}
function browserToken(request: Request) {
  const value = request.headers.get('Cookie')?.split(';').map(part => part.trim())
    .find(part => part.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  return value && tokenPattern.test(value) ? value : undefined;
}

export async function handleTrialWeb(
  request: Request,
  origin: string,
  env: IRecommendationEnv,
  backend: IWebTrialBackend | undefined,
): Promise<Response> {
  const path = new URL(request.url).pathname;
  if (!backend || recommendationMode(env) !== 'live') return json({ error: 'Trial app unavailable.' }, 503);
  if (request.method === 'GET') {
    const asset = path === trialPath ? [TRIAL_HTML, 'text/html'] :
      path === trialPath + '/app.js' ? [TRIAL_JS, 'text/javascript'] :
      path === trialPath + '/app.css' ? [TRIAL_CSS, 'text/css'] : undefined;
    if (asset) return new Response(asset[0], { headers: { ...headers, 'Content-Type': asset[1] + '; charset=utf-8' } });
    if (path === trialPath + '/session') {
      const token = browserToken(request);
      return json({ signedIn: token ? await backend.verifyTrialSession(token) : false });
    }
    return json({ error: 'Not found.' }, 404);
  }

  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  if (request.headers.get('Origin') !== origin) return json({ error: 'Submit from the trial page.' }, 403);
  if (request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
    return json({ error: 'Expected JSON.' }, 415);
  }
  if (!['/login','/logout','/start','/feedback'].some(suffix => path === trialPath + suffix)) {
    return json({ error: 'Not found.' }, 404);
  }
  if (path === trialPath + '/login') {
    let args;
    try { args = credentials.safeParse(await smallJson(request)); }
    catch { return json({ error: 'Invalid sign-in request.' }, 400); }
    if (!await backend.allowTrialLogin(request.headers.get('CF-Connecting-IP') ?? 'unknown')) {
      return json({ error: 'Too many sign-in attempts. Try again in a minute.' }, 429);
    }
    // Reject invalid credentials locally before asking Supabase to authenticate
    // the configured owner, so public guesses cannot exhaust its auth quota.
    if (!args.success ||
        !verifyOwnerKey(args.data.email.trim().toLowerCase(), env.RECOMMENDATION_EMAIL!.toLowerCase()) ||
        !verifyOwnerKey(args.data.password, env.RECOMMENDATION_PASSWORD!)) {
      return json({ error: 'Sign-in failed. Use your Observer email and password.' }, 401);
    }
    try {
      await new RecommendationStorage(env).verifyOwnerAuthentication();
      const session = await backend.openTrialSession();
      if (!tokenPattern.test(session)) throw Error('Invalid issued session');
      return json({ signedIn: true }, 200, cookie(session, trialSessionMs / 1000));
    } catch {
      return json({ error: 'Owner sign-in is unavailable. Try again later.' }, 503);
    }
  }

  const token = browserToken(request);
  if (!token || !await backend.verifyTrialSession(token)) return json({ error: 'Sign in to continue.' }, 401);
  if (path === trialPath + '/logout') {
    await backend.closeTrialSession(token);
    return json({ signedIn: false }, 200, cookie('', 0));
  }
  let body: unknown;
  try { body = await smallJson(request); }
  catch { return json({ error: 'Invalid request.' }, 400); }
  if (path === trialPath + '/start') {
    const args = trialRequest.safeParse(body);
    if (!args.success) return json({ error: 'Use refresh only when starting a new trial.' }, 400);
    try { return json(await backend.startWebTrial(args.data)); }
    catch (error) {
      const message = error instanceof Error ? error.message : '';
      // Only known engine messages are safe to show; never return upstream data.
      if (/^(Scan expired|Finish the existing trial|Cached library was incomplete|Liked Songs changed|Incomplete library scan|Preference inputs changed|Recommendation experiment busy|Not enough distinct eligible tracks)/.test(message)) {
        return json({ error: message }, 409);
      }
      return json({ error: 'Could not load the trial. Retry or start a new one.' }, 502);
    }
  }
  const args = feedbackRequest.safeParse(body);
  if (!args.success) return json({ error: 'Both verdicts are required.' }, 400);
  try { return json(await backend.saveWebVerdict(args.data)); }
  catch { return json({ error: 'Could not save this verdict. Existing verdicts cannot be changed.' }, 409); }
}
