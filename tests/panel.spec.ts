import { expect, test } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';

async function expectAccessible(page: Page) {
  await expect.poll(() => page.locator('[role="alert"]').evaluateAll((elements) => elements.every((element) => getComputedStyle(element).opacity === '1'))).toBe(true);
  const results = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa']).analyze();
  expect(results.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    help: violation.help,
    targets: violation.nodes.map((node) => ({ target: node.target, failure: node.failureSummary })),
  }))).toEqual([]);
}

test('administrator creates and configures a website', async ({ page }, testInfo) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedRequests: string[] = [];
  page.on('console', (message) => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('requestfailed', (request) => failedRequests.push(`${request.method()} ${request.url()}`));

  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Create administrator' })).toBeVisible();
  await expectAccessible(page);
  await page.getByRole('textbox', { name: 'Password', exact: true }).fill('a sufficiently long password');
  await page.getByRole('textbox', { name: 'Confirm password', exact: true }).fill('a sufficiently long password');
  await page.getByRole('button', { name: 'Create administrator' }).click();

  await expect(page.getByRole('heading', { name: 'Websites' })).toBeVisible();
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Create website' }).click();
  await page.getByLabel('Website name').fill('Documentation');
  await page.getByRole('combobox', { name: 'Application type' }).click();
  await page.getByRole('option', { name: 'Static' }).click();
  await page.getByLabel('Domains').fill('docs.example.test');
  await page.getByRole('dialog').getByRole('button', { name: 'Create website' }).click();

  await expect(page.getByRole('cell', { name: 'Documentation' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('heading', { name: 'Websites' })).toBeVisible();
  const [documentWidth, viewportWidth] = await Promise.all([
    page.evaluate(() => document.documentElement.scrollWidth),
    page.evaluate(() => window.innerWidth),
  ]);
  expect(documentWidth).toBeLessThanOrEqual(viewportWidth);
  const websiteRow = page.getByRole('row').filter({ hasText: 'Documentation' });
  await websiteRow.focus();
  await websiteRow.press('Space');
  await page.getByRole('tab', { name: 'Files' }).click();
  await expectAccessible(page);
  await expect(page.getByRole('button', { name: 'New text file' })).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept('index.html'));
  await page.getByRole('button', { name: 'New text file' }).click();
  const editor = page.getByLabel('File contents');
  await expect(editor).toBeVisible();
  await editor.fill('<h1>Created in the browser</h1>');
  await page.getByRole('button', { name: 'Save file' }).click();
  await expect(page.getByRole('cell', { name: 'index.html' })).toBeVisible();

  await page.getByRole('tablist', { name: 'Panel sections' }).getByRole('tab', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expectAccessible(page);
  await page.getByText('Dark', { exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-mantine-color-scheme', 'dark');
  await expectAccessible(page);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-mantine-color-scheme', 'dark');
  await page.getByRole('tablist', { name: 'Panel sections' }).getByRole('tab', { name: 'Settings' }).click();
  await page.getByText('Light', { exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-mantine-color-scheme', 'light');
  await page.getByRole('textbox', { name: 'Current password', exact: true }).fill('a sufficiently long password');
  await page.getByRole('textbox', { name: 'New password', exact: true }).fill('another sufficiently long password');
  await page.getByRole('textbox', { name: 'Confirm new password', exact: true }).fill('another sufficiently long password');
  await page.getByRole('button', { name: 'Change password' }).click();
  await expect(page.getByText('Other panel sessions were signed out.')).toBeVisible();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Password', exact: true }).fill('another sufficiently long password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Websites' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Documentation' })).toBeVisible();
  await expectAccessible(page);
  await page.screenshot({ path: testInfo.outputPath('panel-mobile.png'), fullPage: true });
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(failedRequests).toEqual([]);
});
