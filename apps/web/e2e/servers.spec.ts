import type { Page } from '@playwright/test';
import { type Control, expect, expectAccessible, type Ssh, test } from './fixtures.ts';

const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function openForm(page: Page, control: Control) {
  await control.signIn(page, 'owner');
  await page.goto(control.url);
  await page.getByRole('link', { name: 'Add server' }).click();
}
async function fillDetails(page: Page, ssh: Ssh, change: { name?: string; port?: number } = {}) {
  await page.getByLabel('Name', { exact: true }).fill(change.name ?? 'db1');
  await page.getByLabel('IP address or host name').fill('127.0.0.1');
  await page.getByLabel('SSH port').fill(String(change.port ?? ssh.port));
  await page.getByLabel('Login user').fill('dbpilot');
  await page.getByLabel('Private SSH key').fill(ssh.privateKey);
  await button(page, 'Show fingerprint').click();
}
const compare = (page: Page) => page.getByRole('heading', { name: 'Compare the fingerprint' });

test('add a server from the browser and check it', async ({ page, control, ssh }) => {
  await control.signIn(page, 'owner');
  await page.goto(control.url);
  await expect(page.getByText('No servers yet')).toBeVisible();
  await expectAccessible(page);
  await page.getByRole('link', { name: 'Add server' }).click();
  await expectAccessible(page);

  await page.getByLabel('Choose a key file').setInputFiles({ name: 'id', mimeType: '', buffer: Buffer.from(ssh.privateKey) });
  await expect(page.getByLabel('Private SSH key')).toHaveValue(ssh.privateKey);
  await fillDetails(page, ssh);
  await expect(compare(page)).toBeVisible();
  await expectAccessible(page);
  const shown = await page.getByTestId('fingerprint').textContent();
  expect(shown).toMatch(/^SHA256:/);
  expect(ssh.logins()).toBe(0);
  await button(page, 'It matches, add server').click();

  await expect(page.getByRole('heading', { level: 2, name: 'db1' })).toBeVisible();
  expect(control.servers.getByName('db1')).toMatchObject({ hostKey: shown, port: ssh.port });
  await button(page, 'Check db1').click();
  await expect(page.getByText('db1 is ready')).toBeVisible();

  ssh.answers['uname -m'] = 'aarch64\n';
  await button(page, 'Check db1').click();
  await expect(page.getByText('db1 is ready, with something to know')).toBeVisible();
  await expect(page.getByText(/ARM servers are not tested yet/)).toBeVisible();
  ssh.answers['uname -m'] = 'riscv64\n';
  await button(page, 'Check db1').click();
  await expect(page.getByText('db1 is not suitable')).toBeVisible();
  await expect(page.getByText(/The riscv64 processor is not supported/)).toBeVisible();
  await expectAccessible(page);
});

test('a fingerprint that does not match saves nothing', async ({ page, control, ssh }) => {
  await openForm(page, control);
  await fillDetails(page, ssh);
  await button(page, 'It does not match').click();
  await expect(page.getByRole('alert')).toContainText('Nothing was saved');
  await expect(page.getByText('Nothing was saved')).toBeFocused();
  expect(control.servers.list()).toEqual([]);
  expect(ssh.logins()).toBe(0);
});

test('after a change of address the fingerprint is read again', async ({ page, control, ssh }) => {
  await openForm(page, control);
  await fillDetails(page, ssh);
  const first = await page.getByTestId('fingerprint').textContent();
  await button(page, 'Back').click();
  await expect(page.getByTestId('fingerprint')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Server details' })).toBeFocused();
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('db1');
  await ssh.replace();
  await button(page, 'Show fingerprint').click();
  await expect(compare(page)).toBeVisible();
  expect(await page.getByTestId('fingerprint').textContent()).not.toBe(first);
});

test('an edit while the server is asked does not move the fingerprint to another address', async ({ page, control, ssh }) => {
  await openForm(page, control);
  await page.route('**/scan', async (route) => {
    await new Promise((done) => setTimeout(done, 400));
    await route.continue();
  });
  await fillDetails(page, ssh);
  const host = page.getByLabel('IP address or host name');
  await expect(host).not.toBeEditable();
  await host.focus();
  await page.keyboard.type('9');
  await expect(compare(page)).toBeVisible();
  await expect(page.getByText(`db1, dbpilot@127.0.0.1, port ${ssh.port}`)).toBeVisible();
  await button(page, 'It matches, add server').click();
  await expect(page.getByRole('heading', { level: 2, name: 'db1' })).toBeVisible();
  expect(control.servers.getByName('db1').host).toBe('127.0.0.1');
});

test('a server that does not answer is explained', async ({ page, control, ssh }) => {
  await openForm(page, control);
  await fillDetails(page, ssh, { port: 1 });
  await expect(page.getByRole('alert')).toContainText('Cannot connect to 127.0.0.1:1');
  await expect(page.getByLabel('Private SSH key')).toHaveValue(ssh.privateKey);
});

test('a name that is taken can be corrected', async ({ page, control, ssh }) => {
  control.servers.add({ id: 'x', name: 'db1', host: 'h', port: 22, username: 'u', keyPath: '/k', keySealed: null, hostKey: 'SHA256:x' });
  await openForm(page, control);
  await fillDetails(page, ssh);
  await button(page, 'It matches, add server').click();
  await expect(page.getByRole('alert')).toContainText('A server named db1 already exists');
  await button(page, 'Back').click();
  await fillDetails(page, ssh, { name: 'db2' });
  await button(page, 'It matches, add server').click();
  await expect(page.getByRole('heading', { level: 2, name: 'db2' })).toBeVisible();
});

test('a double click sends one request', async ({ page, control, ssh }) => {
  await openForm(page, control);
  await fillDetails(page, ssh);
  let requests = 0;
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/servers')) requests++; });
  await button(page, 'It matches, add server').dblclick();
  await expect(page.getByRole('heading', { level: 2, name: 'db1' })).toBeVisible();
  expect(requests).toBe(1);
});

test('a server that was replaced is refused', async ({ page, control, ssh }) => {
  await openForm(page, control);
  await fillDetails(page, ssh);
  await button(page, 'It matches, add server').click();
  await expect(page.getByRole('heading', { level: 2, name: 'db1' })).toBeVisible();
  const before = ssh.logins();
  await ssh.replace();
  await button(page, 'Check db1').click();
  await expect(page.getByRole('alert')).toContainText('host key is not the confirmed one');
  expect(ssh.logins()).toBe(before);
});

test('text from a server is never treated as a page', async ({ page, control, ssh }) => {
  await openForm(page, control);
  await fillDetails(page, ssh);
  await button(page, 'It matches, add server').click();
  // The controller refuses such answers already. This is the second line of defence.
  const message = '<img src=x onerror=alert(1)>';
  await page.route('**/check', (route) =>
    route.fulfill({ json: { ready: false, findings: [{ code: 'x', level: 'block', message }] } }));
  await button(page, 'Check db1').click();
  await expect(page.getByText(/<img src=x/)).toBeVisible();
  await expect(page.locator('main img')).toHaveCount(0);
});

test('a viewer sees servers but cannot change them', async ({ page, control }) => {
  control.servers.add({ id: 'x', name: 'db1', host: '10.0.0.5', port: 22, username: 'u', keyPath: '/k', keySealed: null, hostKey: 'SHA256:x' });
  await control.signIn(page, 'viewer');
  await page.goto(control.url);
  await expect(page.getByText('10.0.0.5')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Add server' })).toHaveCount(0);
  await expect(button(page, 'Check db1')).toHaveCount(0);
  await page.goto(`${control.url}/servers/add`);
  await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
});

test('the whole form works with the keyboard', async ({ page, control, ssh }) => {
  await control.signIn(page, 'owner');
  await page.goto(`${control.url}/servers/add`);
  await page.getByLabel('Name', { exact: true }).focus();
  await page.keyboard.type('db1');
  for (const text of ['127.0.0.1', String(ssh.port), 'dbpilot']) {
    await page.keyboard.press('Tab');
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type(text);
  }
  await page.getByLabel('Private SSH key').fill(ssh.privateKey);
  await page.getByLabel('Login user').press('Enter');
  await expect(compare(page)).toBeFocused();
  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { level: 2, name: 'db1' })).toBeVisible();
});

test('the page recovers by itself when the controller is back', async ({ page, control }) => {
  await control.signIn(page, 'owner');
  await page.goto(`${control.url}/operations`);
  await expect(page.getByText('No operations yet')).toBeVisible();
  await control.stop();
  await page.getByRole('link', { name: 'Servers' }).click();
  await expect(page.getByRole('alert').first()).toContainText('Cannot reach the controller');
  await control.restart();
  await expect(page.getByText('No servers yet')).toBeVisible({ timeout: 8_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('someone who left the page is not pulled back', async ({ page, control, ssh }) => {
  await openForm(page, control);
  await fillDetails(page, ssh);
  await expect(compare(page)).toBeVisible();
  await page.route('**/api/servers', async (route) => {
    if (route.request().method() === 'POST') await new Promise((done) => setTimeout(done, 500));
    await route.continue();
  });
  const saved = page.waitForResponse((r) => r.request().method() === 'POST');
  await button(page, 'It matches, add server').click();
  await page.getByRole('link', { name: 'Operations' }).click();
  await saved;
  await page.waitForTimeout(300);
  await expect(page.getByRole('heading', { level: 1, name: 'Operations' })).toBeVisible();
});
