import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { teach } from '../fixtures/adaptive';

test('aggiornare la riflessione non rinnova il confronto revocato in un’altra scheda', async ({ page }) => {
  const provider = await startProvider((kind) => kind === 'tutor' ? teach('Conta le caselle.') : undefined);
  try {
    const chat = await openStudy(page, provider, { email: 'confronto@example.test', topic: 'Aree' });
    await chat.getByRole('button', { name: 'Metodo di studio' }).click();
    const panel = page.getByRole('dialog', { name: 'Metodo di studio' });
    const consent = panel.getByLabel(/Confronta due strategie/);
    await consent.check();
    await panel.getByRole('button', { name: 'Salva preferenze' }).click();
    await expect(panel.getByText('Preferenze salvate.')).toBeVisible();
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.getByRole('button', { name: 'Metodo di studio' }).click();
    await expect(other.getByLabel(/Confronta due strategie/)).toBeChecked();
    await other.getByLabel(/Confronta due strategie/).uncheck();
    await other.getByRole('button', { name: 'Salva preferenze' }).click();
    await expect(other.getByText('Preferenze salvate.')).toBeVisible();
    await other.close();
    await panel.getByLabel('Difficoltà prevista').selectOption({ label: 'Alta' });
    await panel.getByRole('button', { name: 'Aggiorna proposta' }).click();
    await expect(panel.getByText('Proposta aggiornata.')).toBeVisible();
    await panel.getByLabel('Tempo per sessione').selectOption('5');
    await panel.getByRole('button', { name: 'Salva preferenze' }).click();
    await expect(panel.getByText('Preferenze salvate.')).toBeVisible();
    await page.keyboard.press('Escape');
    await chat.getByRole('button', { name: 'Metodo di studio' }).click();
    await expect(panel.getByLabel('Tempo per sessione')).toHaveValue('5');
    await expect(consent).not.toBeChecked();
  } finally { await provider.close(); }
});
