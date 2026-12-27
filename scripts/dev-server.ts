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

const PORT = Number(process.env.PORT ?? 3000);
const HOST = '127.0.0.1';

const indexHtmlPath = path.join(workspaceRoot, 'wrapped', 'public', 'index.html');
const stylesCssPath = path.join(workspaceRoot, 'wrapped', 'src', 'client', 'styles.css');
const clientEntryPath = path.join(workspaceRoot, 'wrapped', 'src', 'client', 'app.ts');

let cachedClientBundle: string | null = null;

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

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const pathname = urlObj.pathname;

  try {
    if (pathname === '/health') {
      const resolution = loadLocalOrSampleWrappedStory(workspaceRoot);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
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
      const resolution = loadLocalOrSampleWrappedStory(workspaceRoot, { forceReload });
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
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
});

// Pre-warm client bundle & story payload on boot so first paint is instant
void getClientBundle()
  .then(() => {
    loadLocalOrSampleWrappedStory(workspaceRoot);
    server.listen(PORT, HOST, () => {
      console.log(`Amir Wrapped preview server listening at http://${HOST}:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to bundle Amir Wrapped client:', err);
    process.exit(1);
  });
