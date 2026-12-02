import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import http from 'node:http';

import {
  createClientErrorsRouter,
  resetBootReportBudget,
} from '../../src/api/routes/client-errors.js';
import { REIWA_BUILD_INFO } from '../../src/core/version.js';

/**
 * POST /api/v1/client-errors — the web/TMA cabinet's runtime errors must be
 * forwarded into the firehose with `source: 'web'`, and empty payloads
 * rejected. The endpoint is best-effort (204 on success).
 */

function makeApp(report: (input: Record<string, unknown>) => Promise<unknown>) {
  const adminClient = { system: { reportError: report } };
  const app = express();
  app.use(express.json());
  app.use('/api/v1', createClientErrorsRouter({ adminClient: adminClient as never }));
  return app;
}

function makeLoggedApp(
  report: (input: Record<string, unknown>) => Promise<unknown>,
  lines: Array<{ ctx: Record<string, unknown>; message: string }>,
) {
  const adminClient = { system: { reportError: report } };
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { log: unknown }).log = {
      warn: (ctx: Record<string, unknown>, message: string) => lines.push({ ctx, message }),
      info: () => undefined,
      error: () => undefined,
      debug: () => undefined,
      child: () => undefined,
    };
    next();
  });
  app.use(express.json());
  app.use('/api/v1', createClientErrorsRouter({ adminClient: adminClient as never }));
  return app;
}

async function post(app: express.Express, path: string, body: unknown): Promise<number> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const payload = JSON.stringify(body);
  try {
    return await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          path,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  } finally {
    server.close();
  }
}

describe('client-errors route', () => {
  it('forwards a client error as a web-source report and answers 204', async () => {
    const report = vi.fn(async (_report: unknown) => ({ ok: true }));
    const status = await post(makeApp(report), '/api/v1/client-errors', {
      message: 'Cannot read properties of undefined',
      kind: 'react.errorBoundary',
      surface: 'tma',
      componentStack: 'at Dashboard',
      filename: 'https://telegram.org/js/telegram-web-app.js',
      lineno: 314,
      colno: 12,
      errorName: 'TypeError',
    });
    expect(status).toBe(204);
    await new Promise((r) => setTimeout(r, 0));
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({
      source: 'web',
      message: 'Cannot read properties of undefined',
    });
    const ctx = (report.mock.calls[0][0] as { context: Record<string, unknown> }).context;
    expect(ctx).toMatchObject({
      surface: 'tma',
      scope: 'web.react.errorBoundary',
      filename: 'https://telegram.org/js/telegram-web-app.js',
      lineno: 314,
      colno: 12,
      errorName: 'TypeError',
      ...REIWA_BUILD_INFO,
    });
  });

  it('forwards the page address without any query value, so a sign-in token never leaves', async () => {
    // A tab still running an older cabinet bundle sends `pathname + search`
    // whole, and a bot sign-in link keeps its token in the address until the
    // home page has exchanged it.
    const token = '5f'.repeat(32);
    const report = vi.fn(async (_report: unknown) => ({ ok: true }));
    const status = await post(makeApp(report), '/api/v1/client-errors', {
      message: 'TypeError: boom',
      url: `/renew?utm_source=tg&signin=${token}&utm_source=again`,
    });
    expect(status).toBe(204);
    await new Promise((r) => setTimeout(r, 0));
    expect(report).toHaveBeenCalledTimes(1);
    const ctx = (report.mock.calls[0][0] as { context: Record<string, unknown> }).context;
    expect(ctx['url']).toBe('/renew?utm_source&signin');
    expect(JSON.stringify(report.mock.calls[0][0])).not.toContain(token);
  });

  it('rejects an empty message with 400 and does not report', async () => {
    const report = vi.fn(async (_report: unknown) => ({ ok: true }));
    const status = await post(makeApp(report), '/api/v1/client-errors', { message: '   ' });
    expect(status).toBe(400);
    await new Promise((r) => setTimeout(r, 0));
    expect(report).not.toHaveBeenCalled();
  });

  describe('boot reports from boot-guard.js', () => {
    const tgData = 'query_id%3DAAH&user%3D%7B%22id%22%3A1%7D&hash%3Dabc';

    it('logs one greppable client-boot-error line, never forwards it, and answers 204', async () => {
      resetBootReportBudget();
      const report = vi.fn(async (_report: unknown) => ({ ok: true }));
      const lines: Array<{ ctx: Record<string, unknown>; message: string }> = [];
      const status = await post(makeLoggedApp(report, lines), '/api/v1/client-errors', {
        kind: 'boot.timeout',
        surface: 'web',
        message: 'boot timeout',
        url: '/sign-in',
        userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X)',
        stage: 'load',
        elapsedMs: 8010,
        readyState: 'complete',
        online: true,
        swControlled: 0,
        esModules: 1,
        scripts: ['/boot-guard.js', '/theme-bootstrap.js', '/assets/index-CyNyk2se.js'],
        assets: ['index-CyNyk2se.js:96837:210', 'react-vendor-Df6ddNfv.js:0:0'],
        failed: ['/assets/react-vendor-Df6ddNfv.js'],
      });
      expect(status).toBe(204);
      expect(report).not.toHaveBeenCalled();
      expect(lines).toHaveLength(1);
      expect(lines[0].message).toBe('client-boot-error boot.timeout');
      expect(lines[0].ctx).toMatchObject({
        kind: 'boot.timeout',
        stage: 'load',
        path: '/sign-in',
        elapsedMs: 8010,
        readyState: 'complete',
        swControlled: 0,
        esModules: 1,
        assets: ['index-CyNyk2se.js:96837:210', 'react-vendor-Df6ddNfv.js:0:0'],
        failed: ['/assets/react-vendor-Df6ddNfv.js'],
      });
    });

    it('keeps the query, the fragment and Telegram launch data out of the line', async () => {
      resetBootReportBudget();
      const lines: Array<{ ctx: Record<string, unknown>; message: string }> = [];
      const token = '5f'.repeat(32);
      await post(makeLoggedApp(vi.fn(async () => ({ ok: true })), lines), '/api/v1/client-errors', {
        kind: 'boot.error',
        message: `SyntaxError at tgWebAppData=${tgData}`,
        url: `/renew?signin=${token}#tgWebAppData=${tgData}`,
        filename: `https://my.example/assets/index-abc.js?x=${token}`,
        stack: `Error\n at https://my.example/assets/index-abc.js:1:2 tgWebAppData=${tgData}`,
        stage: 'entry',
      });
      expect(lines).toHaveLength(1);
      const text = JSON.stringify(lines[0]);
      expect(text).not.toContain(token);
      expect(text).not.toContain('query_id');
      expect(text).not.toContain('hash%3D');
      expect(lines[0].ctx['path']).toBe('/renew');
      expect(lines[0].ctx['file']).toBe('/assets/index-abc.js');
    });

    it('accepts only closed vocabularies and plain names: junk fields are dropped', async () => {
      resetBootReportBudget();
      const lines: Array<{ ctx: Record<string, unknown>; message: string }> = [];
      await post(makeLoggedApp(vi.fn(async () => ({ ok: true })), lines), '/api/v1/client-errors', {
        kind: 'boot.late',
        message: 'late',
        stage: 'not-a-stage',
        readyState: 'weird',
        elapsedMs: -5,
        swControlled: 7,
        scripts: ['/ok.js', '<script>alert(1)</script>', 42, 'a b'],
        assets: 'nope',
        injected: 'x',
      });
      const ctx = lines[0].ctx;
      expect(ctx['stage']).toBe('unknown');
      expect(ctx).not.toHaveProperty('readyState');
      expect(ctx).not.toHaveProperty('elapsedMs');
      expect(ctx['swControlled']).toBe(1);
      expect(ctx['scripts']).toEqual(['/ok.js']);
      expect(ctx).not.toHaveProperty('assets');
      expect(ctx).not.toHaveProperty('injected');
    });

    it('logs boot.slow with whitelisted integer timings only', async () => {
      resetBootReportBudget();
      const report = vi.fn(async (_report: unknown) => ({ ok: true }));
      const lines: Array<{ ctx: Record<string, unknown>; message: string }> = [];
      const status = await post(makeLoggedApp(report, lines), '/api/v1/client-errors', {
        kind: 'boot.slow',
        message: 'app mounted after 9120 ms',
        url: '/',
        stage: 'mounted',
        readyState: 'complete',
        swControlled: 1,
        mountedMs: 9120,
        timings: {
          guard: 40,
          theme: 6100,
          entry: 7900,
          mounted: 9120,
          sessionStart: 8000,
          sessionEnd: 8400,
          bogus: 5,
          dom: -1,
          load: 'x',
          render: 1.5,
        },
      });
      expect(status).toBe(204);
      expect(report).not.toHaveBeenCalled();
      expect(lines).toHaveLength(1);
      expect(lines[0].message).toBe('client-boot-error boot.slow');
      expect(lines[0].ctx).toMatchObject({ kind: 'boot.slow', stage: 'mounted', mountedMs: 9120, swControlled: 1 });
      expect(lines[0].ctx['timings']).toEqual({
        guard: 40,
        theme: 6100,
        entry: 7900,
        mounted: 9120,
        sessionStart: 8000,
        sessionEnd: 8400,
      });
    });

    it('drops a non-object timings field', async () => {
      resetBootReportBudget();
      const lines: Array<{ ctx: Record<string, unknown>; message: string }> = [];
      await post(makeLoggedApp(vi.fn(async () => ({ ok: true })), lines), '/api/v1/client-errors', {
        kind: 'boot.slow',
        message: 'slow',
        timings: ['guard', 1],
      });
      expect(lines[0].ctx).not.toHaveProperty('timings');
    });

    it('drops reports over the process-wide per-minute cap but still answers 204', async () => {
      resetBootReportBudget();
      const lines: Array<{ ctx: Record<string, unknown>; message: string }> = [];
      const app = makeLoggedApp(vi.fn(async () => ({ ok: true })), lines);
      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as { port: number };
      try {
        for (let i = 0; i < 125; i += 1) {
          const status = await new Promise<number>((resolve, reject) => {
            const payload = JSON.stringify({ kind: 'boot.error', message: `m${i}` });
            const req = http.request(
              {
                host: '127.0.0.1',
                port,
                path: '/api/v1/client-errors',
                method: 'POST',
                headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
              },
              (res) => {
                res.resume();
                res.on('end', () => resolve(res.statusCode ?? 0));
              },
            );
            req.on('error', reject);
            req.end(payload);
          });
          expect(status).toBe(204);
        }
      } finally {
        server.close();
      }
      expect(lines).toHaveLength(120);
      resetBootReportBudget();
    });
  });
});
