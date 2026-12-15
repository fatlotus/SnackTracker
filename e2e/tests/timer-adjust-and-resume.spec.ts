import { expect, test } from '@playwright/test';
import {
  expectMinTapTarget,
  expectNoHorizontalOverflow,
  setupAuthenticatedBaby,
} from '../helpers/app.js';

test.describe('Active Timer ±1m Start Adjustment & <3m Session Resume', () => {
  test('adjusts active timer start time by ±1m across all 5 cards, persists reload, and passes 320x568 tap/overflow checks', async ({
    page,
  }) => {
    await setupAuthenticatedBaby(page, { babyName: 'AdjustBaby' });

    // 1. Bottle Feeding: +1m disabled initially, -1m adds 1m & persists reload, +1m restores, Finish modal uses adjusted start
    const bottleCard = page.getByRole('region', { name: 'Bottle Feeding' });
    await bottleCard.getByRole('button', { name: 'Start Bottle' }).click();
    await expect(bottleCard.getByText('Bottle in progress')).toBeVisible();

    const bottleEarlier = bottleCard.getByRole('button', {
      name: /Move Bottle Feeding start time 1 minute earlier/i,
    });
    const bottleLater = bottleCard.getByRole('button', {
      name: /Move Bottle Feeding start time 1 minute later/i,
    });
    await expect(bottleEarlier).toBeEnabled();
    await expect(bottleLater).toBeDisabled();

    const bottleClock = bottleCard.locator('.tabular-nums-clock').first();
    const initialStartedText = await bottleCard
      .getByText(/^Started /i)
      .innerText();
    await bottleEarlier.click();

    await expect(bottleLater).toBeEnabled();
    await expect(bottleCard.getByText(/^Started /i)).not.toHaveText(
      initialStartedText,
    );
    await expect(bottleClock).toHaveText(/^01:[0-2]\d$/);

    // Reload persistence
    await page.reload();
    const bottleReloaded = page.getByRole('region', { name: 'Bottle Feeding' });
    const bottleReloadedClock = bottleReloaded.locator('.tabular-nums-clock').first();
    const bottleLaterReloaded = bottleReloaded.getByRole('button', {
      name: /Move Bottle Feeding start time 1 minute later/i,
    });
    await expect(bottleLaterReloaded).toBeEnabled();
    await expect(bottleReloadedClock).toHaveText(/^01:[0-2]\d$/);

    // Move +1m back to ~00:0x -> +1m becomes disabled again
    await bottleLaterReloaded.click();
    await expect(bottleReloadedClock).toHaveText(/^00:[0-2]\d$/);
    await expect(bottleLaterReloaded).toBeDisabled();

    // Move -1m again and finish Bottle via modal
    await bottleReloaded
      .getByRole('button', {
        name: /Move Bottle Feeding start time 1 minute earlier/i,
      })
      .click();
    await expect(bottleReloadedClock).toHaveText(/^01:[0-2]\d$/);
    await bottleReloaded
      .getByRole('button', { name: 'Finish & Log Volume' })
      .click();
    const bottleDialog = page.getByRole('dialog', {
      name: 'Finish Bottle Feed',
    });
    await expect(bottleDialog).toBeVisible();
    await expect(bottleDialog.locator('#bottle-duration')).toHaveValue('1');
    await bottleDialog.locator('#bottle-volume').fill('90');
    await bottleDialog.getByRole('button', { name: 'Save Bottle' }).click();
    await expect(bottleDialog).toBeHidden();

    // 2. Breastfeeding: -1m / +1m also updates Left segment after switching to Right
    const breastCard = page.getByRole('region', { name: 'Breastfeeding' });
    await breastCard.getByRole('button', { name: 'Start Left' }).click();
    await page.waitForTimeout(1100);
    await breastCard.getByRole('button', { name: 'Switch' }).click();

    const breastEarlier = breastCard.getByRole('button', {
      name: /Move Breastfeeding start time 1 minute earlier/i,
    });
    const breastLater = breastCard.getByRole('button', {
      name: /Move Breastfeeding start time 1 minute later/i,
    });
    await expect(breastLater).toBeDisabled();
    await breastEarlier.click();
    await expect(breastCard.getByText(/Left:\s*01:0[1-9]/)).toBeVisible();
    await expect(breastLater).toBeEnabled();

    await breastLater.click();
    await expect(breastCard.getByText(/Left:\s*00:0[1-9]/)).toBeVisible();
    await expect(breastLater).toBeDisabled();

    // 3. Sleep, Pumping, Tummy Time active cards: verify ±1m + 320x568 overflow & >=44px tap targets
    const sleepCard = page.getByRole('region', { name: 'Sleep' });
    await sleepCard.getByRole('button', { name: 'Start Nap' }).click();
    const sleepLater = sleepCard.getByRole('button', {
      name: /Move Sleep start time 1 minute later/i,
    });
    await expect(sleepLater).toBeDisabled();
    await sleepCard
      .getByRole('button', {
        name: /Move Sleep start time 1 minute earlier/i,
      })
      .click();
    await expect(sleepLater).toBeEnabled();
    await expect(sleepCard.locator('.tabular-nums-clock').first()).toHaveText(
      /^(?:00:59|01:[0-2]\d)$/,
    );

    const pumpingCard = page.getByRole('region', { name: 'Pumping' });
    await pumpingCard.getByRole('button', { name: 'Start Pump' }).click();
    const pumpingLater = pumpingCard.getByRole('button', {
      name: /Move Pumping start time 1 minute later/i,
    });
    await expect(pumpingLater).toBeDisabled();
    await pumpingCard
      .getByRole('button', {
        name: /Move Pumping start time 1 minute earlier/i,
      })
      .click();
    await expect(pumpingLater).toBeEnabled();
    await expect(pumpingCard.locator('.tabular-nums-clock').first()).toHaveText(
      /^(?:00:59|01:[0-2]\d)$/,
    );

    const tummyCard = page.getByRole('region', { name: 'Tummy Time' });
    await tummyCard.getByRole('button', { name: 'Start Tummy Time' }).click();
    const tummyEarlier = tummyCard.getByRole('button', {
      name: /Move Tummy Time start time 1 minute earlier/i,
    });
    const tummyLater = tummyCard.getByRole('button', {
      name: /Move Tummy Time start time 1 minute later/i,
    });
    await tummyEarlier.click();
    await expect(tummyLater).toBeEnabled();
    await expect(tummyCard.locator('.tabular-nums-clock').first()).toHaveText(
      /^(?:00:59|01:[0-2]\d)$/,
    );

    // Responsive 320x568 check with active timers open
    await page.setViewportSize({ width: 320, height: 568 });
    await expectNoHorizontalOverflow(page);
    await expectMinTapTarget(tummyEarlier, 44);
    await expectMinTapTarget(tummyLater, 44);
  });

  test('resumes completed sleep when started <3 minutes after ending and automatically reverts button text at 3:00', async ({
    page,
  }) => {
    const startClock = new Date();
    startClock.setSeconds(10, 0);
    await page.clock.install({ time: startClock });

    await setupAuthenticatedBaby(page, { babyName: 'SleepResumeBaby' });

    const sleepCard = page.getByRole('region', { name: 'Sleep' });
    await sleepCard.getByRole('button', { name: 'Start Nap', exact: true }).click();
    await expect(sleepCard.getByText('Nap')).toBeVisible();

    await page.clock.fastForward('00:15');
    await sleepCard.getByRole('button', { name: 'Wake Up', exact: true }).click();

    // Immediately after ending, only Nap button changes to "Resume Nap"
    const resumeNapBtn = sleepCard.getByRole('button', {
      name: 'Resume Nap',
      exact: true,
    });
    const startNightBtn = sleepCard.getByRole('button', {
      name: 'Start Night',
      exact: true,
    });
    await expect(resumeNapBtn).toBeVisible();
    await expect(startNightBtn).toBeVisible();

    // 1 minute later (< 3m), still shows Resume Nap
    await page.clock.fastForward('01:00');
    await expect(resumeNapBtn).toBeVisible();

    // Click Resume Nap -> re-opens original nap (survives reload)
    await resumeNapBtn.click();
    await expect(
      sleepCard.getByRole('button', { name: 'Wake Up', exact: true }),
    ).toBeVisible();
    await page.reload();
    await expect(
      page
        .getByRole('region', { name: 'Sleep' })
        .getByRole('button', { name: 'Wake Up', exact: true }),
    ).toBeVisible();

    // Timeline has 1 nap, not 2
    await page.getByRole('button', { name: /^Timeline$/i }).first().click();
    await page.getByRole('button', { name: 'Sleep', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Edit Nap' })).toHaveCount(1);

    // Back to Dashboard -> Wake Up -> advance past 3:00 -> button reverts to "Start Nap"
    await page.getByRole('button', { name: /^Dashboard$/i }).first().click();
    const sleepCardBack = page.getByRole('region', { name: 'Sleep' });
    await sleepCardBack.getByRole('button', { name: 'Wake Up', exact: true }).click();
    await expect(
      sleepCardBack.getByRole('button', { name: 'Resume Nap', exact: true }),
    ).toBeVisible();

    await page.clock.fastForward('02:58');
    await expect(
      sleepCardBack.getByRole('button', { name: 'Resume Nap', exact: true }),
    ).toBeVisible();

    await page.clock.fastForward('00:03');
    const startNapBtn = sleepCardBack.getByRole('button', {
      name: 'Start Nap',
      exact: true,
    });
    await expect(startNapBtn).toBeVisible();

    // Starting after 3:00 creates a new nap (Timeline now has 2 naps)
    await startNapBtn.click();
    await sleepCardBack.getByRole('button', { name: 'Wake Up', exact: true }).click();
    await page.getByRole('button', { name: /^Timeline$/i }).first().click();
    await page.getByRole('button', { name: 'Sleep', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Edit Nap' })).toHaveCount(2);

    // Night sleep resume & starting Nap while Night is resumable does not mutate Night Sleep
    await page.getByRole('button', { name: /^Dashboard$/i }).first().click();
    const sleepCardNight = page.getByRole('region', { name: 'Sleep' });
    await sleepCardNight
      .getByRole('button', { name: 'Start Night', exact: true })
      .click();
    await page.clock.fastForward('00:05');
    await sleepCardNight.getByRole('button', { name: 'Wake Up', exact: true }).click();
    await expect(
      sleepCardNight.getByRole('button', { name: 'Resume Night', exact: true }),
    ).toBeVisible();
    await expect(
      sleepCardNight.getByRole('button', { name: 'Start Nap', exact: true }),
    ).toBeVisible();

    // Clicking Start Nap starts a Nap (does not resume the Night Sleep)
    await sleepCardNight
      .getByRole('button', { name: 'Start Nap', exact: true })
      .click();
    await expect(sleepCardNight.getByText('Nap')).toBeVisible();
  });

  test('resumes bottle feed and breast feed <3m preserving metadata/sides and renders zh-CN labels', async ({
    page,
  }) => {
    await setupAuthenticatedBaby(page, { babyName: 'FeedResumeBaby' });

    // 1. Bottle Feed resume <3m preserves prior volume & milkType
    const bottleCard = page.getByRole('region', { name: 'Bottle Feeding' });
    await bottleCard
      .getByRole('button', { name: 'Start Bottle', exact: true })
      .click();
    await bottleCard
      .getByRole('button', { name: 'Finish & Log Volume' })
      .click();
    const bottleDialog1 = page.getByRole('dialog', {
      name: 'Finish Bottle Feed',
    });
    await bottleDialog1.locator('#bottle-volume').fill('60');
    await bottleDialog1.locator('#bottle-milk-type').selectOption('formula');
    await bottleDialog1.getByRole('button', { name: 'Save Bottle' }).click();
    await expect(bottleDialog1).toBeHidden();

    const resumeBottleBtn = bottleCard.getByRole('button', {
      name: 'Resume Bottle',
      exact: true,
    });
    await expect(resumeBottleBtn).toBeVisible();
    await resumeBottleBtn.click();
    await expect(bottleCard.getByText('Bottle in progress')).toBeVisible();

    await bottleCard
      .getByRole('button', { name: 'Finish & Log Volume' })
      .click();
    const bottleDialog2 = page.getByRole('dialog', {
      name: 'Finish Bottle Feed',
    });
    await expect(bottleDialog2.locator('#bottle-volume')).toHaveValue('60');
    await expect(bottleDialog2.locator('#bottle-milk-type')).toHaveValue(
      'formula',
    );
    await bottleDialog2.locator('#bottle-volume').fill('100');
    await bottleDialog2.getByRole('button', { name: 'Save Bottle' }).click();
    await expect(bottleDialog2).toBeHidden();

    // 2. Breastfeeding resume <3m preserves prior side duration and lets user resume on either side
    const breastCard = page.getByRole('region', { name: 'Breastfeeding' });
    await breastCard
      .getByRole('button', { name: 'Start Left', exact: true })
      .click();
    await page.waitForTimeout(1200);
    await breastCard.getByRole('button', { name: 'Finish', exact: true }).click();

    await expect(
      breastCard.getByRole('button', { name: 'Resume Left', exact: true }),
    ).toBeVisible();
    const resumeRightBtn = breastCard.getByRole('button', {
      name: 'Resume Right',
      exact: true,
    });
    await expect(resumeRightBtn).toBeVisible();

    await resumeRightBtn.click();
    await expect(breastCard.getByText(/Active:\s*Right/i)).toBeVisible();
    await expect(breastCard.getByText(/Left:\s*00:0[1-9]/)).toBeVisible();
    await page.waitForTimeout(1100);
    await breastCard.getByRole('button', { name: 'Finish', exact: true }).click();

    // Timeline should have exactly 1 Bottle Feed (100 ml) and 1 Breastfeed (L & R)
    await page.getByRole('button', { name: /^Timeline$/i }).first().click();
    await expect(
      page.getByRole('button', { name: 'Edit Bottle Feed' }),
    ).toHaveCount(1);
    await expect(
      page.getByRole('button', { name: 'Edit Breastfeed' }),
    ).toHaveCount(1);
    await expect(page.getByRole('main').getByText(/100\s*ml/i).first()).toBeVisible();

    // 3. Switch to zh-CN and verify localized Resume labels & active ±1m labels
    await page.getByRole('button', { name: /^Dashboard$/i }).first().click();
    await page
      .getByTestId('language-switcher')
      .getByRole('button', { name: '中文' })
      .click();

    await expect(
      page.getByRole('button', { name: '继续左侧', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: '继续右侧', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: '继续奶瓶', exact: true }),
    ).toBeVisible();

    const zhSleepCard = page.getByRole('region', { name: '睡眠' });
    await zhSleepCard
      .getByRole('button', { name: '开始小睡', exact: true })
      .click();
    await expect(zhSleepCard.getByText(/^开始于 /)).toBeVisible();
    await expect(
      zhSleepCard.getByRole('button', { name: /将睡眠开始时间提前 1 分钟/ }),
    ).toBeVisible();
    await expect(
      zhSleepCard.getByRole('button', { name: /将睡眠开始时间推后 1 分钟/ }),
    ).toBeDisabled();

    await zhSleepCard.getByRole('button', { name: '醒来', exact: true }).click();
    await expect(
      zhSleepCard.getByRole('button', { name: '继续小睡', exact: true }),
    ).toBeVisible();
    await expect(
      zhSleepCard.getByRole('button', { name: '开始夜睡', exact: true }),
    ).toBeVisible();
  });
});
