import type { Page } from '@playwright/test';
import { addServer, type Control, createDatabase, expect, expectAccessible, succeeded, test } from './fixtures.ts';

async function fillStorage(page: Page, bucket: string, key: string) {
  await page.getByLabel('Storage address').fill(`https://${'a'.repeat(32)}.r2.cloudflarestorage.com`);
  await page.getByLabel('Bucket').fill(bucket);
  await page.getByLabel('Access key ID').fill(key);
  await page.getByLabel('Secret access key').fill('storage-secret');
  await page.getByLabel('Cloudflare API token').fill('cloudflare-token-1234567890');
}
async function setUpBackups(page: Page, control: Control) {
  await page.goto(`${control.url}/databases/shop`);
  await page.getByRole('link', { name: 'Set up backups' }).click();
  await fillStorage(page, 'shop-backups', 'shop-key');
  await page.getByRole('button', { name: 'Test and turn on' }).click();
  await succeeded(page);
}

test('from no backup to a database restored to a chosen second', async ({ page, control, ssh, second, secondSsh }) => {
  test.setTimeout(120_000);
  await addServer(page, control, ssh);
  await createDatabase(page, control);
  await page.goto(`${control.url}/databases/shop`);
  await expect(page.getByText('This database has no backups')).toBeVisible();
  await page.getByRole('link', { name: 'Set up backups' }).click();
  await expectAccessible(page);
  await setUpBackups(page, control);

  await page.goto(`${control.url}/backups`);
  await page.getByRole('link', { name: 'shop' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Backups of shop' })).toBeVisible();
  await expect(page.getByText('Every second between these times')).toBeVisible();
  await expect(page.getByText('No restore was proven yet')).toBeVisible();
  await expect(page.getByText('There is no free server')).toBeVisible();
  await expectAccessible(page);

  await page.getByLabel('Label').fill('before 2.0');
  await page.getByRole('button', { name: 'Back up now' }).click();
  await succeeded(page);
  await page.getByRole('link', { name: 'Backups' }).click();
  await page.getByRole('link', { name: 'shop' }).click();
  const backup = page.getByRole('listitem').filter({ hasText: 'before 2.0' });
  await backup.getByRole('button', { name: 'Keep after' }).click();
  await succeeded(page);
  await page.goBack();
  await expect(backup).toContainText('Kept');

  await addServer(page, control, secondSsh, 'db2');
  await page.reload();
  await page.getByLabel('Name').fill('shop-drill');
  await page.getByLabel("Server's own IPv4 address").fill('10.0.0.5');
  await page.getByLabel('This is a drill').check();
  await expect(page.getByLabel('Time in UTC')).not.toHaveValue('');
  await expectAccessible(page);
  await page.getByRole('button', { name: 'Restore' }).click();
  await succeeded(page);
  expect(second.changes).toContain('backup.restore');

  await page.goto(`${control.url}/backups`);
  await page.getByRole('link', { name: 'shop' }).click();
  await expect(page.getByText('Last proven restore')).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: 'shop-drill' })).toContainText('Data checked');
});

test('a time outside the window is refused with a reason', async ({ page, control, ssh, secondSsh, second }) => {
  await addServer(page, control, ssh);
  await createDatabase(page, control);
  await setUpBackups(page, control);
  await addServer(page, control, secondSsh, 'db2');
  await page.goto(`${control.url}/backups`);
  await page.getByRole('link', { name: 'shop' }).click();
  await page.getByLabel('Name').fill('copy');
  await page.getByLabel("Server's own IPv4 address").fill('10.0.0.5');
  await page.getByLabel('Time in UTC').fill('2020-01-01T00:00:00');
  await page.getByRole('button', { name: 'Restore' }).click();
  await expect(page.getByRole('alert')).toContainText('cannot be restored');
  expect(second.changes).toEqual([]);
});

test('deleting a database keeps a last backup, which stays restorable', async ({ page, control, ssh }) => {
  await addServer(page, control, ssh);
  await createDatabase(page, control);
  await setUpBackups(page, control);
  await page.goto(`${control.url}/databases/shop`);
  await expect(page.getByLabel('Make a last backup first')).toBeChecked();
  await page.getByLabel('Type shop to confirm').fill('shop');
  await page.getByRole('button', { name: 'Delete database' }).click();
  await succeeded(page);
  await page.goto(`${control.url}/backups`);
  await expect(page.getByText('Deleted')).toBeVisible();
  await page.getByRole('link', { name: 'shop' }).click();
  await expect(page.getByText('Last backup')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Back up now' })).toHaveCount(0);
  await expectAccessible(page);
});

test('storage that refuses dbpilot is explained, and the controller saves itself', async ({ page, control, bucket }) => {
  await control.signIn(page, 'owner');
  await page.goto(`${control.url}/backups`);
  await expect(page.getByText('Create a recovery key first')).toBeVisible();
  await page.goto(`${control.url}/users`);
  await page.getByRole('button', { name: 'Create recovery key' }).click();
  await page.getByLabel('I saved this').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await page.getByRole('link', { name: 'Backups' }).click();
  await expectAccessible(page);

  bucket.refuse = () => 'AccessDenied';
  await fillStorage(page, 'controller-backups', 'controller-key');
  await page.getByRole('button', { name: 'Test and save' }).click();
  await expect(page.getByRole('alert')).toContainText('cannot');
  bucket.refuse = undefined;
  await page.getByRole('button', { name: 'Test and save' }).click();
  await expect(page.getByText('Last saved')).toBeVisible();
  expect([...bucket.objects.keys()].filter((key) => key.endsWith('.dbpilot'))).toHaveLength(1);
  await expectAccessible(page);
});

test('a viewer sees backups and can change nothing', async ({ page, control, ssh }) => {
  await addServer(page, control, ssh);
  await createDatabase(page, control);
  await setUpBackups(page, control);
  await control.signIn(page, 'viewer');
  await page.goto(`${control.url}/backups`);
  await expect(page.getByRole('heading', { name: 'This controller' })).toHaveCount(0);
  await page.getByRole('link', { name: 'shop' }).click();
  await expect(page.getByText('Every second between these times')).toBeVisible();
  await expect(page.getByRole('button', { name: /Back up|Restore|Keep|Change/ })).toHaveCount(0);
});
