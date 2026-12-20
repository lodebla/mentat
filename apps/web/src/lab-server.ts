import { once } from 'node:events';
import { createServer } from 'node:http';
import { labPage } from '../../../packages/artifacts/src/lab-page';

/** The deployment terminates TLS on a separate hostname. This port cannot serve the app, session cookies or APIs. */
export async function startLabServer(env: NodeJS.ProcessEnv, test: boolean) {
  const local = test && env.HOST === '127.0.0.1' && !env.MENTAT_LAB_ORIGIN;
  if (!local && !env.MENTAT_LAB_ORIGIN) return undefined;
  const app = new URL(local ? `http://127.0.0.1:${env.PORT}` : env.MENTAT_PUBLIC_URL || '');
  const runner = local ? new URL('http://localhost') : new URL(env.MENTAT_LAB_ORIGIN!);
  if (!local && (runner.protocol !== 'https:' || app.protocol !== 'https:' || runner.origin !== env.MENTAT_LAB_ORIGIN
    || runner.hostname.replace(/\.$/, '') === app.hostname.replace(/\.$/, ''))) {
    throw new Error('MENTAT_LAB_ORIGIN requires a distinct HTTPS hostname from MENTAT_PUBLIC_URL and no path or credentials.');
  }
  const server = createServer(async (req, res) => {
    if (req.method !== 'GET' || (req.url !== '/mentat-lab' && req.url !== '/mentat-code') || req.headers.host !== runner.host) {
      res.writeHead(404).end();
      return;
    }
    try {
      const page = await labPage(req.url === '/mentat-code' ? 'code' : 'lab');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': `${page.policy}; frame-ancestors ${app.origin}; sandbox allow-scripts`,
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), display-capture=(), payment=(), usb=()',
        'Referrer-Policy': 'no-referrer',
      });
      res.end(page.html);
    } catch { res.writeHead(503).end(); }
  });
  server.listen(local ? 0 : Number(env.MENTAT_LAB_PORT ?? 3001), env.HOST ?? '0.0.0.0');
  await once(server, 'listening');
  const address = server.address();
  if (local && address && typeof address !== 'string') runner.port = String(address.port);
  return { server, origin: runner.origin };
}
