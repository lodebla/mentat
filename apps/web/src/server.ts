import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import next from 'next';
import { startRuntimeHeartbeat } from '@mentat/db';
import { knownMigrations, waitForCompatibleSchema } from '../../../packages/db/src/migrations.js';
import { readBuildInfo } from '../../../packages/instance/src/build-info.js';
import { readLimits } from '../../../packages/instance/src/limits.js';
import { readTestMode, testModeStartupLine, testModeStatus } from '../../../packages/instance/src/test-mode.js';
import { beginWebShutdown, closeRuntime, getRuntime, isWebDraining, setKnownMigrations } from './lib/runtime.js';
import { crossSiteRefusal } from './lib/request-origin.js';
import { startLabServer } from './lab-server.js';

const appDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dev = process.env.NODE_ENV !== 'production';
const app = next({
  dev,
  dir: appDirectory,
});

// F25: the configuration first: a missing build or invalid limits are fatal errors naming their file.
readBuildInfo();
readLimits();
// B-TESTMODE: an active test mode is said at start, with the names of its switches.
const testModeLine = testModeStartupLine(readTestMode());
if (testModeLine) console.warn(testModeLine);
// F24: an older schema waits for `mentat update`, a newer one is fatal: the web app never serves the contracts of another version.
// F25: an unreachable database is waited with a growing back-off.
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required.');
await waitForCompatibleSchema(process.env.DATABASE_URL, { process: 'web app' });
setKnownMigrations(knownMigrations());
const lab = await startLabServer(process.env, readTestMode().enabled);
// Only the vetted public origin, never an address supplied by the request, reaches React and the Tutor.
process.env.MENTAT_LAB_ORIGIN = lab?.origin ?? '';
await app.prepare();
const webRuntime = await getRuntime();
// The heartbeat of this version, which `mentat update` reads before migrating; it carries the test switches of this process (B-TESTMODE).
const heartbeat = await startRuntimeHeartbeat(webRuntime.database.pool, {
  kind: 'web', version: webRuntime.build.version, now: () => webRuntime.clock.now(), testSwitches: testModeStatus()?.switches ?? null,
});

const requestHandler = app.getRequestHandler();
const server = createServer((request, response) => {
  const nonce = randomBytes(18).toString('base64');
  const policy = `default-src 'self'; script-src 'self' 'nonce-${nonce}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'${dev ? ' ws:' : ''}; object-src 'none'; base-uri 'self'; frame-ancestors 'none'${lab ? `; frame-src ${lab.origin}` : ''}`;
  // Next reads the request CSP to nonce its framework and hydration scripts.
  request.headers['content-security-policy'] = policy;
  request.headers['x-nonce'] = nonce;
  response.setHeader('Content-Security-Policy', policy);
  const method = request.method;
  const refusal = crossSiteRefusal(method, request.url, request.headers, process.env.MENTAT_PUBLIC_URL);
  if (refusal) {
    if (refusal.logDetail) console.warn(`Refused ${method ?? 'request'} ${request.url?.split('?', 1)[0] ?? ''}: ${refusal.logDetail}`);
    response.writeHead(refusal.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    response.end(JSON.stringify({ error: refusal.error, message: refusal.message }));
    return;
  }
  if (
    isWebDraining()
    && request.url?.startsWith('/api/')
    && (method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE')
  ) {
    response.writeHead(503, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    response.end(JSON.stringify({
      error: 'server_draining',
      message: 'The server is stopping and cannot accept changes.',
    }));
    return;
  }
  void requestHandler(request, response);
});
const upgradeHandler = app.getUpgradeHandler();
server.on('upgrade', (request, socket, head) => {
  void upgradeHandler(request, socket, head).catch((error: unknown) => {
    console.error('Next upgrade handler failed:', error);
    socket.destroy();
  });
});
const host = process.env.HOST ?? '0.0.0.0';
const port = Number(process.env.PORT ?? 3000);
server.listen(port, host, () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  console.log(`WEB_READY http://${host}:${actualPort}`);
});

const shutdownDrainMilliseconds = 1_000;
let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  beginWebShutdown();
  lab?.server.close();
  lab?.server.closeAllConnections();
  console.log('WEB_DRAINING');
  void (async () => {
    await delay(shutdownDrainMilliseconds);
    const { promise: serverClosed, resolve: resolveServerClose } = Promise.withResolvers<void>();
    server.close((error) => {
      if (error) {
        console.error('Web server did not close cleanly:', error);
        process.exitCode = 1;
      }
      resolveServerClose();
    });
    const forceCloseTimer = setTimeout(() => server.closeAllConnections(), 5_000);
    await serverClosed;
    clearTimeout(forceCloseTimer);
    try {
      await app.close();
    } catch (error) {
      console.error('Next application did not close cleanly:', error);
      process.exitCode = 1;
    }
    await heartbeat.stop().catch(() => undefined);
    try {
      await closeRuntime();
    } catch (error) {
      console.error('Web runtime did not close cleanly:', error);
      process.exitCode = 1;
    }
  })();
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
