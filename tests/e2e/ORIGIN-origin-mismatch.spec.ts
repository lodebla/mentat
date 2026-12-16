import { createServer, request as httpRequest } from 'node:http';
import { expect, test } from './support/audited-test';

// ORIGIN: a proxy like nginx with `proxy_set_header Host $host`, which drops the port: the server computes its own origin without it,
// and the browser's is refused. The login and bootstrap pages say so before any attempt; served directly, they say nothing.
test('login and bootstrap pages name both addresses and the remedy when the proxy does not keep Host', async ({ page }) => {
  const upstream = process.env.MENTAT_BASE_URL;
  if (!upstream) throw new Error('The e2e harness did not provide the URL.');
  const proxy = createServer((incoming, outgoing) => {
    const target = new URL(incoming.url ?? '/', upstream);
    const forwarded = httpRequest(target, { method: incoming.method, headers: { ...incoming.headers, host: '127.0.0.1' } }, (response) => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    forwarded.on('error', () => outgoing.destroy());
    outgoing.on('close', () => forwarded.destroy());
    incoming.pipe(forwarded);
  });
  const listening = Promise.withResolvers<void>();
  proxy.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = proxy.address();
  if (!address || typeof address === 'string') throw new Error('The proxy did not bind.');
  const browserOrigin = `http://127.0.0.1:${address.port}`;
  try {
    await page.goto(`${browserOrigin}/login`);
    const notice = page.getByTestId('origin-mismatch');
    await expect(notice).toBeVisible();
    await expect(notice).toHaveText(`Il browser è su ${browserOrigin}, ma il server si aspetta http://127.0.0.1 o https://127.0.0.1: le richieste di questa pagina sarebbero rifiutate. `
      + `Imposta MENTAT_PUBLIC_URL=${browserOrigin} nell’ambiente del server, oppure fai inoltrare al proxy l’host originale, porta compresa (intestazione Host; in nginx proxy_set_header Host $http_host).`);

    // The attempt is refused for that reason, and the page says which.
    await page.getByLabel('Email').fill('origin@example.test');
    await page.getByLabel('Password').fill('an-origin-check-password');
    await page.getByTestId('login-submit').click();
    await expect(page.getByRole('alert').filter({ hasText: 'Accesso rifiutato dal controllo dell’origine' })).toContainText(browserOrigin);

    await page.goto(`${browserOrigin}/bootstrap`);
    await expect(page.getByTestId('origin-mismatch')).toContainText(`Il browser è su ${browserOrigin}, ma il server si aspetta http://127.0.0.1 o https://127.0.0.1`);

    // Same page, reached with the Host the browser sent: no message.
    for (const path of ['/login', '/bootstrap']) {
      await page.goto(new URL(path, upstream).toString());
      await expect(page.getByTestId(path === '/login' ? 'login-submit' : 'bootstrap-submit')).toBeEnabled();
      await expect(page.getByTestId('origin-mismatch')).toHaveCount(0);
    }
  } finally {
    proxy.closeAllConnections();
    const closed = Promise.withResolvers<void>();
    proxy.close(() => closed.resolve());
    await closed.promise;
  }
});
