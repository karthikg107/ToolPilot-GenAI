import { test, expect, type Page } from '@playwright/test';

async function start(page: Page, input: string) {
  await page.goto('/');
  await page.getByLabel('Describe your task').fill(input);
  await page.getByRole('button', { name:'Start task', exact:true }).click();
  await expect(page).toHaveURL(/\/tasks\//);
}
test('J1: a read task finishes, exposes trace evidence and survives refresh', async ({ page }) => {
  await start(page, 'For ORD-1001, show the invoice total, total captured payments, refunded amount and net paid.');
  await expect(page.getByRole('heading', { name:'Run outcome' })).toBeVisible();
  await expect(page.locator('.answer-text')).toContainText('€100.00');
  await expect(page.locator('.trace-event')).not.toHaveCount(0);
  await page.locator('.trace-event').filter({ hasText:'Tool selected' }).first().locator('summary').click();
  await expect(page.locator('.trace-details').filter({ visible:true }).first()).toContainText('arguments');
  await page.reload();
  await expect(page.locator('.answer-text')).toContainText('€100.00');
  await page.getByRole('link', { name:'Run history', exact:true }).click();
  await expect(page.getByRole('link', { name:/For ORD-1001/ }).first()).toBeVisible();
});

test('J2: approval binds to the displayed preview and double clicks commit once', async ({ page }) => {
  await start(page, 'Refund the eligible amount for ORD-1002.');
  await expect(page.getByRole('heading', { name:'Review the proposed change' })).toBeVisible();
  await expect(page.locator('.approval-amount')).toHaveText('€80.00');
  await expect(page.locator('.run-stats')).toContainText('Committed changes0');
  // Dispatch two clicks in the same turn; the application must lock synchronously.
  await page.getByRole('button', { name:'Confirm change', exact:true }).evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
  await expect(page.getByRole('heading', { name:'Run outcome' })).toBeVisible();
  await expect(page.locator('.committed-list>div')).toHaveCount(1);
  await expect(page.locator('.run-stats')).toContainText('Committed changes1');
  await expect(page.getByRole('button', { name:/Prepare rollback/ })).toBeEnabled();
});

test('a declined preview creates no changes', async ({ page }) => {
  await start(page, 'Refund the eligible amount for ORD-1002.');
  await page.getByRole('button', { name:'Decline change' }).click();
  await expect(page.getByRole('heading', { name:'Run outcome' })).toBeVisible();
  await expect(page.locator('.run-stats')).toContainText('Committed changes0');
  await expect(page.locator('.committed-list')).toHaveCount(0);
});

test('a stale approval in a second tab refreshes to the committed outcome', async ({ page, context }) => {
  await start(page, 'Refund the eligible amount for ORD-1002.');
  await expect(page.getByRole('heading', { name:'Review the proposed change' })).toBeVisible();
  const second = await context.newPage();
  await second.goto(page.url());
  await expect(second.getByRole('button', { name:'Confirm change', exact:true })).toBeVisible();
  await second.route('**/api/tasks/*/approval', async route => {
    await page.getByRole('button', { name:'Confirm change', exact:true }).click();
    await expect(page.getByRole('heading', { name:'Run outcome' })).toBeVisible();
    await route.continue();
  });
  await second.getByRole('button', { name:'Confirm change', exact:true }).click();
  await expect(second.getByRole('alert')).toContainText('latest task state');
  await expect(second.locator('.committed-list>div')).toHaveCount(1);
  await expect(second.getByRole('button', { name:'Confirm change', exact:true })).toHaveCount(0);
});

test('J3: ambiguous customers need a choice; cancellation commits nothing', async ({ page }) => {
  await start(page, 'Refund Alex’s last order.');
  await expect(page.locator('.clarification-options button')).toHaveCount(2);
  await expect(page.locator('.clarification-options')).toContainText('Alex');
  await expect(page.locator('.run-stats')).toContainText('Committed changes0');
  await page.getByRole('button', { name:'Cancel task' }).click();
  await expect(page.locator('.task-overview .status')).toHaveText('Cancelled');
});

test('saved workflow replay has fresh approval and supports comparison', async ({ page }) => {
  await start(page, 'Refund the eligible amount for ORD-1002.');
  await page.getByRole('button', { name:'Confirm change', exact:true }).click();
  await page.getByRole('button', { name:'Save workflow', exact:true }).click();
  await page.getByLabel('Workflow name').fill('Browser refund workflow');
  await page.getByRole('button', { name:'Save', exact:true }).click();
  await expect(page.getByRole('status')).toContainText('Workflow saved');
  const source = page.url().split('/').at(-1);
  await page.getByRole('link', { name:'Saved workflows', exact:true }).click();
  await page.locator('.workflow-card').filter({ hasText:'Browser refund workflow' }).getByRole('button', { name:'Replay workflow' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.locator('.workflow-card').filter({ hasText:'Browser refund workflow' }).getByRole('button', { name:'Replay workflow' }).click();
  await page.getByRole('button', { name:'Start isolated replay' }).click();
  await expect(page.getByRole('heading', { name:'Review the proposed change' })).toBeVisible();
  await expect(page.locator('.run-stats')).toContainText('Committed changes0');
  const replay = page.url().split('/').at(-1);
  expect(replay).not.toBe(source);
  await page.goto(`/compare?left=${source}&right=${replay}`);
  await expect(page.getByRole('heading', { name:'What changed' })).toBeVisible();
  await expect(page.locator('.differences-panel')).toContainText('Committed changes');
});

test('administrator registry previews affect subsequent calls', async ({ page }) => {
  await page.goto('/registry');
  await expect(page.getByRole('heading', { name:'Administrator access required' })).toBeVisible();
  await page.getByLabel('Demo identity').selectOption('administrator');
  await expect(page.getByLabel('Demo identity')).toHaveValue('administrator');
  await page.goto('/registry');
  const tool = page.locator('.registry-tool').filter({ has:page.getByRole('heading', { name:'refund.create', exact:false }) });
  await tool.getByRole('button', { name:'Run fixtures' }).click();
  await expect(page.locator('.fixture-result')).toContainText('"passed": true');
  await tool.getByRole('button', { name:'Preview disable' }).click();
  await expect(page.getByRole('dialog')).toContainText('BEFORE');
  await page.getByRole('button', { name:'Confirm registry change' }).click();
  await expect(tool.getByRole('button', { name:'Preview enable' })).toBeVisible();
  await start(page, 'Refund the eligible amount for ORD-1002.');
  await expect(page.getByRole('heading', { name:'Run outcome' })).toBeVisible();
  await expect(page.locator('.run-stats')).toContainText('Committed changes0');
  await page.goto('/registry');
  await tool.getByRole('button', { name:'Preview enable' }).click();
  await page.getByRole('button', { name:'Confirm registry change' }).click();
  await expect(tool.getByRole('button', { name:'Preview disable' })).toBeVisible();
});

test('network failures are actionable and untrusted output is rendered as text', async ({ page }) => {
  await page.goto('/');
  await page.route('**/api/tasks', async route => {
    if (route.request().method() === 'POST') return route.fulfill({ status:503, contentType:'application/json', body:JSON.stringify({ message:'Simulated network outage. Try again.' }) });
    return route.continue();
  });
  await page.getByLabel('Describe your task').fill('What is the status of order ORD-1002?');
  await page.getByRole('button', { name:'Start task', exact:true }).click();
  await expect(page.getByRole('alert')).toContainText('Simulated network outage');
  await expect(page.getByRole('button', { name:'Start task', exact:true })).toBeEnabled();
  await page.unroute('**/api/tasks');
  await page.getByRole('button', { name:'Start task', exact:true }).click();
  await expect(page).toHaveURL(/\/tasks\//);
  await page.route('**/api/tasks/*', async route => {
    const response = await route.fetch(); const body = await response.json();
    if (body.taskId) body.finalAnswer = '<img src=x onerror="window.__unsafe=true">';
    await route.fulfill({ response, json:body });
  });
  await page.reload();
  await expect(page.locator('.answer-text')).toHaveText('<img src=x onerror="window.__unsafe=true">');
  expect(await page.evaluate(() => (window as unknown as { __unsafe?:boolean }).__unsafe)).toBeUndefined();
  await expect(page.locator('.answer-text img')).toHaveCount(0);
});

test('mobile workspace is usable without horizontal overflow', async ({ page }) => {
  await page.setViewportSize({ width:390, height:844 });
  await page.goto('/');
  await expect(page.getByLabel('Describe your task')).toBeVisible();
  const hasOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(hasOverflow).toBe(false);
  await page.screenshot({ path:'test-results/workspace-mobile.png', fullPage:true });
  await page.setViewportSize({ width:1440, height:1000 });
  await page.screenshot({ path:'test-results/workspace-desktop.png', fullPage:true });
});


test('rollback requires a separate approval, can be declined, and reverses only once', async ({ page }) => {
  await start(page, 'Refund the eligible amount for ORD-1002.');
  await page.getByRole('button', { name:'Confirm change', exact:true }).click();
  await expect(page.getByRole('heading', { name:'Run outcome' })).toBeVisible();
  const original = page.url();
  await page.getByRole('button', { name:'Prepare rollback', exact:true }).click();
  await expect(page).not.toHaveURL(original);
  await expect(page.getByRole('heading', { name:'Review the proposed change' })).toBeVisible();
  await expect(page.locator('.approval-summary')).toContainText('operation.rollback');
  await page.getByRole('button', { name:'Decline change' }).click();
  await expect(page.locator('.answer-text')).toContainText('No reversal was committed');
  await page.goto(original);
  await page.getByRole('button', { name:'Prepare rollback', exact:true }).click();
  await page.getByRole('button', { name:'Confirm change', exact:true }).evaluate(button => { (button as HTMLButtonElement).click(); (button as HTMLButtonElement).click(); });
  await expect(page.locator('.answer-text')).toContainText('Reversal completed');
  await expect(page.locator('.committed-list>div')).toHaveCount(1);
  await page.goto(original);
  await expect(page.getByRole('button', { name:'Prepare rollback', exact:true })).toBeDisabled();
  await expect(page.locator('.committed-list')).toContainText('Already reversed');
});

test('administrator version selection previews before applying and appears in replay comparison', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Demo identity').selectOption('administrator');
  await expect(page.getByLabel('Demo identity')).toHaveValue('administrator');
  await start(page,'Refund the eligible amount for ORD-1002.');
  await page.getByRole('button',{ name:'Decline change' }).click();
  const originalId = page.url().split('/').at(-1);
  await page.getByRole('button',{ name:'Save workflow', exact:true }).click();
  await page.getByLabel('Workflow name').fill('Version comparison workflow');
  await page.getByRole('button',{ name:'Save', exact:true }).click();
  await expect(page.getByRole('status')).toContainText('Workflow saved');
  await page.goto('/registry');
  const tool = page.locator('.registry-tool').filter({ has:page.getByRole('heading',{ name:'refund.create', exact:false }) });
  await tool.getByLabel('Version for refund.create').selectOption('1.1.0');
  await tool.getByRole('button',{ name:'Preview version' }).click();
  await expect(page.getByRole('dialog')).toContainText('v1.0.0');
  await expect(page.getByRole('dialog')).toContainText('v1.1.0');
  await page.getByRole('button',{ name:'Confirm registry change' }).click();
  await expect(tool.getByRole('heading')).toContainText('v1.1.0');
  await page.goto('/workflows');
  await page.locator('.workflow-card').filter({ hasText:'Version comparison workflow' }).getByRole('button',{ name:'Replay workflow' }).click();
  await page.getByRole('button',{ name:'Start isolated replay' }).click();
  await expect(page.getByRole('heading',{ name:'Review the proposed change' })).toBeVisible();
  const replayId = page.url().split('/').at(-1);
  await page.goto(`/compare?left=${originalId}&right=${replayId}`);
  await expect(page.locator('.differences-panel')).toContainText('Registry');
  await page.goto('/registry');
  await tool.getByLabel('Version for refund.create').selectOption('1.0.0');
  await tool.getByRole('button',{ name:'Preview version' }).click();
  await page.getByRole('button',{ name:'Confirm registry change' }).click();
  await expect(tool.getByRole('heading')).toContainText('v1.0.0');
});
