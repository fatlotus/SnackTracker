import { expect, test } from '@playwright/test';
import { setupAuthenticatedBaby } from '../helpers/app.js';

test.describe('Reading Aloud Tracking', () => {
  test('reading live timer preserves active sleep, adjusts start time ±1m, survives reload, supports 1-tap finish, manual log with book title, Timeline edit/delete, Trends & Export', async ({
    page,
  }) => {
    await setupAuthenticatedBaby(page, { babyName: 'Wren' });

    // Start a Nap first so we verify Reading Aloud preserves active sleep
    const sleepCard = page.getByRole('region', { name: 'Sleep' });
    await sleepCard.getByRole('button', { name: 'Start Nap' }).click();
    await expect(sleepCard.getByText('Sleeping now')).toBeVisible();

    // Start Reading Aloud live timer
    const readingCard = page.getByRole('region', { name: 'Reading Aloud' });
    await expect(readingCard).toBeVisible();
    await readingCard.getByRole('button', { name: 'Start Reading' }).click();

    await expect(readingCard.getByText('Reading in progress')).toBeVisible();
    await expect(sleepCard.getByText('Sleeping now')).toBeVisible();

    // Adjust start time ±1m
    const earlierBtn = readingCard.getByRole('button', {
      name: /Move Reading Aloud start time 1 minute earlier/i,
    });
    const laterBtn = readingCard.getByRole('button', {
      name: /Move Reading Aloud start time 1 minute later/i,
    });
    await earlierBtn.click();
    await expect(laterBtn).toBeEnabled();
    await laterBtn.click();

    // Reload -> Reading Aloud timer and active sleep both persist
    await page.reload();
    const readingReloaded = page.getByRole('region', { name: 'Reading Aloud' });
    await expect(readingReloaded.getByText('Reading in progress')).toBeVisible();
    await expect(
      page.getByRole('region', { name: 'Sleep' }).getByText('Sleeping now'),
    ).toBeVisible();

    // 1-tap Finish
    await readingReloaded.getByRole('button', { name: 'Finish' }).click();
    await expect(readingReloaded.getByText('Reading in progress')).toBeHidden();

    // Manual log with book title & notes
    await readingReloaded.getByRole('button', { name: 'Log' }).click();
    const dialog = page.getByRole('dialog', { name: 'Log Reading Aloud' });
    await expect(dialog).toBeVisible();
    await dialog.locator('#reading-book-title').fill('Goodnight Moon');
    await dialog.locator('#reading-notes').fill('Bedtime story');
    await dialog.getByRole('button', { name: 'Save Reading' }).click();
    await expect(dialog).toBeHidden();

    // Dashboard summary card shows Reading Today
    await expect(page.getByText('Reading Today')).toBeVisible();

    // Timeline: filter by Reading Aloud, edit, and delete
    await page.getByRole('button', { name: /Timeline/i }).first().click();
    await page.getByRole('button', { name: 'Reading Aloud', exact: true }).click();
    await expect(page.getByText(/Goodnight Moon/)).toBeVisible();
    await expect(page.getByText('Bedtime story')).toBeVisible();

    const editButtons = page.getByRole('button', { name: 'Edit Reading Aloud' });
    await expect(editButtons).toHaveCount(2);
    await editButtons.first().click();
    const editDialog = page.getByRole('dialog', { name: 'Edit Reading Session' });
    await expect(editDialog).toBeVisible();
    await editDialog.locator('#reading-notes').fill('Updated bedtime story');
    await editDialog.getByRole('button', { name: 'Save Reading' }).click();
    await expect(page.getByText('Updated bedtime story')).toBeVisible();

    // Trends view shows Reading Aloud KPI & chart
    await page.getByRole('button', { name: /Trends/i }).first().click();
    await expect(page.getByText('Avg Reading / Day')).toBeVisible();
    await expect(page.getByText('Reading Aloud (Minutes / Day)')).toBeVisible();

    // Export view shows Reading Avg / Day card
    await page.getByRole('button', { name: /Export/i }).first().click();
    await expect(page.getByText('Reading Avg / Day')).toBeVisible();

    // Delete the logged reading entries from Timeline
    await page.getByRole('button', { name: /Timeline/i }).first().click();
    await page.getByRole('button', { name: 'Reading Aloud', exact: true }).click();
    const deleteButtons = page.getByRole('button', { name: 'Delete Reading Aloud' });
    await deleteButtons.first().click();
    await deleteButtons.first().click();
    await expect(page.getByText(/No events recorded for/)).toBeVisible();
  });
});
