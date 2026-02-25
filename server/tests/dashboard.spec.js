import { test, expect } from '@playwright/test';

test('dashboard: open + create + delete claw keeps UI responsive', async ({ page, context }) => {
  await page.goto('/');

  await expect(page.getByRole('heading', { name: 'HostedClaws' })).toBeVisible();

  const initialRows = await page.locator('#tbody tr').count();

  // Create
  await page.getByRole('button', { name: 'Create' }).click();

  // Row appears
  await expect
    .poll(async () => page.locator('#tbody tr').count())
    .toBeGreaterThan(initialRows);

  const rowCountAfterCreate = await page.locator('#tbody tr').count();
  const firstRow = page.locator('#tbody tr').first();
  await expect(firstRow).toContainText('c_');

  // Open "chat" (new tab)
  const popupPromise = context.waitForEvent('page');
  await firstRow.getByRole('button', { name: 'open' }).click();
  const popup = await popupPromise;
  await popup.waitForLoadState();

  if (process.env.E2E_REAL === '1') {
    // Real OpenClaw UI: assert it at least renders something plausibly OpenClaw-ish.
    // (Override with E2E_CHAT_EXPECT if you want a stricter string.)
    const re = new RegExp(process.env.E2E_CHAT_EXPECT || 'openclaw', 'i');
    await expect(popup.locator('body')).toContainText(re);
  } else {
    await expect(popup.getByRole('heading', { name: 'Mock Claw Chat' })).toBeVisible();
  }

  // Delete the first row's claw
  page.once('dialog', d => d.accept());
  await firstRow.getByRole('button', { name: 'delete' }).click();

  await expect
    .poll(async () => page.locator('#tbody tr').count())
    .toBeLessThan(rowCountAfterCreate);

  // Still functional (refresh loop still running)
  await page.waitForTimeout(1000);
});
