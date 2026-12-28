import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isAllowedLoopbackHost,
  isAllowedLoopbackOrigin,
  startDevServer,
  type RunningDevServer,
} from '../../scripts/dev-server.js';

let running: RunningDevServer | null = null;

afterEach(async () => {
  await running?.close();
  running = null;
});

function sendHttpRequest(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function sendRawRequest(port: number, rawHttp: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      socket.write(rawHttp);
    });
    const chunks: Buffer[] = [];
    socket.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    socket.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    socket.on('error', reject);
  });
}

describe('Wrapped dev server loopback Host and Origin validation', () => {
  it('validates Host and Origin allowlist helpers strictly', () => {
    expect(isAllowedLoopbackHost('127.0.0.1:3000', 3000)).toBe(true);
    expect(isAllowedLoopbackHost('localhost:3000', 3000)).toBe(true);
    expect(isAllowedLoopbackHost('LOCALHOST:3000', 3000)).toBe(true);
    expect(isAllowedLoopbackHost('127.0.0.1:3001', 3000)).toBe(false);
    expect(isAllowedLoopbackHost('rebind.example:3000', 3000)).toBe(false);
    expect(isAllowedLoopbackHost(undefined, 3000)).toBe(false);
    expect(isAllowedLoopbackHost('', 3000)).toBe(false);

    expect(isAllowedLoopbackOrigin(undefined, 3000)).toBe(true);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1:3000', 3000)).toBe(true);
    expect(isAllowedLoopbackOrigin('http://localhost:3000', 3000)).toBe(true);
    expect(isAllowedLoopbackOrigin('http://LOCALHOST:3000', 3000)).toBe(true);
    expect(isAllowedLoopbackOrigin('https://127.0.0.1:3000', 3000)).toBe(false);
    expect(isAllowedLoopbackOrigin('http://127.0.0.1:3001', 3000)).toBe(false);
    expect(isAllowedLoopbackOrigin('https://rebind.example', 3000)).toBe(false);
    expect(isAllowedLoopbackOrigin('null', 3000)).toBe(false);
    expect(isAllowedLoopbackOrigin('', 3000)).toBe(false);
  });

  it('allows 127.0.0.1 and localhost (case-insensitive) on /, /health, and /api/wrapped/story with PORT=0', async () => {
    running = await startDevServer({ port: 0, prewarm: false });
    const { port } = running;
    expect(port).toBeGreaterThan(0);

    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`]) {
      for (const route of ['/', '/health', '/api/wrapped/story']) {
        const res = await sendHttpRequest(port, route, { Host: host });
        expect(res.status).toBe(200);
        if (route === '/health' || route === '/api/wrapped/story') {
          expect(res.headers['cache-control']).toBe('no-store');
        }
      }
    }

    for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`]) {
      const res = await sendHttpRequest(port, '/api/wrapped/story', {
        Host: `127.0.0.1:${port}`,
        Origin: origin,
      });
      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
    }
  });

  it('rejects non-loopback Host headers with 403 and Cache-Control: no-store on all routes', async () => {
    running = await startDevServer({ port: 0, prewarm: false });
    const { port } = running;

    for (const badHost of [`rebind.example:${port}`, 'rebind.example', `127.0.0.1:${port + 1}`]) {
      for (const route of ['/api/wrapped/story', '/health', '/']) {
        const res = await sendHttpRequest(port, route, { Host: badHost });
        expect(res.status).toBe(403);
        expect(res.headers['cache-control']).toBe('no-store');
      }
    }
  });

  it('rejects cross-origin Origin headers with 403 and Cache-Control: no-store on all routes', async () => {
    running = await startDevServer({ port: 0, prewarm: false });
    const { port } = running;

    for (const badOrigin of [
      'https://rebind.example',
      `http://rebind.example:${port}`,
      `http://127.0.0.1:${port + 1}`,
      'null',
    ]) {
      for (const route of ['/api/wrapped/story', '/health', '/']) {
        const res = await sendHttpRequest(port, route, {
          Host: `127.0.0.1:${port}`,
          Origin: badOrigin,
        });
        expect(res.status).toBe(403);
        expect(res.headers['cache-control']).toBe('no-store');
      }
    }
  });

  it('rejects requests missing the Host header with 403 and malformed URLs with 400', async () => {
    running = await startDevServer({ port: 0, prewarm: false });
    const { port } = running;

    // HTTP/1.0 allows omitting Host header at the parser level so our handler sees req.headers.host === undefined
    const missingHostRes = await sendRawRequest(
      port,
      'GET /api/wrapped/story HTTP/1.0\r\nConnection: close\r\n\r\n',
    );
    expect(missingHostRes).toMatch(/^HTTP\/1\.1 403 /);
    expect(missingHostRes.toLowerCase()).toContain('cache-control: no-store');

    const malformedUrlRes = await sendRawRequest(
      port,
      `GET http://[::1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
    );
    expect(malformedUrlRes).toMatch(/^HTTP\/1\.1 400 /);
    expect(malformedUrlRes.toLowerCase()).toContain('cache-control: no-store');
  });
});
