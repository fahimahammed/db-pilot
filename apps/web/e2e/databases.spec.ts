import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { type Control, expect, expectAccessible, type Ssh, test } from './fixtures.ts';

/** A server that dbpilot already knows. Its host key is confirmed by the real scan. */
async function addServer(page: Page, control: Control, ssh: Ssh) {
  await control.signIn(page, 'owner');
  const scan = await page.request.post(`${control.url}/api/servers/scan`, { data: { host: '127.0.0.1', port: ssh.port } });
  const { hostKey } = (await scan.json()) as { hostKey: string };
  const added = await page.request.post(`${control.url}/api/servers`, {
    data: { name: 'db1', host: '127.0.0.1', port: ssh.port, username: 'dbpilot', privateKey: ssh.privateKey, hostKey },
  });
  expect(added.status()).toBe(201);
}
const succeeded = (page: Page) => expect(page.getByRole('status')).toContainText('Succeeded', { timeout: 20_000 });

async function createDatabase(page: Page, control: Control) {
  await page.goto(`${control.url}/databases`);
  await page.getByRole('link', { name: 'Create database' }).click();
  await page.getByLabel('Name').fill('shop');
  await page.getByLabel("Server's own IPv4 address").fill('10.0.0.5');
  await page.getByRole('button', { name: 'Create database' }).click();
  await succeeded(page);
}

test('from a server to a database that an application can use, then delete it', async ({ page, control, ssh, database }) => {
  test.setTimeout(90_000);
  await addServer(page, control, ssh);
  await page.goto(control.url);
  await page.getByRole('link', { name: 'Databases' }).click();
  await expect(page.getByText('No databases yet')).toBeVisible();
  await expectAccessible(page);
  await page.getByRole('link', { name: 'Create database' }).click();
  await expect(page.getByLabel("Server's own IPv4 address")).toHaveValue('127.0.0.1');
  await expect(page.getByText('loses full sudo')).toBeVisible();
  await expectAccessible(page);
  await createDatabase(page, control);
  await page.getByRole('link', { name: 'shop' }).click();

  await expect(page.getByRole('heading', { level: 1, name: 'shop' })).toBeVisible();
  await expect(page.getByText('not highly available')).toBeVisible();
  await expect(page.getByText('no application can connect')).toBeVisible();
  await expectAccessible(page);

  await page.getByLabel('User name').fill('app');
  await page.getByLabel('Database of the user').fill('orders');
  await page.getByRole('button', { name: 'Add user' }).click();
  const secret = (await page.getByTestId('secret-to-store').textContent()) ?? '';
  expect(secret).toMatch(/^mongodb:\/\/app:[\w-]{32}@10\.0\.0\.5:27017\/orders\?tls=true/);
  await page.getByLabel('I saved this').check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('listitem').filter({ hasText: 'Can read and write orders' })).toContainText('Active');
  expect(secret).toContain(database.users.get('app')?.password ?? 'missing');
  expect(await page.content()).not.toContain(database.users.get('app')?.password ?? 'missing');

  await page.getByLabel('IPv4 address, network or domain').fill('0.0.0.0/0');
  await expect(page.getByText('Nearly everyone on the internet')).toBeVisible();
  await page.getByLabel('IPv4 address, network or domain').fill('203.0.113.7');
  await page.getByRole('button', { name: 'Allow', exact: true }).click();
  const rule = page.getByRole('listitem').filter({ hasText: '203.0.113.7/32' }).first();
  await expect(rule).toContainText('Active');
  expect(database.rules?.clients).toEqual(['203.0.113.7/32']);
  await expectAccessible(page);

  await rule.getByRole('button', { name: 'Remove 203.0.113.7/32' }).click();
  await rule.getByRole('button', { name: 'Remove 203.0.113.7/32' }).click();
  await expect(page.getByText('no application can connect')).toBeVisible();

  await page.getByLabel('Type shop to confirm').fill('shop');
  await page.getByRole('button', { name: 'Delete database' }).click();
  await succeeded(page);
  await page.getByRole('link', { name: 'Databases' }).click();
  await expect(page.getByText('No databases yet')).toBeVisible();
  await page.getByRole('link', { name: 'Create database' }).click();
  await expect(page.getByText('There is no free server')).toBeVisible();
});

test('a failed creation says why, and continues after the problem is solved', async ({ page, control, ssh, database }) => {
  database.facts['uname -r'] = '7.0.0-1021-aws\n';
  await addServer(page, control, ssh);
  await page.goto(`${control.url}/create-database`);
  await page.getByLabel('Name').fill('shop');
  await page.getByRole('button', { name: 'Create database' }).click();
  await expect(page.getByRole('status')).toContainText('Failed', { timeout: 20_000 });
  await expect(page.getByText('MongoDB can crash on kernel 7.0.0')).toBeVisible();
  await expectAccessible(page);
  await page.goto(`${control.url}/databases/shop`);
  await expect(page.getByRole('status')).toContainText('its last operation failed');
  await expectAccessible(page);
  database.facts['uname -r'] = '6.8.0-50-generic\n';
  await page.getByRole('link', { name: 'See what happened' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await succeeded(page);
});

test('imports a dump and changes settings', async ({ page, control, ssh, database }) => {
  await addServer(page, control, ssh);
  await createDatabase(page, control);
  await page.goto(`${control.url}/databases/shop`);
  await expect(page.getByText('mongodump --archive --gzip')).toBeVisible();
  writeFileSync(join(control.dataDir, 'imports', 'old.archive'), 'archive');
  await page.reload();
  await page.getByLabel('Database in the file').fill('old');
  await page.getByLabel('New database').fill('orders');
  await page.getByRole('button', { name: 'Import' }).click();
  await succeeded(page);
  expect(database.imported).toBe('archive');

  await page.goto(`${control.url}/databases/shop`);
  await page.getByLabel('Most connections at once').fill('500');
  await page.getByRole('button', { name: 'Change connections' }).click();
  await succeeded(page);
  expect(database.configured['maxConnections']).toBe(500);

  await page.goto(`${control.url}/databases/shop`);
  await page.getByRole('button', { name: 'Test the firewall' }).click();
  await succeeded(page);
});

test('a viewer sees everything and can change nothing', async ({ page, control, ssh }) => {
  await addServer(page, control, ssh);
  await createDatabase(page, control);
  await control.signIn(page, 'viewer');
  await page.goto(`${control.url}/databases/shop`);
  await expect(page.getByTestId('connection-string')).toContainText('<password>');
  await expect(page.getByRole('link', { name: 'Download CA file' })).toBeVisible();
  for (const name of ['Add user', 'Allow', 'Delete database', 'Renew now', 'Change connections']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0);
  }
  await page.goto(`${control.url}/create-database`);
  await expect(page.getByText('Page not found')).toBeVisible();
});

test('Cloudflare is set up without showing the token again', async ({ page, control }) => {
  await control.signIn(page, 'owner');
  await page.goto(`${control.url}/dns`);
  await expectAccessible(page);
  await page.getByLabel('Zone').fill('example.com');
  await page.getByLabel('API token').fill('cloudflare-token-1234567890');
  await page.getByRole('button', { name: 'Check and save' }).click();
  await expect(page.getByRole('status')).toContainText('dbpilot can change example.com');
  await expect(page.getByLabel('API token')).toHaveValue('');
});
