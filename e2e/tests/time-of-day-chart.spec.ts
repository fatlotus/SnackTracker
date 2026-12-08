import crypto from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
  registerUserViaAPI,
  setupAuthenticatedBaby,
  uniqueEmail,
} from '../helpers/app.js';

type NavTab = 'Dashboard' | 'Timeline' | 'Trends' | 'Export' | 'Family';

async function openTab(page: Page, tab: NavTab): Promise<void> {
  await page
    .getByRole('button', { name: new RegExp(`^${tab}$`, 'i') })
    .first()
    .click();
}

async function openDailyPatternTab(page: Page): Promise<void> {
  await openTab(page, 'Trends');
  const patternTab = page.getByRole('tab', { name: /Daily Pattern|每日作息图/i });
  await expect(patternTab).toBeVisible();
  await patternTab.click();
  await expect(patternTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('daily-pattern-chart')).toBeVisible();
}

async function syncNowViaSettings(page: Page): Promise<void> {
  await openTab(page, 'Family');
  const syncBtn = page
    .getByRole('main')
    .getByRole('button', { name: /Sync Now/i });
  await expect(syncBtn).toBeVisible();
  await syncBtn.click();
  await expect(page.getByText(/\(0 pending\)/i)).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByText(/Sync:\s*synced/i)).toBeVisible({
    timeout: 15_000,
  });
}

async function generateInviteCodeViaUI(
  page: Page,
  role: 'parent' | 'caregiver' | 'viewer',
): Promise<string> {
  await openTab(page, 'Family');
  const inviteSelect = page.getByLabel('Invite role');
  await expect(inviteSelect).toBeVisible();
  await inviteSelect.selectOption(role);

  const responsePromise = page.waitForResponse(
    (res) =>
      res.url().includes('/invites') && res.request().method() === 'POST',
  );
  await page.getByRole('button', { name: 'Generate Invite Link' }).click();
  const res = await responsePromise;
  expect(res.status()).toBe(201);
  const body = (await res.json()) as { invite: { code: string; role: string } };
  expect(body.invite.role).toBe(role);
  return body.invite.code;
}

async function registerAndAcceptInvite(
  page: Page,
  opts: {
    email: string;
    password: string;
    displayName: string;
    code: string;
    babyName: string;
  },
): Promise<void> {
  await registerUserViaAPI(page.request, {
    email: opts.email,
    password: opts.password,
    displayName: opts.displayName,
  });

  const acceptRes = await page.request.post('/api/invites/accept', {
    data: { code: opts.code },
  });
  expect(acceptRes.status()).toBe(200);

  await page.goto('/');
  await expect(page.getByLabel('Select active baby').first()).toContainText(
    opts.babyName,
    { timeout: 15_000 },
  );
}

function localDateAt(daysOffset: number, hour: number, minute: number): {
  dateKey: string;
  iso: string;
} {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + daysOffset);
  const yyyy = String(d.getFullYear()).padStart(4, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const dt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute, 0, 0);
  return {
    dateKey: `${yyyy}-${mm}-${dd}`,
    iso: dt.toISOString(),
  };
}

async function seedPatternEventsViaAPI(page: Page): Promise<{
  yesterdayKey: string;
  twoDaysAgoKey: string;
  pumpingOnlyKey: string;
}> {
  await syncNowViaSettings(page);

  const meRes = await page.request.get('/api/auth/me');
  expect(meRes.status()).toBe(200);
  const meBody = (await meRes.json()) as {
    user: { id: string; displayName: string };
  };

  const pullRes = await page.request.get('/api/sync/pull?since_seq=0');
  expect(pullRes.status()).toBe(200);
  const pullBody = (await pullRes.json()) as {
    babies: Array<{ id: string }>;
  };
  expect(pullBody.babies.length).toBeGreaterThan(0);
  const babyId = pullBody.babies[0]!.id;
  const userId = meBody.user.id;
  const userName = meBody.user.displayName;

  const sleepStart = localDateAt(-2, 22, 0);
  const sleepEnd = localDateAt(-1, 6, 0);
  const overlapPumpStart = localDateAt(-1, 3, 0);
  const overlapPumpEnd = localDateAt(-1, 3, 20);
  const breastStart = localDateAt(-1, 7, 0);
  const breastEnd = localDateAt(-1, 7, 20);
  const bottleAt = localDateAt(-1, 9, 0);
  const pumpOnlyStart = localDateAt(-4, 10, 0);
  const pumpOnlyEnd = localDateAt(-4, 10, 20);

  const nowIso = new Date().toISOString();

  const makeEvent = (
    type: string,
    startedAt: string,
    endedAt: string,
    payload: Record<string, unknown>,
  ) => ({
    mutationId: crypto.randomUUID(),
    entityType: 'event' as const,
    op: 'upsert' as const,
    clientUpdatedAt: nowIso,
    data: {
      id: crypto.randomUUID(),
      babyId,
      type,
      startedAt,
      endedAt,
      payload,
      notes: null,
      loggedByUserId: userId,
      loggedByName: userName,
      updatedByUserId: userId,
      createdAt: startedAt,
      updatedAt: nowIso,
      deletedAt: null,
    },
  });

  const pushRes = await page.request.post('/api/sync/push', {
    data: {
      mutations: [
        makeEvent('sleep', sleepStart.iso, sleepEnd.iso, {
          category: 'night',
          location: 'crib',
        }),
        makeEvent('pumping', overlapPumpStart.iso, overlapPumpEnd.iso, {
          volumeMl: 95,
          side: 'both',
        }),
        makeEvent('breast_feed', breastStart.iso, breastEnd.iso, {
          segments: [
            {
              side: 'left',
              startedAt: breastStart.iso,
              endedAt: breastEnd.iso,
            },
          ],
          pausedAt: null,
          totalLeftSeconds: 1200,
          totalRightSeconds: 0,
        }),
        makeEvent('bottle_feed', bottleAt.iso, bottleAt.iso, {
          volumeMl: 120,
          milkType: 'breastmilk',
        }),
        makeEvent('pumping', pumpOnlyStart.iso, pumpOnlyEnd.iso, {
          volumeMl: 85,
          side: 'left',
        }),
      ],
    },
  });
  expect(pushRes.status()).toBe(200);
  const pushBody = (await pushRes.json()) as {
    ackedMutationIds: string[];
    rejected: unknown[];
  };
  expect(pushBody.rejected).toEqual([]);
  expect(pushBody.ackedMutationIds).toHaveLength(5);

  // Pull seeded events into client IndexedDB
  await page.reload();
  await syncNowViaSettings(page);

  return {
    yesterdayKey: sleepEnd.dateKey,
    twoDaysAgoKey: sleepStart.dateKey,
    pumpingOnlyKey: pumpOnlyStart.dateKey,
  };
}

test.describe('24-Hour Daily Activity Pattern Visualization', () => {
  test('Parent full view, range presets, legend filters, inspector, and Caregiver/Viewer ACL isolation', async ({
    browser,
  }) => {
    const ctxParent = await browser.newContext();
    const ctxCaregiver = await browser.newContext();
    const ctxViewer = await browser.newContext();

    try {
      const parentPage = await ctxParent.newPage();
      await setupAuthenticatedBaby(parentPage, {
        email: uniqueEmail('pattern-parent'),
        displayName: 'Parent Maya',
        babyName: 'PatternBaby',
      });

      const { yesterdayKey, twoDaysAgoKey, pumpingOnlyKey } =
        await seedPatternEventsViaAPI(parentPage);

      // --- Parent Daily Pattern checks ---
      await openDailyPatternTab(parentPage);
      const chart = parentPage.getByTestId('daily-pattern-chart');

      // Default 30d renders 30 rows
      await expect(chart.locator('[data-testid^="pattern-row-"]')).toHaveCount(
        30,
      );

      // 00:00 and 24:00 X-axis ticks visible
      await expect(chart.getByText('00:00').first()).toBeVisible();
      await expect(chart.getByText('24:00').first()).toBeVisible();

      // Legend pills visible including Pumping for Parent
      const sleepLegend = chart.getByRole('button', { name: 'Sleep' });
      const awakeLegend = chart.getByRole('button', { name: 'Awake' });
      const eatingLegend = chart.getByRole('button', { name: 'Eating' });
      const pumpingLegend = chart.getByRole('button', { name: 'Pumping' });
      await expect(sleepLegend).toBeVisible();
      await expect(awakeLegend).toBeVisible();
      await expect(eatingLegend).toBeVisible();
      await expect(pumpingLegend).toBeVisible();

      // Overnight sleep appears on BOTH twoDaysAgoKey and yesterdayKey
      const twoDaysAgoRow = chart.getByTestId(`pattern-row-${twoDaysAgoKey}`);
      const yesterdayRow = chart.getByTestId(`pattern-row-${yesterdayKey}`);
      const pumpOnlyRow = chart.getByTestId(`pattern-row-${pumpingOnlyKey}`);

      await expect(twoDaysAgoRow.locator('[data-activity="sleep"]')).toHaveCount(1);
      await expect(yesterdayRow.locator('[data-activity="sleep"]')).toHaveCount(1);
      // Breast feed + 0-duration bottle feed = 2 eating segments on yesterdayRow
      await expect(yesterdayRow.locator('[data-activity="eating"]')).toHaveCount(2);
      // Overlapping pumping renders alongside sleep without erasing sleep
      await expect(yesterdayRow.locator('[data-activity="pumping"]')).toHaveCount(1);
      // Pumping-only day has data for Parent
      await expect(pumpOnlyRow).toHaveAttribute('data-has-data', 'true');
      await expect(pumpOnlyRow.locator('[data-activity="pumping"]')).toHaveCount(1);

      // 0-duration bottle feed still has visible width (>= 2px)
      const bottleBar = yesterdayRow
        .locator('[data-activity="eating"][data-subkind="bottle_feed"]')
        .first();
      const bottleBox = await bottleBar.boundingBox();
      expect(bottleBox).not.toBeNull();
      expect(bottleBox!.width).toBeGreaterThanOrEqual(2);

      // Legend filter toggles hide & restore layers
      await pumpingLegend.click();
      await expect(pumpingLegend).toHaveAttribute('aria-pressed', 'false');
      await expect(chart.locator('[data-activity="pumping"]')).toHaveCount(0);
      await pumpingLegend.click();
      await expect(pumpingLegend).toHaveAttribute('aria-pressed', 'true');
      await expect(yesterdayRow.locator('[data-activity="pumping"]')).toHaveCount(1);

      await sleepLegend.click();
      await expect(chart.locator('[data-activity="sleep"]')).toHaveCount(0);
      await sleepLegend.click();
      await expect(yesterdayRow.locator('[data-activity="sleep"]')).toHaveCount(1);

      // Click yesterdayRow -> inline Day Detail Inspector shows sleep, feeds, and pumping
      await yesterdayRow.click();
      const inspector = parentPage.getByTestId('daily-pattern-inspector');
      await expect(inspector).toBeVisible();
      await expect(inspector).toContainText(yesterdayKey);
      await expect(inspector).toContainText('Night sleep');
      await expect(inspector).toContainText('Pumping');
      await expect(inspector).toContainText('95 ml');
      await expect(inspector).toContainText('Breast feed');
      await expect(inspector).toContainText('Bottle feed');
      await expect(inspector).toContainText('120 ml');

      // Dismiss inspector
      await inspector.getByRole('button', { name: 'Dismiss' }).click();
      await expect(inspector).toHaveCount(0);

      // Range presets: 14d, 90d, 180d
      await parentPage.getByRole('button', { name: '14d', exact: true }).click();
      await expect(chart.locator('[data-testid^="pattern-row-"]')).toHaveCount(14);
      await parentPage.getByRole('button', { name: '90d', exact: true }).click();
      await expect(chart.locator('[data-testid^="pattern-row-"]')).toHaveCount(90);
      await parentPage.getByRole('button', { name: '180d', exact: true }).click();
      await expect(chart.locator('[data-testid^="pattern-row-"]')).toHaveCount(180);

      // --- Caregiver & Viewer ACL Isolation ---
      const caregiverCode = await generateInviteCodeViaUI(parentPage, 'caregiver');
      const viewerCode = await generateInviteCodeViaUI(parentPage, 'viewer');

      for (const [roleName, ctx, code] of [
        ['caregiver', ctxCaregiver, caregiverCode],
        ['viewer', ctxViewer, viewerCode],
      ] as const) {
        const page = await ctx.newPage();
        await registerAndAcceptInvite(page, {
          email: uniqueEmail(`pattern-${roleName}`),
          password: 'StrongPass123!',
          displayName: `User ${roleName}`,
          code,
          babyName: 'PatternBaby',
        });

        await openDailyPatternTab(page);
        const roleChart = page.getByTestId('daily-pattern-chart');

        // Sleep and eating ARE visible
        const roleYesterday = roleChart.getByTestId(`pattern-row-${yesterdayKey}`);
        await expect(roleYesterday.locator('[data-activity="sleep"]')).toHaveCount(1);
        await expect(roleYesterday.locator('[data-activity="eating"]')).toHaveCount(2);

        // ZERO pumping segments, legend, aria-label, or text anywhere in chart
        await expect(roleChart.locator('[data-activity="pumping"]')).toHaveCount(0);
        await expect(
          roleChart.getByRole('button', { name: /Pumping/i }),
        ).toHaveCount(0);
        const chartAria = await roleChart.getAttribute('aria-label');
        expect(chartAria).toBeTruthy();
        expect(/pump/i.test(chartAria!)).toBe(false);
        const chartText = await roleChart.innerText();
        expect(/pump/i.test(chartText)).toBe(false);

        // Pumping-only day MUST be "No data" (data-has-data="false", zero awake bar -> no side-channel leak!)
        const rolePumpOnly = roleChart.getByTestId(`pattern-row-${pumpingOnlyKey}`);
        await expect(rolePumpOnly).toHaveAttribute('data-has-data', 'false');
        await expect(rolePumpOnly.locator('[data-activity="awake"]')).toHaveCount(0);

        // Clicking yesterdayRow opens inspector with sleep & feeds and ZERO pumping
        await roleYesterday.click();
        const roleInspector = page.getByTestId('daily-pattern-inspector');
        await expect(roleInspector).toBeVisible();
        await expect(roleInspector).toContainText('Night sleep');
        await expect(roleInspector).toContainText('Bottle feed');
        expect(/pump/i.test(await roleInspector.innerText())).toBe(false);
      }
    } finally {
      await ctxParent.close();
      await ctxCaregiver.close();
      await ctxViewer.close();
    }
  });

  test('Role downgrade from Parent to Caregiver immediately removes pumping from Daily Pattern on sync', async ({
    browser,
  }) => {
    const ctxParent1 = await browser.newContext();
    const ctxParent2 = await browser.newContext();

    try {
      const parent1 = await ctxParent1.newPage();
      await setupAuthenticatedBaby(parent1, {
        email: uniqueEmail('downgrade-p1'),
        displayName: 'Parent One',
        babyName: 'DowngradeBaby',
      });

      const { yesterdayKey, pumpingOnlyKey } =
        await seedPatternEventsViaAPI(parent1);
      const parent2Code = await generateInviteCodeViaUI(parent1, 'parent');

      const parent2 = await ctxParent2.newPage();
      await registerAndAcceptInvite(parent2, {
        email: uniqueEmail('downgrade-p2'),
        password: 'StrongPass123!',
        displayName: 'Parent Two',
        code: parent2Code,
        babyName: 'DowngradeBaby',
      });

      // Initially as Parent, Parent Two sees Pumping legend & segments
      await openDailyPatternTab(parent2);
      const chart2 = parent2.getByTestId('daily-pattern-chart');
      await expect(chart2.getByRole('button', { name: 'Pumping' })).toBeVisible();
      await expect(
        chart2
          .getByTestId(`pattern-row-${yesterdayKey}`)
          .locator('[data-activity="pumping"]'),
      ).toHaveCount(1);

      // Parent One downgrades Parent Two -> Caregiver
      await openTab(parent1, 'Family');
      await parent1.reload();
      await openTab(parent1, 'Family');
      const roleSelect = parent1.getByLabel('Role for Parent Two');
      await expect(roleSelect).toBeVisible();
      await roleSelect.selectOption('caregiver');
      await expect(roleSelect).toHaveValue('caregiver', { timeout: 10_000 });

      // Parent Two syncs -> Pumping immediately purged from Daily Pattern
      await syncNowViaSettings(parent2);
      await openDailyPatternTab(parent2);
      await expect(
        chart2.getByRole('button', { name: /Pumping/i }),
      ).toHaveCount(0);
      await expect(chart2.locator('[data-activity="pumping"]')).toHaveCount(0);
      await expect(
        chart2.getByTestId(`pattern-row-${pumpingOnlyKey}`),
      ).toHaveAttribute('data-has-data', 'false');
    } finally {
      await ctxParent1.close();
      await ctxParent2.close();
    }
  });

  test('Mobile (320x568, 390x844) & Desktop (1280x800) zero overflow, >=44px tap targets, dark mode, and zh-CN i18n', async ({
    page,
  }) => {
    await setupAuthenticatedBaby(page, {
      email: uniqueEmail('pattern-responsive'),
      displayName: 'Responsive Parent',
      babyName: 'LayoutBaby',
    });

    const { yesterdayKey } = await seedPatternEventsViaAPI(page);
    await openDailyPatternTab(page);

    for (const vp of [
      { width: 320, height: 568 },
      { width: 390, height: 844 },
      { width: 1280, height: 800 },
    ]) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(1);

      // Verify sub-tabs, range buttons, and legend pills meet >= 44px tap target height
      const buttonsToCheck = [
        page.getByRole('tab', { name: 'Summary' }),
        page.getByRole('tab', { name: 'Daily Pattern' }),
        page.getByRole('button', { name: '30d', exact: true }),
        page.getByRole('button', { name: 'Sleep', exact: true }),
        page.getByRole('button', { name: 'Pumping', exact: true }),
      ];
      for (const btn of buttonsToCheck) {
        const box = await btn.boundingBox();
        expect(box).not.toBeNull();
        expect(box!.height).toBeGreaterThanOrEqual(44);
      }
    }

    // Dark mode check
    await page.setViewportSize({ width: 1280, height: 800 });
    await openTab(page, 'Family');
    await page.getByRole('button', { name: /^dark$/i }).click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await openDailyPatternTab(page);
    await expect(page.getByTestId('daily-pattern-chart')).toBeVisible();

    // zh-CN i18n check
    await page.getByRole('button', { name: /中文/i }).first().click();
    await expect(
      page.getByRole('tab', { name: '每日作息图' }),
    ).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('24小时作息规律')).toBeVisible();
    await expect(page.getByRole('button', { name: '睡眠' })).toBeVisible();
    await expect(page.getByRole('button', { name: '清醒' })).toBeVisible();
    await expect(page.getByRole('button', { name: '进食' })).toBeVisible();
    await expect(page.getByRole('button', { name: '吸奶' })).toBeVisible();

    await page.getByTestId(`pattern-row-${yesterdayKey}`).click();
    await expect(page.getByTestId('daily-pattern-inspector')).toContainText(
      `${yesterdayKey} 活动明细`,
    );
  });
});
