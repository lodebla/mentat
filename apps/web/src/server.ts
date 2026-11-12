import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import next from 'next';
import { closeRuntime, getRuntime } from './lib/runtime.js';

const appDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dev = process.env.NODE_ENV !== 'production';
const app = next({
  dev,
  dir: appDirectory,
});

await app.prepare();
await getRuntime();

const server = createServer(app.getRequestHandler());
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

let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  const serverClosed = new Promise<void>((resolveServerClose) => {
    server.close((error) => {
      if (error) {
        console.error('Web server did not close cleanly:', error);
        process.exitCode = 1;
      }
      resolveServerClose();
    });
  });
  server.closeAllConnections();
  void (async () => {
    try {
      await app.close();
    } catch (error) {
      console.error('Next application did not close cleanly:', error);
      process.exitCode = 1;
    }
    try {
      await closeRuntime();
    } catch (error) {
      console.error('Web runtime did not close cleanly:', error);
      process.exitCode = 1;
    }
    await serverClosed;
  })();
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
