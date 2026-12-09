import { test, expect } from '@playwright/test';
import { startSample, waitFor, waitForApp, storeCounts } from './helpers.js';

test.describe('首屏、布局与开合内存', () => {
  test('1440×900 新上下文：首屏 3 秒无剖面脚本/历史请求，首屏脚本 ≤ 160 KiB', async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== 'chromium', '内存指标仅在 Chromium 验收');

    const requests = [];
    page.on('request', (req) =>
      requests.push({ url: req.url(), type: req.resourceType() }),
    );
    const responses = [];
    page.on('response', (resp) =>
      responses.push({ url: resp.url(), headers: resp.headers() }),
    );

    const t0 = Date.now();
    await page.goto('/');
    await waitForApp(page);
    const firstPaintMs = Date.now() - t0;
    await page.waitForTimeout(3000);

    // 首屏不请求剖面专属脚本与历史数据
    expect(requests.some((r) => r.url.includes('section'))).toBe(false);
    expect(requests.some((r) => r.url.includes('/api/history'))).toBe(false);

    // 首屏脚本正文合计 ≤ 160 KiB（压缩前以实际传输 Content-Length 之和计）
    const scriptBytes = responses
      .filter((r) => r.headers['content-type']?.includes('javascript'))
      .reduce((sum, r) => sum + Number(r.headers['content-length'] || 0), 0);
    expect(scriptBytes).toBeGreaterThan(0);
    expect(scriptBytes).toBeLessThanOrEqual(160 * 1024);
    console.log(`[验收] 首屏脚本正文合计: ${scriptBytes} B（上限 163840 B），首屏可用耗时 ${firstPaintMs} ms`);
  });

  test('连续开合剖面 10 次：新增保留内存 ≤ 12 MiB，请求与记录可对账', async ({ page }) => {
    await page.goto('/');
    await waitForApp(page);
    await startSample(page, { durationSec: 12, ratePerSec: 10 });
    await waitFor(async () => (await storeCounts(page)).observations >= 60, { label: '样例到达' });

    const historyUrls = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/history')) historyUrls.push(req.url());
    });

    // 预热一次：触发模块编译与首次历史拉取，再取基线内存
    await page.locator('[data-testid="open-section"][data-reach="R03"]').click();
    await expect(page.locator('[data-testid="section-view"]')).toBeVisible();
    await page.locator('[data-testid="section-close"]').click();
    await expect(page.locator('[data-testid="section-view"]')).toHaveCount(0);

    await page.evaluate(() => window.gc && window.gc());
    await page.waitForTimeout(500);
    const baseline = await page.evaluate(() => performance.memory.usedJSHeapSize);

    for (let i = 0; i < 10; i += 1) {
      await page.locator('[data-testid="open-section"][data-reach="R03"]').click();
      await expect(page.locator('[data-testid="section-view"]')).toBeVisible();
      await page.locator('[data-testid="section-close"]').click();
      await expect(page.locator('[data-testid="section-view"]')).toHaveCount(0);
    }

    await page.evaluate(() => window.gc && window.gc());
    await page.waitForTimeout(500);
    const after = await page.evaluate(() => performance.memory.usedJSHeapSize);
    const retainedMiB = (after - baseline) / 1024 / 1024;
    console.log(`[验收] 10 次开合新增保留内存: ${retainedMiB.toFixed(2)} MiB（上限 12 MiB）`);
    expect(retainedMiB).toBeLessThanOrEqual(12);

    // 开合期间 R03 历史只请求一次（预热那一次），二次打开新增请求数为 0
    const r03 = historyUrls.filter((u) => u.includes('reachId=R03'));
    expect(r03.length).toBe(1);
    console.log(`[验收] 剖面二次打开新增请求数: ${r03.length - 1}`);
  });
});
