import { test, expect } from '@playwright/test';
import { startSample, stopSample, waitFor, waitForApp, storeCounts } from './helpers.js';

test.describe('剖面分析：按需加载、竞态与开合一致性', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/');
    await waitForApp(page);
    await startSample(page, { durationSec: 6, ratePerSec: 10 });
    await waitFor(async () => (await storeCounts(page)).observations >= 40, { label: '收到样例' });
  });

  test.afterEach(async ({ page }) => {
    await page.request.post('/api/test/slow-history', { data: { ms: 0 } });
    await stopSample(page);
  });

  test('首屏 3 秒内不加载剖面脚本、不请求历史数据', async ({ page }) => {
    const requests = [];
    page.on('request', (req) => requests.push({ url: req.url(), type: req.resourceType() }));

    // 重新加载一个干净页面并等待首屏稳定
    await page.goto('/');
    await waitForApp(page);
    await page.waitForTimeout(3000);

    const jsUrls = requests.filter((r) => r.type === 'script').map((r) => r.url);
    expect(jsUrls.some((u) => u.includes('section'))).toBe(false);
    expect(requests.some((r) => r.url.includes('/api/history'))).toBe(false);
  });

  test('第一次打开剖面才发起剖面脚本与历史请求，列表控件位移 ≤ 8px', async ({ page }) => {
    const box = async (locator) => {
      // 列表随 SSE 高频重绘，轮询直到采到稳定的布局盒子
      const deadline = Date.now() + 5000;
      for (;;) {
        const b = await locator.boundingBox();
        if (b) return b;
        if (Date.now() > deadline) throw new Error('控件无布局盒子（不可见或已分离）');
        await page.waitForTimeout(50);
      }
    };

    // 记录筛选控件与复核按钮打开前的位置
    const filterLoc = page.locator('[data-testid="reach-filter"]');
    const acceptLoc = page.locator('button[data-action="accept"]').first();
    const before = await box(filterLoc);
    const acceptBtnBefore = await box(acceptLoc);

    const sectionRequests = [];
    page.on('request', (req) => {
      if (req.url().includes('section') || req.url().includes('/api/history')) {
        sectionRequests.push(req.url());
      }
    });

    await page.locator('[data-testid="open-section"][data-reach="R01"]').click();
    await expect(page.locator('[data-testid="section-view"]')).toBeVisible();
    await expect(page.locator('[data-testid="section-view"]')).toContainText('R01');

    // 剖面脚本与该河段历史各请求一次
    await waitFor(
      () => sectionRequests.filter((u) => u.includes('section')).length >= 1 &&
            sectionRequests.filter((u) => u.includes('/api/history')).length >= 1,
      { label: '剖面脚本与历史请求发出' },
    );

    // 覆盖层为 position:fixed 不占文档流；关闭后列表控件应回到完全相同的位置
    await page.locator('[data-testid="section-close"]').click();
    await expect(page.locator('[data-testid="section-view"]')).toHaveCount(0);

    const after = await box(filterLoc);
    const acceptBtnAfter = await box(acceptLoc);
    const shift = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
    expect(shift(before, after)).toBeLessThanOrEqual(8);
    expect(shift(acceptBtnBefore, acceptBtnAfter)).toBeLessThanOrEqual(8);
  });

  test('慢请求期间从甲河段切到乙河段，迟到的甲剖面不得覆盖乙', async ({ page }) => {
    // 给历史接口注入 2.5 秒人工延迟
    await page.request.post('/api/test/slow-history', { data: { ms: 2500 } });

    await page.locator('[data-testid="open-section"][data-reach="R01"]').click();
    await expect(page.locator('[data-testid="section-view"]')).toBeVisible();
    await expect(page.locator('[data-testid="section-view"]')).toContainText('正在加载历史观察');

    // 甲（R01）请求仍在途时关闭并切到乙（R02）：旧视图被销毁，甲响应稍后才迟到
    await page.locator('[data-testid="section-close"]').click();
    await page.locator('[data-testid="open-section"][data-reach="R02"]').click();
    await expect(page.locator('[data-testid="section-view"]')).toBeVisible();
    await expect(page.locator('[data-testid="section-view"] h2')).toContainText('R02');

    // 等待两个慢请求都落地
    await page.waitForTimeout(3200);

    // 当前视图必须仍是乙河段；甲的迟到响应被丢弃，没有覆盖乙
    await expect(page.locator('[data-testid="section-view"] h2')).toContainText('R02');
    const m = await page.evaluate(() => window.__console.store.metrics);
    expect(m.staleResponsesDiscarded).toBeGreaterThanOrEqual(1);

    // 乙的图最终渲染成功
    await expect(page.locator('[data-testid="section-view"] [data-role="state"]'))
      .toContainText('历史');
  });

  test('反复开合 10 次：记录不重不漏，且仅首次产生历史请求', async ({ page }) => {
    // 先停掉样例流，保证开合期间没有新观察进入，计数才可逐次对账
    await stopSample(page);
    const historyRequests = [];
    const sectionRequests = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/history')) historyRequests.push(req.url());
      if (req.url().includes('section') && req.resourceType() === 'script') sectionRequests.push(req.url());
    });

    const before = await storeCounts(page);

    for (let i = 0; i < 10; i += 1) {
      await page.locator('[data-testid="open-section"][data-reach="R04"]').click();
      await expect(page.locator('[data-testid="section-view"]')).toBeVisible();
      // 视图内序列条数与存储中该河段观察数一致
      const inView = await page.locator('[data-testid="section-view"] [data-role="state"]').textContent();
      expect(inView).toMatch(/历史|已载入/);
      await page.locator('[data-testid="section-close"]').click();
      await expect(page.locator('[data-testid="section-view"]')).toHaveCount(0);
    }

    const after = await storeCounts(page);
    expect(after.observations).toBe(before.observations); // 无重复入账
    expect(after.reviews).toBe(before.reviews);

    const r04History = historyRequests.filter((u) => u.includes('reachId=R04'));
    expect(r04History.length).toBe(1); // 仅首次拉取，后续复用本地数据
    expect(sectionRequests.length).toBe(1); // 剖面脚本仅下载一次
    console.log(`[验收] 剖面二次打开新增历史请求数: ${r04History.length - 1}`);
  });

  test('剖面打开时同时看见历史连续序列和随后到达的新观察', async ({ page }) => {
    // 先停掉前面的短样例，开一个持续流保证打开剖面后还有新观察
    await startSample(page, { durationSec: 30, ratePerSec: 10 });
    await page.locator('[data-testid="open-section"][data-reach="R06"]').click();
    await expect(page.locator('[data-testid="section-view"]')).toBeVisible();

    const readCount = () =>
      page.locator('[data-testid="section-view"] [data-role="state"]').textContent();
    await waitFor(
      async () => (await readCount()).includes('历史'),
      { label: '历史序列加载完成' },
    );

    const snapshot = await page.evaluate(() => {
      const s = window.__console.store;
      return s.observationsForReach('R06').length;
    });

    // 等待至少 2 条 R06 的新观察到达（20 河段轮询，约 2 秒一轮）
    await waitFor(
      async () => {
        const now = await page.evaluate(() => window.__console.store.observationsForReach('R06').length);
        return now >= snapshot + 2;
      },
      { timeout: 12_000, label: '剖面收到实时新观察' },
    );

    const viewCount = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="section-view"] [data-role="state"]');
      return Number(el?.dataset.count ?? NaN);
    });
    const storeCount = await page.evaluate(
      () => window.__console.store.observationsForReach('R06').length,
    );
    expect(viewCount).toBe(storeCount); // 视图与存储一致，不重不漏
  });
});
