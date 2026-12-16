import type { Page } from '@playwright/test';
import { hashPassword } from '../../api/src/auth/password.ts';
import { codeAt } from '../../api/src/auth/totp.ts';
import { type Control, expect, expectAccessible, test } from './fixtures.ts';

const EMAIL = 'me@example.com';
const PASSWORD = 'correct horse battery';
const heading = (page: Page, name: string) => page.getByRole('heading', { level: 1, name });
const heading2 = (page: Page, name: string) => page.getByRole('heading', { level: 2, name });
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function fillSetup(page: Page, control: Control, code = control.setupCode()) {
  await page.goto(control.url);
  await page.getByLabel('Setup code').fill(code);
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await button(page, 'Create owner').click();
}
async function enroll(page: Page) {
  const secret = (await page.getByTestId('totp-secret').textContent())?.replace(/\s/g, '') ?? '';
  await page.getByLabel('6-digit code').fill(codeAt(secret, Math.floor(Date.now() / 30_000)));
  await button(page, 'Turn on 2FA').click();
  await expect(heading(page, 'Store your backup codes')).toBeVisible();
  return page.getByTestId('secret-to-store').locator('li').allTextContents();
}
async function storeCodes(page: Page) {
  await page.getByLabel('I stored them in a safe place').check();
  await button(page, 'Continue').click();
}
async function login(page: Page, password = PASSWORD) {
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(password);
  await button(page, 'Sign in').click();
}

test('the first owner sets up dbpilot, signs out and signs in again', async ({ page, control }) => {
  await page.goto(control.url);
  await expect(heading(page, 'Set up dbpilot')).toBeVisible();
  await expectAccessible(page);

  await fillSetup(page, control, 'wrong');
  await expect(page.getByRole('alert')).toContainText('This setup code is not right');
  await fillSetup(page, control);

  await expect(heading(page, 'Set up 2FA')).toBeVisible();
  await expect(page.getByRole('img', { name: 'QR code' })).toBeVisible();
  await expectAccessible(page);
  await page.getByLabel('6-digit code').fill('000000');
  await button(page, 'Turn on 2FA').click();
  await expect(page.getByRole('alert')).toContainText('This code is not right');

  const codes = await enroll(page);
  expect(codes).toHaveLength(10);
  await expectAccessible(page);
  await expect(button(page, 'Continue')).toBeDisabled();
  await storeCodes(page);
  await expect(heading(page, 'Servers')).toBeVisible();

  await button(page, 'Sign out').click();
  await expect(heading(page, 'Sign in')).toBeVisible();
  await expectAccessible(page);
  await login(page, 'not the password');
  await expect(page.getByRole('alert')).toContainText('The email or password is not right');
  await login(page);
  await expect(heading(page, 'Enter your 2FA code')).toBeVisible();
  await expectAccessible(page);
  await page.getByLabel('Code', { exact: true }).fill(codes[0] ?? '');
  await button(page, 'Continue').click();
  await expect(heading(page, 'Servers')).toBeVisible();
});

test('backup codes stay while the user is in their password manager', async ({ page, control }) => {
  await fillSetup(page, control);
  const codes = await enroll(page);
  const state = page.waitForResponse('**/api/state');
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  expect((await (await state).json()).step).toBe('signed_in');
  await page.waitForTimeout(200);
  expect(await page.getByTestId('secret-to-store').locator('li').allTextContents()).toEqual(codes);
  // Closing the tab now would lose them, so the browser asks first.
  let asked = false;
  page.on('dialog', async (dialog) => { asked = dialog.type() === 'beforeunload'; await dialog.dismiss(); });
  await page.close({ runBeforeUnload: true });
  await expect.poll(() => asked).toBe(true);
});

test('a reload during 2FA setup continues there', async ({ page, control }) => {
  await fillSetup(page, control);
  await expect(heading(page, 'Set up 2FA')).toBeVisible();
  await page.reload();
  await enroll(page);
});

test('an invited user chooses a password and gets 2FA', async ({ page, control, browser }) => {
  await control.signIn(page, 'owner');
  await page.goto(`${control.url}/users`);
  await expect(heading(page, 'Users')).toBeVisible();
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Role').selectOption('viewer');
  await button(page, 'Create invite').click();
  const code = (await page.getByTestId('secret-to-store').textContent()) ?? '';
  await expect(page.getByRole('row', { name: new RegExp(EMAIL) })).toContainText('Invited');
  await expectAccessible(page);

  const other = await (await browser.newContext()).newPage();
  await other.goto(control.url);
  await button(other, 'I have an invite code').click();
  await expect(heading(other, 'Use your invite code')).toBeVisible();
  await expectAccessible(other);
  await other.getByLabel('Invite code').fill(code);
  await other.getByLabel('Password').fill(PASSWORD);
  await button(other, 'Save password').click();
  await enroll(other);
  await storeCodes(other);
  await expect(heading(other, 'Servers')).toBeVisible();
  await expect(other.getByRole('link', { name: 'Users' })).toHaveCount(0);
  await other.goto(`${control.url}/users`);
  await expect(heading(other, 'Page not found')).toBeVisible();
  await other.context().close();
});

test('a person can leave the 2FA step and sign in with another account', async ({ page, control }) => {
  const { id } = control.access.createUser({ email: EMAIL, role: 'viewer' });
  control.access.setPassword(id, await hashPassword(PASSWORD));
  control.access.confirmTotp(id, 0);
  await page.goto(control.url);
  await login(page);
  await button(page, 'Sign in with another account').click();
  await expect(heading(page, 'Sign in')).toBeVisible();
  await login(page);
  await expect(heading(page, 'Enter your 2FA code')).toBeVisible();
});

test('the owner is reminded to create a recovery key', async ({ page, control }) => {
  await control.signIn(page, 'owner');
  await page.goto(control.url);
  await page.getByRole('link', { name: 'Create a recovery key' }).click();
  await button(page, 'Create recovery key').click();
  await expect(page.getByTestId('secret-to-store')).toHaveText(/^([0-9A-F]{8}-){7}[0-9A-F]{8}$/);
  await expectAccessible(page);
  await expect(page.getByRole('link', { name: 'Create a recovery key' })).toHaveCount(0);
  await storeCodes(page);
  // A new key makes the stored one useless, so that needs a second step.
  await button(page, 'Replace recovery key').click();
  await expect(page.getByText('The old recovery key stops working')).toBeVisible();
  await button(page, 'Keep the old key').click();
  expect(control.audit.list({ limit: 10 }).filter((e) => e.action === 'recovery_key.create')).toHaveLength(1);
});

test('when the session ends, nothing of the old user stays on the screen', async ({ page, control }) => {
  const addServer = (name: string) => control.servers.add({
    id: name, name, host: 'h', port: 22, username: 'u', keyPath: '/k', keySealed: null, hostKey: 'SHA256:x' });
  addServer('db-secret-name');
  const { id } = await control.signIn(page, 'owner');
  await page.goto(control.url);
  await expect(heading2(page, 'db-secret-name')).toBeVisible();
  control.access.endSessions(id);
  await page.getByRole('link', { name: 'Operations' }).click();
  await expect(heading(page, 'Sign in')).toBeVisible();
  await expect(page.getByText('owner@example.com')).toHaveCount(0);

  // Another person signs in on this tab. While their data loads, nothing old is shown.
  await page.route('**/api/servers', () => {});
  await control.signIn(page, 'viewer');
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await page.getByRole('link', { name: 'Servers' }).click();
  await expect(heading(page, 'Servers')).toBeVisible();
  await expect(page.getByText('db-secret-name')).toHaveCount(0);
});

test('secrets are never stored by the page', async ({ page, control }) => {
  await fillSetup(page, control);
  await enroll(page);
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie])).toEqual([0, 0, '']);
  expect(page.url()).toBe(`${control.url}/`);
});

test('a controller that cannot be reached is explained', async ({ page, control }) => {
  await page.goto(control.url);
  await expect(heading(page, 'Set up dbpilot')).toBeVisible();
  await control.stop();
  await page.getByLabel('Setup code').fill('x');
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Password').fill(PASSWORD);
  await button(page, 'Create owner').click();
  await expect(page.getByRole('alert').first()).toContainText('controller');
  await expect(button(page, 'Create owner')).toBeEnabled();
});
