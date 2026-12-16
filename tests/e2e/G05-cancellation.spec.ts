import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './support/audited-test';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';
import { openOnlyProject, openTab } from '../../packages/testing/src/browser';

let directory: string;
let server: Server;
let port: number;
let environment: TestEnvironment;
let oldHosts: string | undefined;
let oldCerts: string | undefined;
const entered = Promise.withResolvers<void>();

test.beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'mentat-g05-browser-'));
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
    response.write('001e');
    entered.resolve();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  oldHosts = process.env.MENTAT_GIT_INTERNAL_HOSTS;
  oldCerts = process.env.NODE_EXTRA_CA_CERTS;
  process.env.MENTAT_GIT_INTERNAL_HOSTS = `127.0.0.1:${port}`;
  process.env.NODE_EXTRA_CA_CERTS = cert;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
});

test.afterAll(async () => {
  await environment?.close();
  server?.closeAllConnections();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (oldHosts === undefined) delete process.env.MENTAT_GIT_INTERNAL_HOSTS; else process.env.MENTAT_GIT_INTERNAL_HOSTS = oldHosts;
  if (oldCerts === undefined) delete process.env.NODE_EXTRA_CA_CERTS; else process.env.NODE_EXTRA_CA_CERTS = oldCerts;
  if (directory) rmSync(directory, { recursive: true, force: true });
});

test('two tabs observe a cancelled repository import after reload', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: environment.baseUrl ?? undefined });
  try {
    const page = await context.newPage();
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(await createBootstrapCode(environment));
    await page.getByLabel('Email').fill('g05-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await page.getByLabel('Argomento').fill('Importazione annullata');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('La struttura');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Leggere il codice');
    await page.getByTestId('create-project').click();
    await openTab(page, 'Repository');
    const repository = page.getByRole('region', { name: 'Repository Git per Importazione annullata' });
    await expect(repository).toBeVisible();
    const mirror = await context.newPage();
    await openOnlyProject(mirror);
    await openTab(mirror, 'Repository');
    await repository.getByLabel('URL HTTPS del repository').fill(`https://127.0.0.1:${port}/repository.git`);
    await repository.getByRole('button', { name: 'Importa repository' }).click();
    await entered.promise;
    await expect(repository.getByRole('button', { name: 'Annulla' })).toBeVisible();
    const mirrorRepository = mirror.getByRole('region', { name: 'Repository Git per Importazione annullata' });
    await expect(mirrorRepository.getByRole('button', { name: 'Annulla' })).toBeVisible();
    await expect(mirrorRepository.getByRole('button', { name: 'Importazione in corso…' })).toBeDisabled();
    await expect(page.getByTestId('provisional-response')).toContainText('Lavoro in corso');
    await mirrorRepository.getByRole('button', { name: 'Annulla' }).click();
    await expect(repository.getByText('Annullata dal learner.')).toBeVisible();
    await page.reload();
    await expect(repository.getByText('Annullata dal learner.')).toBeVisible();
    await expect(repository.getByRole('button', { name: 'Riprova' })).toHaveCount(0);
    await repository.getByRole('button', { name: 'Cronologia importazioni' }).click();
    await expect(repository.getByRole('region', { name: 'Cronologia importazioni' })).toContainText('Annullata dal learner');
  } finally {
    await context.close();
  }
});
