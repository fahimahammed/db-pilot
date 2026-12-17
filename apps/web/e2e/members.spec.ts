import { addServer, createDatabase, expect, expectAccessible, test } from './fixtures.ts';

test('three servers are offered, a second one is never called highly available, and places can be named', async ({ page, control, ssh, secondSsh }) => {
  test.setTimeout(90_000);
  await addServer(page, control, ssh);
  await addServer(page, control, secondSsh, 'db2');

  await page.goto(`${control.url}/create-database`);
  await page.getByLabel('Three servers, highly available').check();
  await expect(page.getByText('Three servers need two more free servers')).toBeVisible();
  await expect(page.getByText('One server is not highly available')).toBeHidden();
  await expectAccessible(page);
  await page.getByLabel('Three servers, highly available').uncheck();
  await createDatabase(page, control);

  await page.goto(`${control.url}/databases/shop`);
  await expect(page.getByRole('heading', { name: 'Servers', exact: true })).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: 'db1' }).first()).toContainText('n1');
  await expect(page.getByRole('button', { name: 'Switch the primary' })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Remove n1' })).toBeHidden();
  await page.getByLabel('Server 2: server').selectOption('db2');
  await expect(page.getByLabel('Server 2: own IPv4 address')).toHaveValue('127.0.0.1');
  await expect(page.getByText('Two servers are not highly available')).toBeVisible();
  await page.getByRole('button', { name: 'Replace n1' }).click();
  await expect(page.getByText('gets a vote before n1 loses its own')).toBeVisible();
  await expect(page.getByLabel('Type n1 to confirm')).toBeVisible();
  await expectAccessible(page);

  await page.getByRole('link', { name: 'Servers' }).click();
  await page.getByRole('button', { name: 'Change place of db1' }).click();
  await page.getByLabel('Place of db1').fill('hetzner fsn1');
  await page.getByRole('button', { name: 'Save place' }).click();
  await expect(page.getByText('hetzner fsn1')).toBeVisible();
  expect(control.servers.getByName('db1').location).toBe('hetzner fsn1');
  await expectAccessible(page);
});

test('a viewer sees the servers of a database and can change none of them', async ({ page, control, ssh }) => {
  await addServer(page, control, ssh);
  await createDatabase(page, control);
  await control.signIn(page, 'viewer');
  await page.goto(`${control.url}/databases/shop`);
  await expect(page.getByRole('heading', { name: 'Servers', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: /Replace|Remove|Add servers|Switch/ })).toHaveCount(0);
  await page.goto(`${control.url}/servers`);
  await expect(page.getByRole('button', { name: /Change place/ })).toHaveCount(0);
});
