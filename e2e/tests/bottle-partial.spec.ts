import { expect, test } from '@playwright/test';
import {
  expectMinTapTarget,
  expectNoHorizontalOverflow,
  setupAuthenticatedBaby,
} from '../helpers/app.js';

test.describe('Partial Bottle Logging', () => {
  test('logs, persists, removes, and finishes partial amounts on an active bottle', async ({
    page,
  }) => {
    await setupAuthenticatedBaby(page, { babyName: 'PartialE2E' });

    const bottleCard = page.getByRole('region', { name: 'Bottle Feeding' });
    await bottleCard
      .getByRole('button', { name: 'Start Bottle', exact: true })
      .click();
    await expect(bottleCard.getByText('Bottle in progress')).toBeVisible();

    // Log first partial via +30 ml preset
    await bottleCard
      .getByRole('button', { name: 'Log Partial', exact: true })
      .click();
    const partialDialog1 = page.getByRole('dialog', {
      name: 'Log Partial Bottle',
    });
    await expect(partialDialog1).toBeVisible();
    await partialDialog1.getByRole('button', { name: '+30 ml' }).click();
    await expect(partialDialog1.locator('#bottle-partial-volume')).toHaveValue(
      '30',
    );
    await expect(
      partialDialog1.getByText(/Starts a bottle timer with 30 ml logged\./i),
    ).toHaveCount(0);
    await partialDialog1
      .getByRole('button', { name: 'Add Partial', exact: true })
      .click();
    await expect(partialDialog1).toBeHidden();

    await expect(bottleCard.getByText('Logged so far: 30 ml')).toBeVisible();

    // Persists across reload
    await page.reload();
    const bottleReloaded = page.getByRole('region', { name: 'Bottle Feeding' });
    await expect(bottleReloaded.getByText('Logged so far: 30 ml')).toBeVisible();

    // Log second partial (20 ml)
    await bottleReloaded
      .getByRole('button', { name: 'Log Partial', exact: true })
      .click();
    const partialDialog2 = page.getByRole('dialog', {
      name: 'Log Partial Bottle',
    });
    await expect(partialDialog2.getByText('Logged so far: 30 ml')).toBeVisible();
    await partialDialog2.locator('#bottle-partial-volume').fill('20');
    await expect(
      partialDialog2.getByText('New total: 50 ml (30 ml + 20 ml)'),
    ).toBeVisible();
    await partialDialog2
      .getByRole('button', { name: 'Add Partial', exact: true })
      .click();
    await expect(partialDialog2).toBeHidden();

    await expect(bottleReloaded.getByText('Logged so far: 50 ml')).toBeVisible();
    await expect(bottleReloaded.getByText('(30 ml + 20 ml)')).toBeVisible();

    // Remove the 20 ml partial -> reverts to 30 ml
    await bottleReloaded
      .getByRole('button', { name: 'Log Partial', exact: true })
      .click();
    const partialDialog3 = page.getByRole('dialog', {
      name: 'Log Partial Bottle',
    });
    await partialDialog3
      .getByRole('button', { name: 'Remove 20 ml partial' })
      .click();
    await expect(partialDialog3.getByText('Logged so far: 30 ml')).toBeVisible();
    await partialDialog3.getByRole('button', { name: 'Close modal' }).click();
    await expect(partialDialog3).toBeHidden();

    await expect(bottleReloaded.getByText('Logged so far: 30 ml')).toBeVisible();

    // Finish & add 25 ml additional -> auto-updates total to 55 ml
    await bottleReloaded
      .getByRole('button', { name: 'Finish & Log Volume' })
      .click();
    const finishDialog = page.getByRole('dialog', {
      name: 'Finish Bottle Feed',
    });
    await expect(finishDialog.getByText('Logged so far: 30 ml')).toBeVisible();
    await finishDialog.locator('#bottle-additional-volume').fill('25');
    await expect(finishDialog.locator('#bottle-volume')).toHaveValue('55');
    await finishDialog
      .getByRole('button', { name: 'Save Bottle', exact: true })
      .click();
    await expect(finishDialog).toBeHidden();

    // Timeline shows 55 ml (30 ml + 25 ml)
    await page.getByRole('button', { name: /^Timeline$/i }).first().click();
    await expect(
      page.getByRole('main').getByText('55 ml (30 ml + 25 ml)'),
    ).toBeVisible();
  });

  test('starts a bottle timer from idle Log Partial, works via ActiveTimersBanner, and passes 320px/zh-CN checks', async ({
    page,
  }) => {
    await setupAuthenticatedBaby(page, { babyName: 'IdlePartialBaby' });

    const bottleCard = page.getByRole('region', { name: 'Bottle Feeding' });
    const idlePartialBtn = bottleCard.getByRole('button', {
      name: 'Log Partial',
      exact: true,
    });
    await expect(idlePartialBtn).toBeVisible();

    // Responsive 320x568 check while idle
    await page.setViewportSize({ width: 320, height: 568 });
    await expectNoHorizontalOverflow(page);
    await expectMinTapTarget(idlePartialBtn, 44);
    await page.setViewportSize({ width: 1280, height: 800 });

    // Start bottle via idle Log Partial with 30 ml formula
    await idlePartialBtn.click();
    const partialDialog = page.getByRole('dialog', {
      name: 'Log Partial Bottle',
    });
    await partialDialog.locator('#bottle-partial-volume').fill('30');
    await partialDialog
      .locator('#bottle-partial-milk-type')
      .selectOption('formula');
    await expect(
      partialDialog.getByText('Starts a bottle timer with 30 ml logged.'),
    ).toBeVisible();
    await partialDialog
      .getByRole('button', { name: 'Add Partial', exact: true })
      .click();
    await expect(partialDialog).toBeHidden();

    await expect(bottleCard.getByText('Bottle in progress')).toBeVisible();
    await expect(bottleCard.getByText('Logged so far: 30 ml')).toBeVisible();

    // Responsive 320x568 check while active
    await page.setViewportSize({ width: 320, height: 568 });
    await expectNoHorizontalOverflow(page);
    await expectMinTapTarget(
      bottleCard.getByRole('button', { name: 'Log Partial', exact: true }),
      44,
    );

    // Check zh-CN localized labels
    await page.setViewportSize({ width: 1280, height: 800 });
    await page
      .getByTestId('language-switcher')
      .getByRole('button', { name: '中文' })
      .click();
    await expect(
      page.getByRole('button', { name: '记部分奶量', exact: true }),
    ).toBeVisible();
    await expect(page.getByText('已记录：30 毫升')).toBeVisible();

    // Switch back to EN to verify ActiveTimersBanner on Timeline
    await page
      .getByTestId('language-switcher')
      .getByRole('button', { name: 'EN' })
      .click();
    await page.getByRole('button', { name: /^Timeline$/i }).first().click();

    const bannerPartialBtn = page.getByRole('button', {
      name: 'Log partial bottle',
      exact: true,
    });
    await expect(bannerPartialBtn).toBeVisible();
    await expect(page.getByText('· 30 ml', { exact: true })).toBeVisible();

    await bannerPartialBtn.click();
    const bannerDialog = page.getByRole('dialog', {
      name: 'Log Partial Bottle',
    });
    await expect(bannerDialog.getByText('Logged so far: 30 ml')).toBeVisible();
    await bannerDialog.getByRole('button', { name: 'Close modal' }).click();

    // Finish without additional milk -> 30 ml saved in Timeline
    await page.getByRole('button', { name: /^Dashboard$/i }).first().click();
    await page
      .getByRole('region', { name: 'Bottle Feeding' })
      .getByRole('button', { name: 'Finish & Log Volume' })
      .click();
    const finishDialog = page.getByRole('dialog', {
      name: 'Finish Bottle Feed',
    });
    await expect(finishDialog.locator('#bottle-volume')).toHaveValue('30');
    await finishDialog
      .getByRole('button', { name: 'Save Bottle', exact: true })
      .click();
    await expect(finishDialog).toBeHidden();

    await page.getByRole('button', { name: /^Timeline$/i }).first().click();
    await expect(
      page.getByRole('main').getByText(/30 ml · Formula/),
    ).toBeVisible();
  });
});
