// Standalone HTTP dev/preview server on 127.0.0.1:3000 for "Amir Wrapped".
// Bundles wrapped/src/client/app.ts via esbuild (already in devDependencies) with zero extra deps.
// Keeps the production MCP stdio server (`src/server.ts`) completely untouched.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { loadLocalOrSampleWrappedStory } from '../wrapped/src/local-loader.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const workspaceRoot = path.resolve(__dirname, '..');

const DEFAULT_PORT = Number(process.env.PORT ?? 3000);
const HOST = '127.0.0.1';

const indexHtmlPath = path.join(workspaceRoot, 'wrapped', 'public', 'index.html');
const stylesCssPath = path.join(workspaceRoot, 'wrapped', 'src', 'client', 'styles.css');
const clientEntryPath = path.join(workspaceRoot, 'wrapped', 'src', 'client', 'app.ts');

let cachedClientBundle: string | null = null;

export function isAllowedLoopbackHost(hostHeader: string | undefined, port: number): boolean {
  if (typeof hostHeader !== 'string' || hostHeader.length === 0) return false;
  const normalized = hostHeader.toLowerCase();
  return normalized === `127.0.0.1:${port}` || normalized === `localhost:${port}`;
}

export function isAllowedLoopbackOrigin(originHeader: string | undefined, port: number): boolean {
  if (originHeader === undefined) return true;
  if (typeof originHeader !== 'string' || originHeader.length === 0) return false;
  const normalized = originHeader.toLowerCase();
  return normalized === `http://127.0.0.1:${port}` || normalized === `http://localhost:${port}`;
}

function sendJsonError(res: http.ServerResponse, statusCode: number, error: string): void {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify({ error }));
}

async function getClientBundle(): Promise<string> {
  if (cachedClientBundle) return cachedClientBundle;
  const result = await esbuild.build({
    entryPoints: [clientEntryPath],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    minify: false,
    sourcemap: false,
  });
  const out = result.outputFiles?.[0]?.text ?? '';
  cachedClientBundle = out;
  return out;
}

export interface DevServerOptions {
  port?: number;
  host?: string;
  workspaceRoot?: string;
}

export function createDevServer(options: DevServerOptions = {}): http.Server {
  const configuredPort = options.port ?? DEFAULT_PORT;
  const host = options.host ?? HOST;
  const root = options.workspaceRoot ?? workspaceRoot;

  const server = http.createServer(async (req, res) => {
    const addr = server.address();
    const activePort = addr && typeof addr === 'object' ? addr.port : configuredPort;

    if (!isAllowedLoopbackHost(req.headers.host, activePort)) {
      sendJsonError(res, 403, 'Forbidden host');
      return;
    }

    if (!isAllowedLoopbackOrigin(req.headers.origin, activePort)) {
      sendJsonError(res, 403, 'Forbidden origin');
      return;
    }

    try {
      let urlObj: URL;
      try {
        urlObj = new URL(req.url ?? '/', `http://${host}:${activePort}`);
      } catch {
        sendJsonError(res, 400, 'Invalid request URL');
        return;
      }

      const pathname = urlObj.pathname;

      if (pathname === '/health') {
        const resolution = loadLocalOrSampleWrappedStory(root);
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(
          JSON.stringify({
            status: 'ok',
            app: 'amir-wrapped',
            datasetMode: resolution.story.integrity.datasetMode,
            musicPlays: resolution.story.integrity.totalMusicPlays,
            podcastPlays: resolution.story.integrity.totalPodcastPlays,
          }),
        );
        return;
      }

      if (pathname === '/api/wrapped/story') {
        const forceReload = urlObj.searchParams.get('reload') === '1';
        const resolution = loadLocalOrSampleWrappedStory(root, { forceReload });
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(JSON.stringify(resolution.story));
        return;
      }

      if (pathname === '/app.js') {
        const js = await getClientBundle();
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(js);
        return;
      }

      if (pathname === '/styles.css') {
        const css = fs.readFileSync(stylesCssPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/css; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(css);
        return;
      }

      if (pathname === '/' || pathname === '/index.html') {
        const html = fs.readFileSync(indexHtmlPath, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
        });
        res.end(html);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    } catch (err) {
      if (!res.headersSent) {
        sendJsonError(res, 500, err instanceof Error ? err.message : String(err));
      }
    }
  });

  return server;
}

export interface RunningDevServer {
  server: http.Server;
  port: number;
  url: string;
  close: () => Promise<void>;
}

export async function startDevServer(
  options: DevServerOptions & { prewarm?: boolean } = {},
): Promise<RunningDevServer> {
  const host = options.host ?? HOST;
  const requestedPort = options.port ?? DEFAULT_PORT;
  const root = options.workspaceRoot ?? workspaceRoot;
  const prewarm = options.prewarm ?? true;

  if (prewarm) {
    await getClientBundle();
    loadLocalOrSampleWrappedStory(root);
  }

  const server = createDevServer({ host, port: requestedPort, workspaceRoot: root });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, resolve);
  });

  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : requestedPort;

  return {
    server,
    port,
    url: `http://${host}:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(__filename);
  } catch {
    return path.resolve(entry) === __filename;
  }
}

if (isMainModule()) {
  // Pre-warm client bundle & story payload on boot so first paint is instant
  void startDevServer({ port: DEFAULT_PORT, host: HOST, workspaceRoot, prewarm: true })
    .then(({ url }) => {
      console.log(`Amir Wrapped preview server listening at ${url}`);
    })
    .catch((err) => {
      console.error('Failed to bundle Amir Wrapped client:', err);
      process.exit(1);
    });
}
