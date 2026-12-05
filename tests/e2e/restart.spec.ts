import { test, expect } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A dedicated production process avoids HMR navigation races and tests real crash recovery.
test('pending approval and reversal survive full server-process restarts', async ({ page }) => {
  test.setTimeout(60_000);
  const directory = mkdtempSync(join(tmpdir(),'toolpilot-browser-restart-'));
  const origin = 'http://127.0.0.1:4189';
  let server: ChildProcess | undefined;
  async function launch() {
    let startupLog = '';
    server = spawn(process.execPath,['build'], {
      env:{ ...process.env, TOOLPILOT_APP_DB:join(directory,'application.sqlite'), TOOLPILOT_MODEL_MODE:'mock', TOOLPILOT_DEMO:'1', HOST:'127.0.0.1', PORT:'4189', ORIGIN:origin }, stdio:['ignore','pipe','pipe'],
    });
    server.stdout?.on('data',chunk => { startupLog = (startupLog + String(chunk)).slice(-3000); });
    server.stderr?.on('data',chunk => { startupLog = (startupLog + String(chunk)).slice(-3000); });
    for (let attempt=0; attempt<100; attempt++) {
      if (server.exitCode !== null) throw new Error(`Dedicated restart server exited during startup: ${startupLog}`);
      try { if ((await fetch(origin)).ok) return; } catch { /* wait for readiness */ }
      await new Promise(resolve => setTimeout(resolve,100));
    }
    throw new Error('Dedicated restart server did not become ready.');
  }
  async function stop() {
    const child = server; server = undefined;
    if (!child || child.exitCode !== null) return;
    await new Promise<void>(resolve => { child.once('exit',() => resolve()); child.kill('SIGKILL'); });
  }
  try {
    await launch();
    await page.goto(origin,{ waitUntil:'domcontentloaded' });
    await page.getByLabel('Describe your task').fill('Refund the eligible amount for ORD-1002.');
    await page.getByRole('button',{ name:'Start task', exact:true }).click();
    await expect(page.getByRole('heading',{ name:'Review the proposed change' })).toBeVisible();
    const original = page.url();
    await stop(); await launch(); await page.goto(original,{ waitUntil:'domcontentloaded' });
    await expect(page.locator('.approval-amount')).toHaveText('€80.00');
    await page.getByRole('button',{ name:'Confirm change', exact:true }).click();
    await expect(page.locator('.committed-list>div')).toHaveCount(1);
    await page.getByRole('button',{ name:'Prepare rollback', exact:true }).click();
    await expect(page.getByRole('heading',{ name:'Review the proposed change' })).toBeVisible();
    const reversal = page.url();
    await stop(); await launch(); await page.goto(reversal,{ waitUntil:'domcontentloaded' });
    await page.getByRole('button',{ name:'Confirm change', exact:true }).click();
    await expect(page.locator('.answer-text')).toContainText('Reversal completed');
    await page.goto(original,{ waitUntil:'domcontentloaded' });
    await expect(page.getByRole('button',{ name:'Prepare rollback', exact:true })).toBeDisabled();
    await expect(page.locator('.committed-list')).toContainText('Already reversed');
  } finally { await stop(); rmSync(directory,{ recursive:true, force:true }); }
});
