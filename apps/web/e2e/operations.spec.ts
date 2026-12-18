import { expect, expectAccessible, test } from './fixtures.ts';

const OP = { id: 'op1', clusterId: 'shop-db', type: 'cluster.create', requestedBy: 'owner@example.com',
  stepKeys: ['prepare', 'install', 'start'] };

test('an operation is watched live', async ({ page, control }) => {
  await control.signIn(page, 'viewer');
  await page.goto(control.url);
  await page.getByRole('link', { name: 'Operations' }).click();
  await expect(page.getByText('No operations yet')).toBeVisible();
  await expectAccessible(page);

  const { operations } = control;
  operations.create(OP);
  operations.setStatus('op1', 'running');
  operations.setStep('op1', 'prepare', 'running');
  await page.getByRole('link', { name: 'Cluster create' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Cluster create' })).toBeVisible();
  await expect(page.getByText('cluster.create', { exact: true })).toBeVisible();
  const step = (name: string) => page.getByRole('listitem').filter({ hasText: name });
  await expect(step('prepare')).toContainText('Running');
  await expect(step('install')).toContainText('Waiting');
  await expectAccessible(page);

  operations.setStep('op1', 'prepare', 'done');
  operations.setStep('op1', 'install', 'running');
  await expect(step('prepare')).toContainText('Done');
  await expect(step('install')).toContainText('Running');
  await expect(page.getByRole('status')).toContainText('Step 2 of 3');

  for (const key of ['install', 'start']) operations.setStep('op1', key, 'done');
  operations.setStatus('op1', 'succeeded');
  await expect(page.getByRole('status')).toContainText('Succeeded');
  let requests = 0;
  page.on('request', (r) => { if (r.url().includes('/api/operations/')) requests++; });
  await page.waitForTimeout(2_500);
  expect(requests).toBe(0);
});

for (const [status, words] of [
  ['failed', 'stopped safely'],
  ['unknown', 'lost contact'],
  ['needs_operator', 'needs a person'],
] as const) {
  test(`${status} is explained, with the error as plain text`, async ({ page, control }) => {
    const { operations } = control;
    operations.create(OP);
    operations.setStatus('op1', 'running');
    operations.setStep('op1', 'prepare', status === 'failed' ? 'failed' : 'running');
    if (status === 'needs_operator') operations.setStatus('op1', 'unknown');
    operations.setStatus('op1', status, 'Step prepare: <b>no space</b>');
    await control.signIn(page, 'operator');
    await page.goto(`${control.url}/operations/op1`);
    await expect(page.getByRole('status')).toContainText(words);
    await expect(page.getByRole('paragraph').filter({ hasText: 'Step prepare: <b>no space</b>' })).toBeVisible();
    await expectAccessible(page);
  });
}

test('when the controller is gone, the page says it is old and recovers alone', async ({ page, control }) => {
  const { operations } = control;
  operations.create(OP);
  operations.setStatus('op1', 'running');
  operations.setStep('op1', 'prepare', 'running');
  await control.signIn(page, 'operator');
  await page.goto(`${control.url}/operations/op1`);
  await expect(page.getByRole('listitem').filter({ hasText: 'Prepare' })).toBeVisible();
  await control.stop();
  await expect(page.getByRole('alert')).toContainText('Not up to date');
  await expect(page.getByRole('listitem').filter({ hasText: 'Prepare' })).toBeVisible();
  operations.setStep('op1', 'prepare', 'done');
  await control.restart();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByRole('listitem').filter({ hasText: 'prepare' })).toContainText('Done');
});

test('an unknown operation is explained', async ({ page, control }) => {
  await control.signIn(page, 'viewer');
  await page.goto(`${control.url}/operations/nope`);
  await expect(page.getByRole('alert')).toContainText('Operation nope not found');
  let requests = 0;
  page.on('request', (r) => { if (r.url().includes('/api/operations/')) requests++; });
  await page.waitForTimeout(6_000);
  expect(requests).toBe(0);
});

test.describe('a page that breaks', () => {
  test('offers a reload in place of an empty screen', async ({ page, control, expectedErrors }) => {
    expectedErrors.push(/./);
    await control.signIn(page, 'viewer');
    await page.route('**/api/operations/x', (route) => route.fulfill({ json: { type: 'x', status: 'from-a-newer-version', steps: [], error: null } }));
    await page.goto(`${control.url}/operations/x`);
    await expect(page.getByRole('alert')).toContainText('This page stopped working');
    await page.unroute('**/api/operations/x');
    await page.getByRole('button', { name: 'Reload' }).click();
    await expect(page.getByRole('alert')).toContainText('Operation x not found');
  });
});
