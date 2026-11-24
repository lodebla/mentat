// FIX2V06: how the worker's SMTP handover ends with real nodemailer against local SMTP servers at the system boundary. A server slow to
// acknowledge a message it took still delivers it; a failure before any message is written (TLS, authentication) is certain.
import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { certainlyNotDelivered, sendReminderEmail } from './review-reminders';

let server: Server | undefined;

afterEach(async () => {
  if (server?.listening) {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
  server = undefined;
});

/** A line-based SMTP server: `reply` answers each command line, or returns null to stay silent. */
async function smtpServer(reply: (line: string, socket: Socket) => string | null, onMessage?: (socket: Socket) => void): Promise<string> {
  server = createServer((socket) => {
    let buffer = '';
    let receiving = false;
    socket.on('error', () => undefined);
    socket.write('220 mentat-test ESMTP\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (receiving) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          buffer = buffer.slice(end + 5);
          receiving = false;
          if (onMessage) onMessage(socket);
          else socket.write('250 message accepted\r\n');
          continue;
        }
        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd < 0) return;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        if (line.toUpperCase().startsWith('DATA')) receiving = true;
        const answer = reply(line.toUpperCase(), socket);
        if (answer !== null) socket.write(answer);
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The SMTP server did not bind.');
  return `127.0.0.1:${address.port}`;
}

const plain = (line: string) => (line.startsWith('DATA') ? '354 go ahead\r\n' : line.startsWith('QUIT') ? '221 bye\r\n' : '250 mentat-test\r\n');
const environment = (url: string): NodeJS.ProcessEnv => ({ ...process.env, MENTAT_SMTP_URL: url, MENTAT_SMTP_FROM: 'no-reply@example.test' });

async function failure(promise: Promise<void>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('The handover was expected to fail.');
}

describe('review reminder SMTP handover', () => {
  // A real socket inactivity timeout cannot run on a fake clock: the acknowledgement really comes after 61 seconds.
  it('delivers through a server that acknowledges the message after more than a minute', async () => {
    const host = await smtpServer(plain, (socket) => { setTimeout(() => socket.write('250 message accepted\r\n'), 61_000); });
    await expect(sendReminderEmail('learner@example.test', environment(`smtp://${host}`))).resolves.toBeUndefined();
  }, 120_000);

  it('counts a failed TLS upgrade as certain: nothing was sent', async () => {
    const host = await smtpServer((line) => {
      if (line.startsWith('EHLO')) return '250-mentat-test\r\n250 STARTTLS\r\n';
      // Not the 220 that starts the upgrade, nor a refusal code: only the error code says what failed.
      if (line.startsWith('STARTTLS')) return '354 unexpected\r\n';
      return plain(line);
    });
    const error = await failure(sendReminderEmail('learner@example.test', environment(`smtp://${host}`)));
    expect(error).toMatchObject({ code: 'ETLS' });
    expect(certainlyNotDelivered(error)).toBe(true);
  });

  it('counts a failed authentication as certain even without a refusal code', async () => {
    const host = await smtpServer((line) => {
      if (line.startsWith('EHLO')) return '250-mentat-test\r\n250 AUTH LOGIN\r\n';
      // Not the 334 challenge the AUTH LOGIN sequence expects.
      if (line.startsWith('AUTH LOGIN')) return '250 unexpected\r\n';
      return plain(line);
    });
    const error = await failure(sendReminderEmail('learner@example.test', environment(`smtp://user:secret@${host}`)));
    expect(error).toMatchObject({ code: 'EAUTH' });
    expect(certainlyNotDelivered(error)).toBe(true);
  });
});
