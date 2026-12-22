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
  await expect(page.getByRole('heading', { name: 'Create your account' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Username' }).fill('admin');
  await expectAccessible(page);
  await page.getByRole('textbox', { name: 'Password', exact: true }).fill('a sufficiently long password');
  await page.getByRole('textbox', { name: 'Confirm password', exact: true }).fill('a sufficiently long password');
  await page.getByRole('button', { name: 'Create account' }).click();

  await expect(page.getByRole('heading', { name: 'Websites', exact: true })).toBeVisible();
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Create website' }).click();
  await page.getByLabel('Website name').fill('Documentation');
  await page.getByLabel('Application type').selectOption('static');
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
  await page.getByRole('button', { name: 'Documentation' }).click();
  await page.getByRole('button', { name: 'Files' }).click();
  await expectAccessible(page);
  await expect(page.getByRole('button', { name: 'New text file' })).toBeVisible();
  await page.getByRole('button', { name: 'New text file' }).click();
  await page.getByLabel('File name').fill('index.html');
  await page.getByRole('button', { name: 'Continue' }).click();
  const editor = page.getByLabel('File contents');
  await expect(editor).toBeVisible();
  await editor.fill('<h1>Created in the browser</h1>');
  await page.getByRole('button', { name: 'Save file' }).click();
  await expect(page.getByRole('cell', { name: 'index.html' })).toBeVisible();

  await page.getByRole('navigation', { name: 'Panel sections' }).getByRole('button', { name: 'Settings' }).click();
  await expect(page.getByRole('heading', { name: 'Settings' })).toBeVisible();
  await expectAccessible(page);
  await page.getByLabel('Color scheme').selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'dark');
  await expectAccessible(page);
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'dark');
  await page.getByRole('navigation', { name: 'Panel sections' }).getByRole('button', { name: 'Settings' }).click();
  await page.getByLabel('Color scheme').selectOption('light');
  await expect(page.locator('html')).toHaveAttribute('data-bs-theme', 'light');
  await page.getByRole('textbox', { name: 'Current password', exact: true }).fill('a sufficiently long password');
  await page.getByRole('textbox', { name: 'New password', exact: true }).fill('another sufficiently long password');
  await page.getByRole('textbox', { name: 'Confirm new password', exact: true }).fill('another sufficiently long password');
  await page.getByRole('button', { name: 'Change password' }).click();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await page.getByRole('textbox', { name: 'Password', exact: true }).fill('another sufficiently long password');
  await page.getByRole('textbox', { name: 'Username' }).fill('admin');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: 'Websites' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'Documentation' })).toBeVisible();
  await expectAccessible(page);
  await page.screenshot({ path: testInfo.outputPath('panel-mobile.png'), fullPage: true });
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
  expect(failedRequests).toEqual([]);
});
