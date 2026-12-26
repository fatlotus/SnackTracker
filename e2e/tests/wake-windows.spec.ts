import crypto from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
  expectNoHorizontalOverflow,
  setupAuthenticatedBaby,
} from '../helpers/app.js';

function localDateAt(
  daysOffset: number,
  hour: number,
  minute: number,
): { dateKey: string; iso: string } {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + daysOffset);
  const yyyy = String(d.getFullYear()).padStart(4, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const dt = new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    hour,
    minute,
    0,
    0,
  );
  return {
    dateKey: `${yyyy}-${mm}-${dd}`,
    iso: dt.toISOString(),
  };
}

async function openTab(
  page: Page,
  tab: 'Dashboard' | 'Timeline' | 'Trends' | 'Export' | 'Family',
): Promise<void> {
  await page
    .getByRole('button', { name: new RegExp(`^${tab}$`, 'i') })
    .first()
    .click();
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

async function seedOvernightSleeps(page: Page): Promise<{
  yesterdayKey: string;
  todayKey: string;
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
  const nowIso = new Date().toISOString();

  // Yesterday 20:00 -> 23:30 (night)
  const s1Start = localDateAt(-1, 20, 0);
  const s1End = localDateAt(-1, 23, 30);
  // Today 00:15 -> 04:00 (night) => 45m night waking (23:30 -> 00:15)
  const s2Start = localDateAt(0, 0, 15);
  const s2End = localDateAt(0, 4, 0);
  // Today 04:30 -> 06:30 (night) => 30m night waking (04:00 -> 04:30)
  const s3Start = localDateAt(0, 4, 30);
  const s3End = localDateAt(0, 6, 30);

  const makeSleep = (startedAt: string, endedAt: string, category: 'nap' | 'night') => ({
    mutationId: crypto.randomUUID(),
    entityType: 'event' as const,
    op: 'upsert' as const,
    clientUpdatedAt: nowIso,
    data: {
      id: crypto.randomUUID(),
      babyId,
      type: 'sleep',
      startedAt,
      endedAt,
      payload: { category, location: 'crib' },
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
        makeSleep(s1Start.iso, s1End.iso, 'night'),
        makeSleep(s2Start.iso, s2End.iso, 'night'),
        makeSleep(s3Start.iso, s3End.iso, 'night'),
      ],
    },
  });
  expect(pushRes.status()).toBe(200);

  await syncNowViaSettings(page);
  return { yesterdayKey: s1Start.dateKey, todayKey: s2Start.dateKey };
}

test.describe('Wake Windows & Last Night Timeline', () => {
  test('renders wake windows in Timeline, supports Last Night and Last 24h views, filters, i18n, mobile, Dashboard, and Trends', async ({
    page,
  }) => {
    await setupAuthenticatedBaby(page, { babyName: 'WakeWindowBaby' });
    const { yesterdayKey, todayKey } = await seedOvernightSleeps(page);

    // Dashboard shows Wake Windows Today summary card
    await openTab(page, 'Dashboard');
    await expect(page.getByText('Wake Windows Today')).toBeVisible();
    await expect(page.getByRole('main')).toContainText(/wakings/i);

    // Open Timeline (defaults to Today)
    await openTab(page, 'Timeline');
    const wakeItems = page.getByTestId('wake-window-item');
    await expect(wakeItems.first()).toBeVisible();

    // Wake window items are read-only (no Edit/Delete buttons inside them)
    await expect(wakeItems.first().getByRole('button')).toHaveCount(0);

    // Today shows the 30m night waking (04:00 - 04:30) and the 45m night waking overlapping midnight
    await expect(page.getByRole('main')).toContainText(/45m.*night waking/i);
    await expect(page.getByRole('main')).toContainText(/30m.*night waking/i);

    // Switch to Last Night window
    const lastNightBtn = page.getByRole('button', { name: 'Last Night', exact: true });
    await lastNightBtn.click();
    await expect(lastNightBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('timeline-window-banner')).toContainText(/Overnight:/i);

    // Multi-day date dividers show both today and yesterday
    await expect(page.getByTestId(`timeline-date-divider-${todayKey}`)).toBeVisible();
    await expect(page.getByTestId(`timeline-date-divider-${yesterdayKey}`)).toBeVisible();

    // All 3 night sleeps and both night wakings are visible together
    await expect(page.getByRole('button', { name: 'Edit Night Sleep' })).toHaveCount(3);
    await expect(page.getByRole('main')).toContainText(/45m.*night waking/i);
    await expect(page.getByRole('main')).toContainText(/30m.*night waking/i);

    // Switch to Last 24h window
    const last24hBtn = page.getByRole('button', { name: 'Last 24h', exact: true });
    await last24hBtn.click();
    await expect(last24hBtn).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('timeline-window-banner')).toContainText(/Rolling 24h:/i);

    // Wake Windows filter shows only wake windows (no Edit buttons)
    await page.getByRole('button', { name: 'Wake Windows', exact: true }).click();
    await expect(wakeItems.first()).toBeVisible();
    await expect(page.getByRole('button', { name: /^Edit / })).toHaveCount(0);

    // Sleep filter shows both sleeps and wake windows
    await page.getByRole('button', { name: 'Sleep', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Edit Night Sleep' })).toHaveCount(3);
    await expect(wakeItems.first()).toBeVisible();

    // Mobile viewport has no horizontal overflow
    await page.setViewportSize({ width: 375, height: 812 });
    await lastNightBtn.click();
    await expectNoHorizontalOverflow(page);
    await page.setViewportSize({ width: 1280, height: 720 });

    // Switch to zh-CN and verify localized wake window / Last Night labels
    const switcher = page.getByTestId('language-switcher');
    await switcher.getByRole('button', { name: '中文' }).click();
    await expect(page.getByRole('button', { name: '昨晚', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '近24小时', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '清醒窗口', exact: true })).toBeVisible();
    await expect(page.getByRole('main')).toContainText(/夜醒/);

    // Switch back to English and verify Trends KPI card + chart
    await switcher.getByRole('button', { name: 'EN' }).click();
    await openTab(page, 'Trends');
    await expect(page.getByText('Avg Wake Window')).toBeVisible();
    await expect(page.getByText('Wake Windows (Avg & Longest / Day)')).toBeVisible();
  });
});
