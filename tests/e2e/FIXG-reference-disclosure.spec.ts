import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './support/audited-test';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';
import { openTab } from '../../packages/testing/src/browser';

let directory: string;
let server: Server;
let port: number;
let environment: TestEnvironment;
let oldHosts: string | undefined;
let oldCerts: string | undefined;

function git(args: readonly string[], cwd: string, input?: Buffer, protocol?: string): Buffer {
  return execFileSync('git', args, {
    cwd, input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, ...(protocol ? { GIT_PROTOCOL: protocol } : {}) },
  });
}

function packet(payload: string): Buffer {
  const bytes = Buffer.from(payload);
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, '0')), bytes]);
}

test.beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'mentat-fixg-browser-'));
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const source = join(directory, 'source');
  const bare = join(directory, 'repository.git');
  mkdirSync(source);
  git(['init', '--bare', bare], directory);
  git(['init', source], directory);
  git(['config', 'user.email', 'fixg@example.test'], source);
  git(['config', 'user.name', 'FIXG fixture'], source);
  writeFileSync(join(source, 'README.md'), 'Reference fixture\n');
  git(['add', '.'], source);
  git(['commit', '-m', 'Initial fixture'], source);
  git(['branch', '-M', 'main'], source);
  git(['push', bare, 'main'], source);
  let protocol = 'version=0';
  server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const url = request.url ?? '';
      if (request.method === 'GET' && url.includes('/info/refs?service=git-upload-pack')) {
        const header = request.headers['git-protocol'];
        protocol = (Array.isArray(header) ? header[0] : header) ?? 'version=0';
        const advertisement = git(['upload-pack', '--stateless-rpc', '--advertise-refs', bare], directory, undefined, protocol);
        response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
        response.end(protocol === 'version=2' ? advertisement : Buffer.concat([packet('# service=git-upload-pack\n'), Buffer.from('0000'), advertisement]));
        return;
      }
      if (request.method === 'POST' && url.endsWith('/git-upload-pack')) {
        const result = git(['upload-pack', '--stateless-rpc', bare], directory, Buffer.concat(chunks), protocol);
        response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' }).end(result);
        return;
      }
      response.writeHead(404).end();
    })().catch(() => response.writeHead(500).end());
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  port = (server.address() as AddressInfo).port;
  oldHosts = process.env.MENTAT_GIT_INTERNAL_HOSTS;
  oldCerts = process.env.NODE_EXTRA_CA_CERTS;
  process.env.MENTAT_GIT_INTERNAL_HOSTS = `127.0.0.1:${port}`;
  process.env.NODE_EXTRA_CA_CERTS = cert;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
});

test.afterAll(async () => {
  await environment?.close();
  if (server) {
    server.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    server.close(() => closed.resolve());
    await closed.promise;
  }
  if (oldHosts === undefined) delete process.env.MENTAT_GIT_INTERNAL_HOSTS; else process.env.MENTAT_GIT_INTERNAL_HOSTS = oldHosts;
  if (oldCerts === undefined) delete process.env.NODE_EXTRA_CA_CERTS; else process.env.NODE_EXTRA_CA_CERTS = oldCerts;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

test('does not start the import from a reference choice while the provider disclosure is unavailable', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: environment.baseUrl ?? undefined });
  try {
    const page = await context.newPage();
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(await createBootstrapCode(environment));
    await page.getByLabel('Email').fill('fixg-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await page.getByLabel('Argomento').fill('Scelta del riferimento');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('La struttura');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Leggere il codice');
    await page.getByTestId('create-project').click();
    await openTab(page, 'Repository');
    const repository = page.getByRole('region', { name: 'Repository Git per Scelta del riferimento' });
    await repository.getByLabel('URL HTTPS del repository').fill(`https://127.0.0.1:${port}/repository.git`);
    await repository.getByRole('button', { name: 'Importa repository' }).click();
    const references = repository.getByRole('list', { name: 'Riferimenti Git disponibili' });
    await expect(references.getByRole('button', { name: /refs\/heads\/main/ })).toBeVisible();

    await page.route('**/api/account/provider-disclosures', (route) => route.abort());
    const importCommands: string[] = [];
    page.on('request', (request) => {
      if (request.url().includes('/commands/import_repository')) importCommands.push(request.url());
    });
    await page.reload();
    const choice = references.getByRole('button', { name: /refs\/heads\/main/ });
    await expect(choice).toBeVisible();
    await expect(repository.getByText('Il contenuto verrà inviato a: informativa non disponibile.')).toBeVisible();
    await expect(choice).toBeDisabled();
    await choice.click({ force: true });
    await expect(choice).toBeDisabled();
    expect(importCommands).toEqual([]);

    await page.unroute('**/api/account/provider-disclosures');
    await page.reload();
    await expect(repository.getByText(/Il contenuto verrà inviato a: (?!informativa non disponibile)/).first()).toBeVisible();
    await expect(choice).toBeEnabled();
  } finally {
    await context.close();
  }
});
