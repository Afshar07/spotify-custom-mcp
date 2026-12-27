import { createServer } from 'node:http';
import { SERVER_NAME, SERVER_VERSION } from '../src/mcp-core.js';

const PORT = Number(process.env.PORT ?? 3000);
const HOST = '0.0.0.0';

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderLandingPage(): string {
  const name = escapeHtml(SERVER_NAME);
  const version = escapeHtml(SERVER_VERSION);

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Spotify Custom MCP</title>
    <meta name="description" content="Spotify Custom MCP server and Adaptive Listening Engine workspace" />
    <style>
      :root { color-scheme: dark; }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        background: #0d1117;
        color: #e6edf3;
        line-height: 1.55;
      }
      main {
        max-width: 780px;
        margin: 0 auto;
        padding: 48px 24px 64px;
      }
      header {
        border-bottom: 1px solid #21262d;
        padding-bottom: 20px;
        margin-bottom: 28px;
      }
      h1 {
        margin: 0 0 8px;
        font-size: 28px;
        letter-spacing: -0.02em;
      }
      .subtitle {
        margin: 0;
        color: #8b949e;
        font-size: 15px;
      }
      section {
        background: #161b22;
        border: 1px solid #30363d;
        border-radius: 10px;
        padding: 20px 22px;
        margin-bottom: 18px;
      }
      h2 {
        margin: 0 0 12px;
        font-size: 16px;
        color: #f0f6fc;
      }
      p { margin: 0 0 10px; color: #c9d1d9; font-size: 14px; }
      p:last-child { margin-bottom: 0; }
      code, pre {
        font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
        font-size: 13px;
      }
      pre {
        margin: 10px 0 0;
        padding: 12px 14px;
        background: #0d1117;
        border: 1px solid #21262d;
        border-radius: 8px;
        overflow-x: auto;
        color: #7ee787;
      }
      ul {
        margin: 8px 0 0;
        padding-left: 20px;
        color: #c9d1d9;
        font-size: 14px;
      }
      li { margin-bottom: 6px; }
    </style>
  </head>
  <body>
    <main>
      <header>
        <h1>${name} <span style="color:#8b949e;font-weight:400;font-size:18px;">v${version}</span></h1>
        <p class="subtitle">Local preview server for the Spotify MCP server &amp; Adaptive Listening Engine workspace.</p>
      </header>

      <section>
        <h2>Stdio MCP Server</h2>
        <p>The MCP runtime communicates over stdio (<code>src/server.ts</code>) for MCP clients and CLI hosts.</p>
        <pre>npm run dev:stdio</pre>
      </section>

      <section>
        <h2>Adaptive Listening Engine &amp; V4 Experiments</h2>
        <ul>
          <li><strong>V3 Engine CLI:</strong> <code>npm run engine:build</code>, <code>npm run engine:eval</code>, <code>npm run engine:recommend</code></li>
          <li><strong>V4 Rolling-Origin Evaluation (Synthetic Dry Run):</strong></li>
        </ul>
        <pre>npx tsx experiments/session-analytics/src/v4/v4-experiment-cli.ts --synthetic</pre>
        <p style="margin-top:12px;"><strong>V4 Rolling-Origin Evaluation (Real Snapshot):</strong></p>
        <pre>npx tsx experiments/session-analytics/src/v4/v4-experiment-cli.ts --input experiments/session-analytics/data/snapshot-2026-12-26</pre>
      </section>

      <section>
        <h2>Verification Commands</h2>
        <pre>npm test
npm run test:worker
npx vitest run --root experiments/session-analytics</pre>
      </section>
    </main>
  </body>
</html>`;
}

const server = createServer((req, res) => {
  const url = req.url ?? '/';
  if (url === '/health' || url === '/api/health') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(
      JSON.stringify({
        ok: true,
        name: SERVER_NAME,
        version: SERVER_VERSION,
        transport: 'http-preview',
        stdioEntry: 'src/server.ts',
      }),
    );
    return;
  }

  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(renderLandingPage());
});

server.listen(PORT, HOST, () => {
  process.stderr.write(`Preview server listening on http://${HOST}:${PORT}\n`);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
  });
}
