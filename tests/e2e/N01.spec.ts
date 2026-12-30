import type { Page } from '@playwright/test';
import type { Notebook } from '../../packages/contract/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

// The coloured margin identifies the actual pixels, independently of the caption and OCR text.
function scan(page: Page, line: string, colour: string) {
  return page.evaluate(({ line, colour }) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1050;
    canvas.height = 210;
    const pen = canvas.getContext('2d')!;
    pen.fillStyle = 'white';
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.fillStyle = colour;
    pen.fillRect(0, 0, 30, canvas.height);
    pen.fillStyle = 'black';
    pen.font = '40px sans-serif';
    pen.fillText('Prova di taratura', 62, 70);
    pen.fillText(line, 62, 150);
    return canvas.toDataURL();
  }, { line, colour });
}

async function margin(page: Page, src: string) {
  return page.evaluate(async (url) => {
    const picture = new Image();
    picture.src = url;
    await picture.decode();
    const pen = document.createElement('canvas').getContext('2d')!;
    pen.drawImage(picture, 0, 0);
    const [red, , blue] = pen.getImageData(12, 12, 1, 1).data;
    return red! > 180 && blue! < 60 ? 'red' : blue! > 180 && red! < 60 ? 'blue' : 'unknown';
  }, src);
}

function pictures(request: string) {
  const { messages } = JSON.parse(request) as { messages: { role: string; content: string | { type: string; image_url?: { url: string } }[] }[] };
  return messages.flatMap(({ role, content }) => role === 'user' && Array.isArray(content)
    ? content.flatMap((part) => part.type === 'image_url' && part.image_url ? [part.image_url.url] : []) : []);
}

test('la pagina cercata e quella indicata arrivano al Tutor, non al turno successivo né a un altro progetto', async ({ page, browser }) => {
  const requests: string[] = [];
  const provider = await startProvider((_, body) => {
    requests.push(body);
    if (requests.length === 2) return { name: 'search_notebook', args: { query: 'valvola ambra' } };
    return explainAnswer(`Lettura numero ${requests.length}.`);
  });
  try {
    const chat = await openStudy(page, provider, { email: 'n01@example.test', topic: 'Taratura', imageInput: true });
    await expect(chat).toContainText('Lettura numero 1.');
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const root = `/api/projects/${projectId}`;
    const getBook = async () => await (await page.request.get(`${root}/notebook`)).json() as Notebook;
    const control = (name: string) => page.getByTestId(`notebook-${name}`);
    const reader = control('reader-text');
    const red = await scan(page, 'Chiudere la valvola ambra a 24 bar.', 'red');
    const blue = await scan(page, 'Controllare il manometro blu a 51 bar.', 'blue');
    await page.getByTestId(`study-section-notebook-${projectId}`).click();
    await control('add').click();
    await control('file').setInputFiles({ name: 'Manuale.md', mimeType: 'text/markdown', buffer: Buffer.from(`![A](${red})\n\n![B](${blue})`) });
    await control('import-submit').click();
    await expect(reader).toContainText('valvola ambra');
    await expect(reader).toContainText('manometro blu');
    const [source] = (await getBook()).sources;
    expect(source).toMatchObject({ searchable: true, figures: 2, recognized: 2 });
    expect(requests).toHaveLength(1);
    await control('tutor').click();
    await chat.getByTestId('tutor-message').fill('Quale valvola usa il manuale?');
    await chat.getByTestId('tutor-send').click();
    const answer = chat.locator('[data-author="tutor"]').filter({ hasText: 'Lettura numero 3.' });
    await expect(answer.locator('q')).toContainText('valvola ambra');
    expect(pictures(requests[1]!)).toHaveLength(0);
    expect(requests[2]!.includes('manometro blu')).toBe(false);
    expect(requests[2]!.includes('valvola ambra')).toBe(true);
    const sent = pictures(requests[2]!);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(await margin(page, sent[0]!)).toBe('red');
    const full = await answer.locator('.nb-illustration a[target="_blank"]').getAttribute('href');
    expect(await margin(page, full!)).toBe('red');
    const thumbnail = answer.locator('.nb-illustration img');
    await thumbnail.scrollIntoViewIfNeeded();
    await expect.poll(() => thumbnail.evaluate((img) => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    const anonymous = await browser.newContext();
    try {
      expect([401, 404]).toContain((await anonymous.request.get(new URL(full!, page.url()).href)).status());
    } finally { await anonymous.close(); }
    const second = await page.request.post('/api/projects', { data: { commandId: newCommandId(), topic: 'Altro', goal: { expectedKnowledge: 'Le fonti', expectedCapabilities: 'Capirle' } } });
    const other = (await second.json() as { projectId: string }).projectId;
    expect(other).toBeTruthy();
    expect((await page.request.get(full!.replace(projectId, other))).status()).toBe(404);
    const book = await getBook();
    expect(JSON.stringify(book).includes('base64,')).toBe(false);
    expect(book.links).toMatchObject([{ sourceId: source!.sourceId, image: { label: 'A', recognized: true }, author: 'tutor' }]);
    await answer.locator('.notebook-citation').click();
    await expect(page).toHaveURL(new RegExp(`/r/${book.links[0]!.linkId}$`));
    await page.reload();
    await expect(reader).toContainText('valvola ambra');
    await reader.getByRole('button', { name: /^Seleziona immagine: B/ }).click();
    await control('reader-ask').click();
    const reply = chat.locator('[data-author="tutor"]').filter({ hasText: 'Lettura numero 4.' });
    await expect(reply.locator('q')).toContainText('manometro blu');
    expect(pictures(requests[3]!)).toHaveLength(1);
    expect(await margin(page, pictures(requests[3]!)[0]!)).toBe('blue');
    await chat.getByTestId('tutor-message').fill('Ora cambiamo tema.');
    await chat.getByTestId('tutor-send').click();
    await expect(chat).toContainText('Lettura numero 5.');
    expect(requests[4]!.includes('data:image/')).toBe(false);
    page.once('dialog', (dialog) => dialog.accept());
    await control('remove').click();
    await expect(control('page')).toContainText('Il Notebook è vuoto');
    expect((await getBook()).links).toEqual([]);
    expect((await page.request.get(full!)).status()).toBe(404);
  } finally { await provider.close(); }
});
