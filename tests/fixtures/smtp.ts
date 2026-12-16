import { createServer } from 'node:net';

export interface SmtpCapture {
  readonly url: string;
  readonly messages: string[];
  close(): Promise<void>;
}

function decodeQuotedPrintable(input: string): string {
  return input
    .replace(/=\r\n/g, '')
    .replace(/=([0-9A-F]{2})/gi, (_sequence, hexadecimal: string) =>
      String.fromCharCode(Number.parseInt(hexadecimal, 16)));
}

export async function createSmtpCapture(options: { refuseFirst?: boolean } = {}): Promise<SmtpCapture> {
  let refuse = options.refuseFirst;
  const messages: string[] = [];
  const server = createServer((socket) => {
    if (refuse) {
      refuse = false;
      socket.end('421 temporarily unavailable\r\n');
      return;
    }
    let buffer = '';
    let message = '';
    let receivingMessage = false;
    socket.write('220 mentat-test ESMTP\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (receivingMessage) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          message += buffer.slice(0, end);
          messages.push(decodeQuotedPrintable(message.replace(/\r\n\.\./g, '\r\n.')));
          buffer = buffer.slice(end + 5);
          message = '';
          receivingMessage = false;
          socket.write('250 message accepted\r\n');
          continue;
        }

        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd < 0) return;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        if (line.toUpperCase().startsWith('DATA')) {
          receivingMessage = true;
          socket.write('354 end with <CR><LF>.<CR><LF>\r\n');
        } else if (line.toUpperCase().startsWith('QUIT')) {
          socket.write('221 closing connection\r\n');
          socket.end();
          return;
        } else {
          socket.write('250 mentat-test\r\n');
        }
      }
    });
  });

  let resolveListening!: () => void;
  let rejectListening!: (error: Error) => void;
  const listening = new Promise<void>((resolve, reject) => {
    resolveListening = resolve;
    rejectListening = reject;
  });
  server.once('error', rejectListening);
  server.listen(0, '127.0.0.1', resolveListening);
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The SMTP capture server did not get a TCP port.');
  return {
    url: `smtp://127.0.0.1:${address.port}`,
    messages,
    close: () => {
      return new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    },
  };
}
