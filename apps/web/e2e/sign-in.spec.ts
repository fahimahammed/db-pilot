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
  await page.getByLabel('I saved this in a safe place').check();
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
  await expect(heading(page, 'Send the invite code')).toBeFocused();
  const lost = (await page.getByTestId('secret-to-store').textContent()) ?? '';
  await expectAccessible(page);
  await storeCodes(page);
  await expect(page.getByRole('row', { name: new RegExp(EMAIL) })).toContainText('Invited');
  await expectAccessible(page);
  // The first code was lost, so the owner makes another one.
  await button(page, `New invite code for ${EMAIL}`).click();
  const code = (await page.getByTestId('secret-to-store').textContent()) ?? '';
  expect(code).not.toBe(lost);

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
  const { id } = await control.signIn(page, 'owner');
  await page.goto(control.url);
  await page.getByRole('link', { name: 'Create a recovery key' }).click();
  await button(page, 'Create recovery key').click();
  await expect(page.getByTestId('secret-to-store')).toHaveText(/^([0-9A-F]{8}-){7}[0-9A-F]{8}$/);
  await expectAccessible(page);
  const key = await page.getByTestId('secret-to-store').textContent();
  // Neither Back nor the end of the session may lose the key.
  await page.goBack();
  control.access.endSessions(id);
  const state = page.waitForResponse('**/api/state');
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  expect((await (await state).json()).step).toBe('signed_out');
  await expect(page.getByTestId('secret-to-store')).toHaveText(key ?? '');
  await control.signIn(page, 'owner');
  await storeCodes(page);
  await page.getByRole('link', { name: 'Users' }).click();
  await expect(page.getByRole('link', { name: 'Create a recovery key' })).toHaveCount(0);
  // A new key makes the stored one useless, so that needs a second step.
  await button(page, 'Replace recovery key').click();
  await expect(page.getByText('The old recovery key stops working')).toBeFocused();
  await button(page, 'Keep the old key').click();
  await expect(heading2(page, 'Recovery key')).toBeFocused();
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

test('the password can be shown, help for a lost account is one click away, and nothing about the installation is shown', async ({ page, control }) => {
  await control.signIn(page, 'owner');
  await page.context().clearCookies();
  await page.goto(control.url);
  await expect(heading(page, 'Sign in')).toBeVisible();
  const password = page.getByLabel('Password');
  await password.fill(PASSWORD);
  await expect(password).toHaveAttribute('type', 'password');
  await button(page, 'Show').click();
  await expect(password).toHaveAttribute('type', 'text');
  await expect(button(page, 'Hide')).toHaveAttribute('aria-pressed', 'true');
  await button(page, 'Hide').click();
  await expect(password).toHaveAttribute('type', 'password');
  await expect(page.getByText('Ask an owner')).toBeHidden();
  await page.getByText('Cannot sign in?').click();
  await expect(page.getByText('Ask an owner')).toBeVisible();
  // Anyone can see this page: it names no command, path or version of this installation.
  for (const secret of ['sudo', 'journalctl', '/var/lib', 'Version', 'Development build']) {
    await expect(page.getByText(secret)).toHaveCount(0);
  }
  await expectAccessible(page);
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

test('an old page cannot silently replace the recovery key of another owner', async ({ page, control }) => {
  await control.signIn(page, 'owner');
  await page.goto(`${control.url}/users`);
  await expect(button(page, 'Create recovery key')).toBeVisible();
  // Another owner was faster.
  await page.evaluate(() => fetch('/api/recovery-key', { method: 'POST' }));
  await button(page, 'Create recovery key').click();
  await expect(page.getByRole('alert')).toContainText('already has a recovery key');
  await expect(button(page, 'Replace recovery key')).toBeVisible();
  await button(page, 'Replace recovery key').click();
  await button(page, 'Create new key').click();
  await expect(heading(page, 'Store the recovery key')).toBeFocused();
});

test('continuing after the backup codes does not start 2FA again, also on a bad connection', async ({ page, control }) => {
  await fillSetup(page, control);
  await enroll(page);
  let enrolls = 0;
  page.on('request', (r) => { if (r.url().endsWith('/2fa/enroll')) enrolls++; });
  await page.route('**/api/state', (route) => route.abort());
  await storeCodes(page);
  await expect(page.getByRole('alert')).toContainText('Cannot reach the controller');
  await expect(heading(page, 'Store your backup codes')).toBeVisible();
  await page.unroute('**/api/state');
  await page.route('**/api/state', async (route) => {
    await new Promise((done) => setTimeout(done, 500));
    await route.continue();
  });
  await button(page, 'Continue').click();
  await expect(heading(page, 'Servers')).toBeFocused();
  expect(enrolls).toBe(0);
});

test('the 2FA secret of one person is never shown to another', async ({ page, control }) => {
  const pending = async (email: string) => {
    const { id } = control.access.createUser({ email, role: 'viewer' });
    control.access.setPassword(id, 'unusable');
    const value = control.access.createSession(id, 'pending', Date.now(), 60_000);
    await page.context().addCookies([{ name: 'dbpilot_session', value, url: control.url }]);
  };
  await pending('a@example.com');
  await page.goto(control.url);
  const first = await page.getByTestId('totp-secret').textContent();
  await pending('b@example.com');
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await expect(page.getByTestId('totp-secret')).not.toHaveText(first ?? '');
  await enroll(page);
  expect(control.audit.list({ limit: 1 })[0]).toMatchObject({ actor: 'b@example.com', action: '2fa.confirm' });
});

test('an ended session is explained, a sign-out is not', async ({ page, control }) => {
  const { id } = await control.signIn(page, 'viewer');
  await page.goto(control.url);
  await expect(heading(page, 'Servers')).toBeVisible();
  control.access.endSessions(id);
  await page.getByRole('link', { name: 'Operations' }).click();
  await expect(page.getByText('Your session ended')).toBeVisible();
  await control.signIn(page, 'viewer');
  await page.goto(control.url);
  // The answer to the sign-out arrives, and then the connection is lost.
  await expect(heading(page, 'Servers')).toBeVisible();
  await page.route('**/api/state', (route) => route.abort());
  await button(page, 'Sign out').click();
  await expect(heading(page, 'Sign in')).toBeVisible();
  await expect(page.getByText('Your session ended')).toHaveCount(0);
  await expect(page.getByText('viewer@example.com')).toHaveCount(0);
});
