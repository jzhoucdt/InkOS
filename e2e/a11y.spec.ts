import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';

const ARIA_CONTRACT_RULES = [
  'aria-allowed-attr',
  'aria-required-children',
  'aria-prohibited-attr',
  'nested-interactive',
];

const BLOCKING_IMPACTS = new Set(['critical', 'serious']);

async function assertNoBlockingAriaViolations(page: Page, viewName: string) {
  const results = await new AxeBuilder({ page })
    .withRules(ARIA_CONTRACT_RULES)
    .analyze();

  const blocking = results.violations.filter((violation) =>
    violation.impact ? BLOCKING_IMPACTS.has(violation.impact) : true,
  );

  expect(
    blocking,
    `${viewName} has blocking ARIA/nesting violations:\n${JSON.stringify(blocking, null, 2)}`,
  ).toEqual([]);
}

async function openWorkspaceCanvas(page: Page) {
  await page.goto('/');
  const createButton = page.getByRole('button', { name: '新建工作区' }).first();
  await createButton.waitFor({ state: 'visible', timeout: 15_000 });
  await createButton.click();
  const confirmButton = page.getByRole('button', { name: '创建并进入' });
  await confirmButton.waitFor({ state: 'visible', timeout: 15_000 });
  await confirmButton.click();
  await page.locator('.ink-canvas[role="region"]').first().waitFor({ state: 'visible', timeout: 15_000 });
}

test.describe('WCAG 2.2 Level A ARIA contract smoke suite', () => {
  test('Workspace canvas, TopBar, WorkspaceTabs, and DockGroup pass axe checks', async ({ page }) => {
    await openWorkspaceCanvas(page);
    await expect(page.locator('.ink-canvas[role="region"][aria-label="墨迹画布"]').first()).toBeVisible();
    await expect(page.locator('nav[aria-label="工作区标签页"]').first()).toBeVisible();
    await expect(page.locator('nav.study-dock-tab-list[aria-label="标签"]').first()).toBeVisible();

    if (process.env.CAPTURE_A11Y_SCREENSHOTS) {
      await page.screenshot({ path: '/tmp/a11y-workspace-canvas.png' });
    }
    await assertNoBlockingAriaViolations(page, 'Workspace canvas');
  });

  test('Settings modal (Appearance tab with UI scale LiquidSegmented) passes axe checks', async ({ page }) => {
    await openWorkspaceCanvas(page);
    await page.getByRole('button', { name: '设置', exact: true }).click();
    const appearanceTab = page.getByRole('tab', { name: '外观' });
    await appearanceTab.waitFor({ state: 'visible' });
    await appearanceTab.click();
    await expect(page.locator('button[data-ui-scale-option]').first()).toBeVisible();

    if (process.env.CAPTURE_A11Y_SCREENSHOTS) {
      await page.screenshot({ path: '/tmp/a11y-settings-modal.png' });
    }
    await assertNoBlockingAriaViolations(page, 'Settings modal');
  });

  test('Command Palette passes axe checks with zero nested-interactive violations', async ({ page }) => {
    await openWorkspaceCanvas(page);
    await page.getByRole('button', { name: '搜索 (Ctrl+K / Ctrl+F)' }).click();
    await expect(page.getByRole('dialog', { name: '搜索与命令' })).toBeVisible();
    await expect(page.getByRole('listbox', { name: '结果' })).toBeVisible();

    if (process.env.CAPTURE_A11Y_SCREENSHOTS) {
      await page.screenshot({ path: '/tmp/a11y-command-palette.png' });
    }
    await assertNoBlockingAriaViolations(page, 'Command Palette');
  });
});
