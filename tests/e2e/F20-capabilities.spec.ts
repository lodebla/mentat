import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createSecureServer, type ServerHttp2Session } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './support/audited-test';
import { openTab } from '../../packages/testing/src/browser';

test.use({ ignoreHTTPSErrors: true });

test('HTTP/2 keeps administrator capabilities and project events usable across tabs and reconnects', async ({ page }) => {
  const token = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  const upstream = process.env.MENTAT_BASE_URL;
  if (!token || !upstream) throw new Error('The e2e harness did not provide a bootstrap token and URL.');
  const directory = mkdtempSync(join(tmpdir(), 'mentat-http2-'));
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const proxy = createSecureServer({ key: readFileSync(key), cert: readFileSync(cert), allowHTTP1: true });
  const sessions = new Set<ServerHttp2Session>();
  proxy.on('session', (session) => {
    sessions.add(session);
    session.once('close', () => sessions.delete(session));
  });
  let http2Streams = 0;
  proxy.on('request', (incoming, outgoing) => {
    if (incoming.httpVersionMajor === 2 && incoming.url?.includes('/events?')) http2Streams += 1;
    // Like a proxy that keeps the Host (Caddy by default; nginx with `proxy_set_header Host $host`): the instance checks the Origin of
    // the requests that change data against it (without it, `MENTAT_PUBLIC_URL`).
    const headers = {
      ...Object.fromEntries(Object.entries(incoming.headers).filter(([name]) => !name.startsWith(':') && !['connection', 'host', 'transfer-encoding'].includes(name))),
      host: incoming.headers[':authority'] ?? incoming.headers.host,
    };
    const target = new URL(incoming.url ?? '/', upstream);
    const forwarded = httpRequest(target, { method: incoming.method, headers }, (response) => {
      const responseHeaders = Object.fromEntries(Object.entries(response.headers).filter(([name, value]) => value !== undefined && !['connection', 'transfer-encoding', 'keep-alive', 'upgrade'].includes(name)));
      outgoing.writeHead(response.statusCode ?? 502, responseHeaders);
      response.pipe(outgoing);
    });
    forwarded.on('error', () => outgoing.destroy());
    outgoing.on('close', () => forwarded.destroy());
    incoming.pipe(forwarded);
  });
  proxy.on('upgrade', (incoming, socket, head) => {
    const target = new URL(incoming.url ?? '/', upstream);
    const forwarded = httpRequest(target, { headers: { ...incoming.headers, host: target.host } });
    forwarded.on('upgrade', (response, upstreamSocket, upstreamHead) => {
      socket.write(`HTTP/1.1 101 Switching Protocols\r\n${response.rawHeaders.reduce((headers, value, index) => headers + (index % 2 === 0 ? `${value}: ` : `${value}\r\n`), '')}\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      socket.pipe(upstreamSocket).pipe(socket);
    });
    forwarded.on('error', () => socket.destroy());
    forwarded.end();
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error('HTTP/2 proxy did not bind.');
  const base = `https://127.0.0.1:${address.port}`;
  try {
    await page.goto(`${base}/bootstrap`);
    await expect(page.getByTestId('bootstrap-submit')).toBeEnabled();
    await page.getByLabel('Codice monouso').fill(token);
    await page.getByLabel('Email').fill('f20-admin@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL(`${base}/`);
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const second = await page.context().newPage();
    await second.goto(`${base}/`);
    for (const tab of [page, second]) {
      const result = await tab.evaluate(async () => {
        const response = await fetch('/api/admin/capabilities');
        return { status: response.status, body: await response.json() };
      });
      expect(result.status).toBe(200);
      expect(result.body.email).toMatchObject({ available: false, reason: expect.any(String) });
    }
    await page.getByLabel('Argomento').fill('Progetto HTTP2');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Come funziona lo streaming');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Riprendere una connessione');
    const accepted = page.waitForResponse((response) => response.url().endsWith('/api/projects') && response.request().method() === 'POST');
    await page.getByTestId('create-project').click();
    const receipt = await (await accepted).json() as { projectId: string };
    // The check reads the workspace of this project.
    await expect(page.getByTestId(`project-workspace-${receipt.projectId}`)).toContainText('In preparazione');
    // The second tab is on «Oggi»: it goes to the project's address, then reloads there.
    await second.goto(`${base}/#project-${receipt.projectId}`);
    await second.reload();
    await expect(second.getByTestId(`project-workspace-${receipt.projectId}`)).toContainText('In preparazione');
    await openTab(page, 'Sessioni');
    await openTab(second, 'Sessioni');
    await page.getByLabel('ID del nodo per Progetto HTTP2').fill('node-one');
    await page.getByTestId(`activate-node-${receipt.projectId}`).click();
    await expect(second.getByTestId(`activation-version-${receipt.projectId}`)).toHaveText('1');
    await second.reload();
    await expect(second.getByTestId(`activation-version-${receipt.projectId}`)).toHaveText('1');
    await second.getByLabel('ID del nodo per Progetto HTTP2').fill('node-two');
    await second.getByTestId(`activate-node-${receipt.projectId}`).click();
    await expect(page.getByTestId(`activation-version-${receipt.projectId}`)).toHaveText('2');
    expect(http2Streams).toBeGreaterThanOrEqual(2);
    await second.close();
  } finally {
    await page.goto('about:blank').catch(() => undefined);
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
