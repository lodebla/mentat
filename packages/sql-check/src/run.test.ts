import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, expect, it } from 'vitest';
import { checkFiles } from './run';
import { repositoryRoot } from './scratch';

// SQL2: a server that accepts TCP and then never answers must not hang `pnpm sql:check`: the connection and the catalog reads have the
// same deadline as each Parse/Describe.

let server: Server | undefined;
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  if (server) {
    server.close();
    await once(server, 'close');
    server = undefined;
  }
});

/** A local server that reads the startup message and then answers nothing (`silent`), or completes startup and ignores queries (`mute`). */
async function unresponsiveServer(mode: 'silent' | 'mute'): Promise<string> {
  server = createServer((socket) => {
    sockets.add(socket);
    socket.once('data', () => {
      if (mode === 'silent') return;
      socket.write(Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0])); // AuthenticationOk
      socket.write(Buffer.from([0x5a, 0, 0, 0, 5, 0x49])); // ReadyForQuery, idle
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no TCP address');
  return `postgres://checker:secret@127.0.0.1:${address.port}/nothing`;
}

const checkAgainst = (databaseUrl: string) => checkFiles({ root: repositoryRoot, files: [], helpers: [], databaseUrl, deadlineMs: 300 });

it('gives up on a server that never completes the connection', async () => {
  await expect(checkAgainst(await unresponsiveServer('silent'))).rejects.toThrow(/timeout/i);
});

it('gives up on catalog reads that never answer', async () => {
  await expect(checkAgainst(await unresponsiveServer('mute'))).rejects.toThrow(/timeout/i);
});
