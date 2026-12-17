import { addServer, createDatabase, expect, expectAccessible, test } from './fixtures.ts';

test('alerts: email and heartbeat are set up by an owner, and secrets never come back', async ({ page, control }) => {
  await control.signIn(page, 'owner');
  await page.goto(`${control.url}/alerts`);
  await expect(page.getByText('No email is set up')).toBeVisible();
  await expect(page.getByText('No heartbeat is set up')).toBeVisible();
  await expectAccessible(page);
  await page.getByLabel('Mail server').fill('smtp.example.com');
  await page.getByLabel('User name').fill('dbpilot');
  await page.getByLabel('Password').fill('smtp-password-in-e2e');
  await page.getByLabel('From').fill('dbpilot@example.com');
  await page.getByLabel('To').fill('ops@example.com, oncall@example.com');
  await page.getByRole('button', { name: 'Save email' }).click();
  await expect(page.getByRole('button', { name: 'Send a test message' })).toBeVisible();
  await expect(page.getByText('Leave it empty to keep the saved one.')).toBeVisible();
  expect(await page.content()).not.toContain('smtp-password-in-e2e');
  await page.getByLabel('Address of the check').fill('http://hc-ping.com/abc');
  await page.getByRole('button', { name: 'Save heartbeat' }).click();
  await expect(page.getByRole('alert')).toContainText('https://');
  await expectAccessible(page);
});

test('logs, the live log of an operation, and the update window', async ({ page, control, ssh, database }) => {
  test.setTimeout(60_000);
  await addServer(page, control, ssh);
  await createDatabase(page, control);
  database.logLines = ['2026-12-17T10:00:00.000+00:00 I REPL Election succeeded', '2026-12-17T10:01:00.000+00:00 I NETWORK connection accepted'];
  await page.getByRole('link', { name: 'Logs' }).click();
  await page.getByLabel('Contains').fill('election');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(page.getByTestId('log-lines')).toHaveText('2026-12-17T10:00:00.000+00:00 I REPL Election succeeded');
  await page.getByLabel('Search operations').fill('install-mongodb');
  await page.getByRole('button', { name: 'Search operations' }).click();
  await expect(page.getByRole('link', { name: 'create of shop' }).first()).toBeVisible();
  await expectAccessible(page);
  await page.getByRole('link', { name: 'create of shop' }).first().click();
  await expect(page.getByRole('heading', { name: 'Log' })).toBeVisible();
  await expect(page.getByText('Step install-mongodb: done')).toBeVisible();

  await page.goto(`${control.url}/databases/shop`);
  await expect(page.getByText("This is the newest version that passed dbpilot's tests.")).toBeVisible();
  await page.getByLabel('Install tested patches in this window').check();
  await page.getByLabel('Day').selectOption('Wednesday');
  await page.getByLabel('Hour, in UTC').selectOption('2');
  await page.getByLabel('Allow updates that stop the database for some seconds').check();
  await page.getByRole('button', { name: 'Save window' }).click();
  await expect(page.getByText('The window is saved.')).toBeVisible();
  await expectAccessible(page);
});

test('a viewer sees alerts and the operation history, but no server logs and no settings', async ({ page, control }) => {
  await control.signIn(page, 'viewer');
  await page.goto(`${control.url}/alerts`);
  await expect(page.getByRole('heading', { name: 'Open problems' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Save/ })).toHaveCount(0);
  await page.goto(`${control.url}/logs`);
  await expect(page.getByRole('heading', { name: 'Server logs' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Operation history' })).toBeVisible();
});

test('an owner sees the version of dbpilot, and an update is refused without the installer', async ({ page, control }) => {
  await control.signIn(page, 'owner');
  await page.goto(`${control.url}/users`);
  await expect(page.getByText('This controller runs dbpilot dev.')).toBeVisible();
  await page.getByLabel('Version').fill('1.3.0');
  await page.getByRole('button', { name: 'Update dbpilot' }).click();
  await expect(page.getByRole('alert')).toContainText('was not installed with install.sh');
  await expectAccessible(page);
});
